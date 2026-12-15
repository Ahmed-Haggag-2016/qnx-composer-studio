// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio page: model editor (form + JSON), undo/redo, instant
// simulator, checks, editable generated code, and the live QNX view.
"use strict";

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));
const COLORS = ["#a371f7", "#3fb950", "#58a6ff", "#f778ba", "#d29922", "#39c5cf", "#ff7b72", "#bc8cff", "#7ee787", "#ffa657"];
const colorOf = i => COLORS[i % COLORS.length];
const fmtUs = v => v >= 10000 ? (v / 1000).toFixed(1) + " ms" : v >= 1000 ? (v / 1000).toFixed(2) + " ms" : Math.round(v) + " µs";

// Custom code in the other language: the runtime's C and C++ names, pointer vs reference.
const codeToC = t => t.replace(/\bcomp\.(\w+)\(/g, "qcs_$1(").replace(/\bqcs::kPulse(\w+)/g, (m, x) => "QCS_PULSE_" + x.toUpperCase())
  .replace(/\bqcs::(\w+)\(/g, "qcs_$1(").replace(/\breply\./g, "reply->").replace(/\bmsg\./g, "msg->")
  .replace(/\bnullptr\b/g, "NULL").replace(/\bstd::(snprintf|atof|strtod|printf)\b/g, "$1");
const codeToCpp = t => t.replace(/\bqcs_(busy_us|busy_wall_us|open_peer|cpu_ns)\(/g, "qcs::$1(").replace(/\bqcs_(\w+)\(/g, "comp.$1(")
  .replace(/\breply->/g, "reply.").replace(/\bmsg->/g, "msg.").replace(/\bNULL\b/g, "nullptr");
const effLang = c => c.language || (model.system && model.system.language) || "cpp";
function setLanguage(c, to) {
  const code = c.code = c.code || {};
  if (effLang(c) !== to) for (const k of Object.keys(code)) if (code[k]) code[k] = (to === "c" ? codeToC : codeToCpp)(code[k]);
  c.language = to;
}
const NEW_COMPONENT = (name, language = "c") => ({name, label: "", language, priority: 10, policy: "RR", cpus: [], timer: {period_us: 10000, work_us: 500, deadline_us: 0},
  server: {enabled: false, reply_work_us: 0, priority_inheritance: true}, resmgr: {path: "", priority: 0}, sends: [],
  load: {threads: 0, priority: 10, duty_pct: 100}, code: {}});

// ---- state -------------------------------------------------------------------
let model = {system: {name: "system", cpus: 2}, components: []};
let lesson = null;
let checked = null;          // last /api/check result
let sim = null;              // last simulation
let selected = 0;            // selected component index
let fileSel = "";            // selected generated file
const hist = [];             // undo history: {label, json, t, key}
let hpos = -1;

// ---- undo / redo --------------------------------------------------------------
// ---- activity log: every model change, with the fields that changed ---------------
function flatModel(m) {
  const out = {};
  const walk = (v, p) => {
    if (v && typeof v === "object" && !Array.isArray(v)) { for (const k of Object.keys(v)) walk(v[k], p ? p + "." + k : k); return; }
    out[p] = JSON.stringify(v);
  };
  const m2 = JSON.parse(JSON.stringify(m || {}));
  // components and mutexes by name, so a reorder doesn't look like a change of every field
  const comps = {}; for (const c of m2.components || []) comps[c.name || "?"] = c;
  const mx = {}; for (const x of m2.mutexes || []) mx[x.name || "?"] = x;
  walk({system: m2.system, components: comps, mutexes: mx, overrides: Object.fromEntries(Object.keys(m2.overrides || {}).map(k => [k, "(" + (m2.overrides[k] || "").length + " chars)"]))}, "");
  return out;
}
function modelDiff(a, b) {
  const fa = flatModel(a), fb = flatModel(b), out = [];
  for (const k of new Set([...Object.keys(fa), ...Object.keys(fb)])) {
    if (fa[k] === fb[k]) continue;
    const short = v => v === undefined ? "–" : v.length > 60 ? v.slice(0, 57) + "…" : v;
    out.push(`${k}: ${short(fa[k])} → ${short(fb[k])}`);
  }
  return out.slice(0, 40);
}
let logBase = null, logLabels = [], logTimer = null;
function logActivity(kind, text, detail = [], m = model) {
  fetch("/api/activity", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({kind, text, detail, model: m})})
    .then(() => { if (!$("p-activity").hidden) loadActivity(); }).catch(() => {});
}
function flushLog() {
  clearTimeout(logTimer);
  if (!logLabels.length) return;
  let detail = modelDiff(logBase, model);
  if (detail.length >= 30) {  // the whole model was replaced (example, import, file)
    detail = [`whole model replaced: ${(model.components || []).length} components, system '${(model.system || {}).name}'`, ...detail.slice(0, 5), "…"];
  }
  const text = [...new Set(logLabels)].join(" · ");
  logLabels = []; logBase = JSON.parse(JSON.stringify(model));
  if (detail.length) logActivity("edit", text, detail);
}

function commit(label, key = null) {
  const json = JSON.stringify(model);
  if (hpos >= 0 && hist[hpos].json === json) return;
  // Log it (typing in a field is collected into one entry after a short pause).
  if (hpos < 0) logBase = JSON.parse(json);  // the model the page opened with: not a change
  else {
    if (logBase === null) logBase = JSON.parse(hist[hpos].json);
    logLabels.push(label);
  }
  clearTimeout(logTimer);
  logTimer = setTimeout(flushLog, key ? 1500 : 200);
  const now = Date.now();
  // Typing in one field: merge into the previous step instead of one step per key.
  if (key && hpos >= 0 && hist[hpos].key === key && now - hist[hpos].t < 2000 && hpos === hist.length - 1) {
    hist[hpos] = {label, json, t: now, key};
  } else {
    hist.splice(hpos + 1);
    hist.push({label, json, t: now, key});
    if (hist.length > 300) hist.shift();
    hpos = hist.length - 1;
  }
  afterChange(false);
}
function goto(i) {
  if (i < 0 || i >= hist.length) return;
  if (draft && draft.dirty && !confirm("Undo discards your unsaved changes to this component. Continue?")) return;
  draft = null;
  flushLog();
  const before = model, from = hpos;
  hpos = i;
  model = JSON.parse(hist[i].json);
  logActivity("edit", `${i < from ? "↶ undo" : "↷ redo"} to step ${i + 1}: ${hist[i].label}`, modelDiff(before, model));
  logBase = JSON.parse(JSON.stringify(model));
  selected = Math.min(selected, Math.max(0, model.components.length - 1));
  afterChange(true);
}
const undo = () => goto(hpos - 1);
const redo = () => goto(hpos + 1);

function renderHistory() {
  $("undo").disabled = hpos <= 0;
  $("redo").disabled = hpos >= hist.length - 1;
  $("undo").title = hpos > 0 ? `Undo: ${hist[hpos].label} (Ctrl+Z)` : "Nothing to undo";
  $("redo").title = hpos < hist.length - 1 ? `Redo: ${hist[hpos + 1].label} (Ctrl+Shift+Z)` : "Nothing to redo";
  $("history").innerHTML = hist.map((h, i) => `<div data-i="${i}" class="${i === hpos ? "cur" : i > hpos ? "future" : ""}">${i + 1}. ${esc(h.label)}</div>`).reverse().join("");
}

// ---- change pipeline: check (server) -> simulate (browser) -> render ----------
let checkTimer = null, checkSeq = 0;
function afterChange(rebuildForm) {
  renderHistory();
  if (rebuildForm) renderForm();
  renderCompList();
  if (document.activeElement !== $("json") && $("jsonapply").disabled) $("json").value = JSON.stringify(model, null, 2);
  clearTimeout(checkTimer);
  checkTimer = setTimeout(runCheck, 120);
}

let previewing = false;
async function runCheck(m = model, preview = false) {
  const my = ++checkSeq;
  let r;
  try {
    r = await (await fetch("/api/check", {method: "POST", headers: {"Content-Type": "application/json"},
                                          body: JSON.stringify({model: m})})).json();
  } catch (e) { $("checkpill").textContent = "studio server not reachable"; return; }
  if (my !== checkSeq) return;  // a newer change is already on its way
  checked = r;
  previewing = preview;
  const t0 = performance.now();
  sim = SIM.simulate(r.model, 200);
  const ms = performance.now() - t0;
  renderChecks();
  renderSim(ms);
  renderFiles();
  if (!preview) updateTuneBtn();
  if (!preview && $("autotune").checked) { clearTimeout(autoTuneTimer); autoTuneTimer = setTimeout(() => applyLive(true), 300); }
}

// ---- model form ------------------------------------------------------------------
function get(obj, path) { return path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj); }
function set(obj, path, v) {
  const ks = path.split("."), last = ks.pop();
  let o = obj;
  for (const k of ks) { if (o[k] == null || typeof o[k] !== "object") o[k] = {}; o = o[k]; }
  o[last] = v;
}

// ---- component editor: changes are held in a draft until Save -----------------
// draft = {index: position in model.components, or -1 for a new component,
//          comp: the copy being edited, dirty: unsaved changes, nameTouched}
let draft = null;

// "Body Control" -> "body_control": the code name used for the process, channel,
// file and security type. QNX names can't contain spaces.
function slug(label) {
  let s = String(label).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!s) s = "component";
  if (!/^[a-z]/.test(s)) s = "c_" + s;
  return s.slice(0, 24);
}
const labelOf = c => c.label || c.name;

function openDraft(index) {
  const src = index >= 0 ? model.components[index] : null;
  draft = {index, comp: JSON.parse(JSON.stringify(src || {})), dirty: false, nameTouched: !!src};
}
function draftDirty(v = true) {
  draft.dirty = v;
  const bar = $("draftbar");
  if (bar) bar.innerHTML = draftBarHtml();
  bindDraftBar();
  renderCompList();
}
// Ask before throwing away unsaved edits. Returns false to stay.
function leaveDraft() {
  if (!draft || !draft.dirty) return true;
  if (confirm(`Save your changes to “${labelOf(draft.comp)}”?\n\nOK = save, Cancel = discard`)) return saveDraft();
  draft.dirty = false;
  return true;
}
function uniqueName(base, skip) {
  let n = base, k = 2;
  while (model.components.some((x, i) => i !== skip && x.name === n)) n = `${base.slice(0, 21)}_${k++}`;
  return n;
}
function saveDraft() {
  const c = draft.comp;
  if (!c.label && !c.name) { alert("Give the component a name first."); return false; }
  c.name = uniqueName(c.name || slug(c.label), draft.index);
  if (draft.index >= 0) {
    const old = model.components[draft.index].name;
    model.components[draft.index] = c;
    if (old !== c.name) for (const o of model.components) for (const sd of o.sends || []) if (sd.to === old) sd.to = c.name;
    selected = draft.index;
    commit(`save ${labelOf(c)}`);
  } else {
    model.components.push(c);
    selected = model.components.length - 1;
    commit(`add ${labelOf(c)}`);
  }
  openDraft(selected);
  renderForm();
  return true;
}
function cancelDraft() {
  if (draft.index < 0) selected = Math.max(0, Math.min(selected, model.components.length - 1));
  openDraft(draft.index >= 0 ? draft.index : (model.components.length ? selected : -1));
  if (!model.components.length) draft = null;
  renderForm();
  afterChange(false);  // drop any preview
}
// Show the draft in the simulator and checks without saving it.
function previewDraft() {
  const m = JSON.parse(JSON.stringify(model));
  const c = JSON.parse(JSON.stringify(draft.comp));
  c.name = c.name || slug(c.label || "new");
  if (draft.index >= 0) m.components[draft.index] = c; else m.components.push(c);
  runCheck(m, true);
}
function draftBarHtml() {
  const isNew = draft.index < 0;
  const state = draft.dirty || isNew ? `<span class="unsaved">● ${isNew ? "new component, not added yet" : "unsaved changes"}</span>`
                                      : `<span class="saved">saved</span>`;
  return `${state}<span style="flex:1"></span>
    <button class="small" id="dpreview" title="Simulate with these changes, without saving"${draft.dirty || isNew ? "" : " disabled"}>Preview</button>
    <button class="small" id="dcancel"${draft.dirty || isNew ? "" : " disabled"}>Cancel</button>
    <button class="small primary" id="dsave" title="Save (Ctrl+S)"${draft.dirty || isNew ? "" : " disabled"}>${isNew ? "Add to system" : "Save"}</button>`;
}
function bindDraftBar() {
  if ($("dsave")) $("dsave").onclick = saveDraft;
  if ($("dcancel")) $("dcancel").onclick = cancelDraft;
  if ($("dpreview")) $("dpreview").onclick = previewDraft;
}

function field(label, path, type, opts = {}) {
  const c = draft.comp;
  // Show the default when the component doesn't set the field.
  let v = get(c, path);
  if (v === undefined) v = get(DEFAULTS, path);
  const id = "f_" + path.replace(/\./g, "_");
  let input;
  if (type === "select") input = `<select id="${id}" data-p="${path}">${opts.options.map(o => `<option${o === v ? " selected" : ""}>${o}</option>`).join("")}</select>`;
  else if (type === "check") input = `<input type="checkbox" id="${id}" data-p="${path}" data-type="check"${v ? " checked" : ""}>`;
  else input = `<input type="${type}" id="${id}" data-p="${path}" data-type="${type}" value="${esc(v ?? "")}"${opts.min != null ? ` min="${opts.min}"` : ""}${opts.max != null ? ` max="${opts.max}"` : ""}${opts.step ? ` step="${opts.step}"` : ""}${opts.placeholder ? ` placeholder="${esc(opts.placeholder)}"` : ""}>`;
  return `<div class="row"><label for="${id}">${label}</label>${input}${opts.hint ? `<span class="hint" id="${id}_hint">${esc(opts.hint)}</span>` : ""}</div>`;
}
const DEFAULTS = {priority: 10, policy: "RR", cpus: [], user: 0, security_type: "", description: "",
  timer: {period_us: 0, work_us: 0, deadline_us: 0}, server: {enabled: false, reply_work_us: 0, priority_inheritance: true},
  resmgr: {path: "", priority: 0}, load: {threads: 0, priority: 10, duty_pct: 100}};

const HOOKS = [
  ["tick", "on_tick(uint64_t tick): every period, after the period's work"],
  ["message", "on_message(msg, reply): for each request (set reply.value in C++, reply->value in C)"],
  ["pulse", "on_pulse(int value): for each pulse received"],
  ["write", "io_write: `data` holds what was written to the resource manager"],
  ["init", "main(): once, after setup and before the event loop"],
  ["globals", "file scope: your own variables and functions"],
  ["includes", "extra #include lines"],
];

function renderForm() {
  const p = $("p-form");
  const s = model.system;
  if (!draft && model.components.length) openDraft(Math.min(selected, model.components.length - 1));
  if (draft && draft.index >= model.components.length) openDraft(model.components.length ? model.components.length - 1 : -1);
  let h = `<h2>System</h2>
    <div class="row"><label>name</label><input type="text" data-sys="name" value="${esc(s.name || "")}"><span class="hint">applied when you leave the field</span></div>
    <div class="row"><label>CPUs</label><input type="number" data-sys="cpus" min="1" max="8" value="${s.cpus || 2}"><span class="hint">the QEMU VM has 2</span></div>
    <div class="row"><label>language</label><select id="syslang"><option value="c"${s.language === "c" ? " selected" : ""}>C</option><option value="cpp"${s.language !== "c" ? " selected" : ""}>C++</option></select>
      <span class="hint">for new components; asks to convert the existing ones</span></div>
    <div class="row"><label title="Kernel costs used by the simulator and the analysis (⏱ Measure kernel costs in the QNX tab)">kernel costs</label>
      <span class="ovrow">${[["msg_us", "MsgSend", 3], ["pulse_us", "pulse", 5], ["jitter_us", "jitter", 0], ["switch_us", "switch", 0]].map(([k, t, d]) =>
        `<label title="${t} (µs), default ${d}">${t}<input type="number" min="0" step="0.1" data-ov="${k}" value="${((s.overheads || {})[k] ?? "")}" placeholder="${d}"></label>`).join("")}</span></div>
    ${s.overheads && s.overheads.source ? `<div class="hint" style="margin:-4px 0 6px 0">${esc(s.overheads.source)}</div>` : ""}
    <h2>Mutexes <span class="hint" style="text-transform:none;letter-spacing:0">shared pthread_mutex_t · applied on change</span></h2>
    ${(model.mutexes || []).map((mx, i) => `<div class="send mx">
      <input type="text" data-mx="${i}" data-k="name" value="${esc(mx.name)}" title="name">
      <select data-mx="${i}" data-k="protocol" title="pthread_mutexattr_setprotocol">${[["inherit", "PRIO_INHERIT"], ["ceiling", "PRIO_PROTECT (ceiling)"], ["none", "PRIO_NONE"]].map(([v, t]) =>
        `<option value="${v}"${mx.protocol === v ? " selected" : ""}>${t}</option>`).join("")}</select>
      <input type="number" min="1" max="254" data-mx="${i}" data-k="ceiling" value="${mx.ceiling || 0}" title="priority ceiling (PRIO_PROTECT only)"${mx.protocol === "ceiling" ? "" : " disabled"}>
      <button class="small" data-delmx="${i}" title="remove">×</button></div>`).join("")}
    <div class="row"><button class="small" id="addmx">+ Add mutex</button></div>
    <h2>Components</h2><div class="comp-list" id="complist"></div>
    <div class="row"><button class="small" id="addc">+ New component</button><button class="small" id="dupc">Duplicate</button>
      <button class="small" id="upc">↑</button><button class="small" id="downc">↓</button><button class="small danger" id="delc">Delete</button></div>`;
  if (draft) {
    const c = draft.comp;
    const ncpu = s.cpus || 2;
    const others = model.components.filter((_, i) => i !== draft.index);
    h += `<div class="draftbar" id="draftbar">${draftBarHtml()}</div>
    <fieldset><legend>${esc(labelOf(c) || "new component")} · identity and scheduling</legend>
      <div class="row"><label for="f_label">name</label><input type="text" id="f_label" data-label value="${esc(c.label ?? c.name ?? "")}" placeholder="e.g. Body Control"></div>
      <div class="row"><label for="f_name">code name</label><input type="text" id="f_name" data-codename value="${esc(c.name || "")}" placeholder="from the name">
        <span class="hint">process, channel and file name</span></div>
      ${field("description", "description", "text")}
      ${field("priority", "priority", "number", {min: 1, max: 254, hint: "1–254 · >63 needs the priority ability"})}
      ${field("policy", "policy", "select", {options: ["FIFO", "RR", "OTHER"]})}
      <div class="row"><label for="f_lang">language</label><select id="f_lang" data-lang>
        <option value="c"${effLang(c) === "c" ? " selected" : ""}>C (${esc(c.name || "name")}.c)</option>
        <option value="cpp"${effLang(c) !== "c" ? " selected" : ""}>C++ (${esc(c.name || "name")}.cpp)</option></select>
        <span class="hint">generated code; the QNX calls are the same C APIs</span></div>
      <div class="row"><label>CPUs (runmask)</label>${Array.from({length: ncpu}, (_, k) =>
        `<label style="width:auto"><input type="checkbox" data-cpu="${k}"${(c.cpus || []).includes(k) ? " checked" : ""}> ${k}</label>`).join(" ")}
        <span class="hint">none = any CPU</span></div>
      ${field("user (uid)", "user", "number", {min: 0, hint: "0 = automatic (301, 302, …)"})}
      ${field("security type", "security_type", "text", {hint: "empty = qcs_<code name>_t"})}
      ${field("isolation req. ID", "requirements.isolation", "text", {hint: "empty = ISO-" + esc((c.name || "").toUpperCase())})}
    </fieldset>
    <fieldset><legend>timer · periodic work</legend>
      ${field("period (µs)", "timer.period_us", "number", {min: 0, step: 100, hint: "0 = no timer"})}
      ${field("work (µs)", "timer.work_us", "number", {min: 0, step: 50})}
      ${field("deadline (µs)", "timer.deadline_us", "number", {min: 0, step: 100, hint: "0 = the period"})}
      ${field("requirement ID", "requirements.timing", "text", {hint: "for the evidence report · empty = TIM-" + esc((c.name || "").toUpperCase())})}
      ${field("measured extra", "timer.extra_us", "number", {min: 0, step: 10, hint: "µs per period beyond the work: custom code, kernel calls (📏 Calibrate)"})}
    </fieldset>
    <fieldset><legend>server · channel (name_attach)</legend>
      ${field("enabled", "server.enabled", "check")}
      ${field("work per request", "server.reply_work_us", "number", {min: 0, step: 10, hint: "µs"})}
      ${field("measured extra", "server.extra_us", "number", {min: 0, step: 10, hint: "µs per request (📏 Calibrate)"})}
      ${field("worker threads", "server.threads", "number", {min: 1, max: 16, hint: "1 = this thread; more = a pool serving requests at once"})}
      ${field("priority inherit.", "server.priority_inheritance", "check", {hint: "off = _NTO_CHF_FIXED_PRIORITY"})}
    </fieldset>
    <fieldset><legend>sends (every N periods)</legend>
      ${(c.sends || []).map((sd, i) => `<div class="send">
        <select data-send="${i}" data-k="to">${others.map(o => `<option value="${esc(o.name)}"${o.name === sd.to ? " selected" : ""}>${esc(labelOf(o))}</option>`).join("")}${others.some(o => o.name === sd.to) ? "" : `<option selected>${esc(sd.to)}</option>`}</select>
        <select data-send="${i}" data-k="kind"><option value="send"${sd.kind !== "pulse" ? " selected" : ""}>MsgSend</option><option value="pulse"${sd.kind === "pulse" ? " selected" : ""}>pulse</option></select>
        <input type="number" min="1" data-send="${i}" data-k="every" value="${sd.every || 1}" title="every N periods">
        <button class="small" data-delsend="${i}" title="remove">×</button></div>`).join("")}
      <button class="small" id="addsend"${others.length ? "" : " disabled"}>+ Add send</button>
    </fieldset>
    <fieldset><legend>mutex locks (every period, after the work)</legend>
      ${(c.locks || []).map((l, i) => `<div class="send">
        <select data-lock="${i}" data-k="mutex">${(model.mutexes || []).map(mx => `<option value="${esc(mx.name)}"${mx.name === l.mutex ? " selected" : ""}>${esc(mx.name)}</option>`).join("")}${(model.mutexes || []).some(mx => mx.name === l.mutex) ? "" : `<option selected>${esc(l.mutex)}</option>`}</select>
        <input type="number" min="0" step="50" data-lock="${i}" data-k="hold_us" value="${l.hold_us ?? 100}" title="hold time (µs)"><span class="hint">µs held</span>
        <button class="small" data-dellock="${i}" title="remove">×</button></div>`).join("")}
      <button class="small" id="addlock"${(model.mutexes || []).length ? "" : " disabled title=\"add a mutex under System first\""}>+ Add lock</button>
    </fieldset>
    <fieldset><legend>existing program (instead of generated code)</legend>
      ${field("path on QNX", "program.path", "text", {hint: "e.g. /usr/bin/myapp · empty = generate code"})}
      ${field("or upload", "program.upload", "text", {hint: "a QNX binary on this PC, copied to the target"})}
      ${field("arguments", "program.args", "text")}
      <div class="codehint">start.sh runs it with this component's priority, policy, CPUs, user and security type (<code>on -p … -R … -T … -u …</code>). The timing above describes it for the simulator and the analysis; 📏 Calibrate measures its CPU share.</div>
    </fieldset>
    <fieldset><legend>resource manager (resmgr_attach)</legend>
      ${field("path", "resmgr.path", "text", {hint: "e.g. /dev/body · empty = none"})}
      ${field("thread priority", "resmgr.priority", "number", {min: 0, hint: "0 = component's"})}
    </fieldset>
    <fieldset><legend>CPU load threads</legend>
      ${field("threads", "load.threads", "number", {min: 0, max: 16})}
      ${field("priority", "load.priority", "number", {min: 1, max: 254, hint: "keep below 21 (io-sock)"})}
      ${field("busy %", "load.duty_pct", "number", {min: 1, max: 100})}
    </fieldset>
    <fieldset><legend>custom C++ code</legend>
      <div class="codehint">${effLang(c) === "c"
        ? `In C: <code>qcs_log(level, fmt, ...)</code>, <code>qcs_set_value(v, "label")</code>, <code>qcs_value()</code>, <code>qcs_busy_us(us)</code>; in on_message, <code>msg-&gt;</code> and <code>reply-&gt;</code> are pointers`
        : `Available: <code>comp.log(level, fmt, ...)</code>, <code>comp.set_value(v, "label")</code>, <code>comp.value()</code>, <code>qcs::busy_us(us)</code>`}</div>
      <div class="cc-status" id="cc_status"></div>
      ${HOOKS.map(([k, d]) => `<div class="codehint">${esc(d)}</div><textarea class="code" spellcheck="false" data-code="${k}">${esc((c.code || {})[k] || "")}</textarea><div class="cc" id="cc_${k}"></div>`).join("")}
    </fieldset>
    <fieldset><legend>extra policy abilities</legend>
      <div class="row"><label>abilities</label><input type="text" data-abil value="${esc((c.abilities || []).join(", "))}"><span class="hint">comma separated</span></div>
    </fieldset>
    <div class="draftbar" id="draftbar2"><span style="flex:1"></span><button class="small primary" id="dsave2">${draft.index < 0 ? "Add to system" : "Save"}</button></div>`;
  } else {
    h += `<p style="color:var(--dim)">No components yet. Add one, or load an example.</p>`;
  }
  p.innerHTML = h;
  renderCompList();
  bindForm();
}

function renderCompList() {
  const el = $("complist");
  if (!el) return;
  const items = model.components.map((c, i) => ({c, i}));
  if (draft && draft.index < 0) items.push({c: draft.comp, i: -1});
  el.innerHTML = items.map(({c, i}) => {
    const t = c.timer || {};
    const meta = [`${c.priority ?? 10}${(c.policy || "RR")[0].toLowerCase()}`, t.period_us ? `${t.period_us / 1000} ms` : "",
                  c.server && c.server.enabled ? "server" : "", c.load && c.load.threads ? `load×${c.load.threads}` : ""].filter(Boolean).join(" · ");
    const on = draft && draft.index === i;
    const mark = on && (draft.dirty || i < 0) ? `<span class="unsaved" title="unsaved">●</span>` : "";
    const name = on ? labelOf(draft.comp) || "new component" : labelOf(c);
    return `<div class="item${on ? " on" : ""}" data-i="${i}"><span class="swatch" style="background:${i < 0 ? "#8b949e" : colorOf(i)}"></span>${esc(name)}${mark}<span class="meta">${i < 0 ? "new" : meta}</span></div>`;
  }).join("");
  el.querySelectorAll(".item").forEach(d => d.onclick = () => {
    const i = +d.dataset.i;
    if (draft && i === draft.index) return;
    if (i < 0 || !leaveDraft()) return;
    selected = i;
    openDraft(i);
    renderForm();
    renderSim();
  });
}

function bindForm() {
  const p = $("p-form");
  const c = () => draft.comp;
  // System fields change the whole system: applied when you leave the field.
  p.querySelectorAll("[data-sys]").forEach(inp => inp.onchange = () => {
    const k = inp.dataset.sys;
    model.system[k] = k === "cpus" ? Math.max(1, +inp.value || 1) : inp.value;
    commit(`system ${k} → ${inp.value}`);
    if (k === "cpus") renderForm();
  });
  $("syslang").onchange = () => {
    const to = $("syslang").value, name = to === "c" ? "C" : "C++";
    const others = model.components.filter(c => (c.language || model.system.language || "cpp") !== to);
    model.system.language = to;
    if (others.length && confirm(`Convert ${others.length} component${others.length > 1 ? "s" : ""} to ${name} too? Their custom code is converted (comp.x() ↔ qcs_x(), reply. ↔ reply->).`)) {
      if (draft && draft.dirty && !confirm("This discards your unsaved changes to the open component. Continue?")) { renderForm(); return; }
      for (const c of model.components) setLanguage(c, to);
      draft = null;
      commit(`system language → ${name} (all components)`);
    } else {
      // Keep each component's language as it is; only new components follow the system.
      for (const c of model.components) c.language = c.language || (to === "c" ? "cpp" : "c");
      commit(`system language → ${name} (new components)`);
    }
    renderForm();
  };
  p.querySelectorAll("[data-ov]").forEach(inp => inp.onchange = () => {
    const ov = model.system.overheads = Object.assign({}, model.system.overheads || {});
    if (inp.value === "") delete ov[inp.dataset.ov]; else ov[inp.dataset.ov] = Math.max(0, +inp.value);
    delete ov.source;  // edited by hand
    if (!Object.keys(ov).length) delete model.system.overheads;
    commit(`kernel cost ${inp.dataset.ov} → ${inp.value || "default"}`);
    renderForm();
  });
  p.querySelectorAll("[data-mx]").forEach(inp => inp.onchange = () => {
    const mx = model.mutexes[+inp.dataset.mx], k = inp.dataset.k, old = mx.name;
    mx[k] = k === "ceiling" ? Math.max(0, +inp.value || 0) : k === "name" ? slug(inp.value) || old : inp.value;
    if (k === "protocol" && mx.protocol === "ceiling" && !mx.ceiling)
      mx.ceiling = Math.max(1, ...model.components.filter(c => (c.locks || []).some(l => l.mutex === mx.name)).map(c => c.priority));
    if (k === "name" && mx.name !== old)
      for (const o of model.components.concat(draft ? [draft.comp] : [])) for (const l of o.locks || []) if (l.mutex === old) l.mutex = mx.name;
    commit(`mutex ${mx.name}: ${k} → ${mx[k]}`);
    renderForm();
  });
  p.querySelectorAll("[data-delmx]").forEach(b => b.onclick = () => {
    const mx = model.mutexes.splice(+b.dataset.delmx, 1)[0];
    for (const o of model.components.concat(draft ? [draft.comp] : [])) o.locks = (o.locks || []).filter(l => l.mutex !== mx.name);
    commit(`delete mutex ${mx.name}`);
    renderForm();
  });
  $("addmx").onclick = () => {
    const ms = (model.mutexes = model.mutexes || []);
    let n = "m" + (ms.length + 1);
    while (ms.some(x => x.name === n)) n += "_";
    ms.push({name: n, protocol: "inherit", ceiling: 0});
    commit(`add mutex ${n}`);
    renderForm();
  };
  if (!draft) { bindListButtons(); return; }
  bindDraftBar();
  p.querySelectorAll("[data-lock]").forEach(inp => {
    const ev = inp.tagName === "SELECT" ? "onchange" : "oninput";
    inp[ev] = () => {
      const l = c().locks[+inp.dataset.lock], k = inp.dataset.k;
      l[k] = k === "hold_us" ? Math.max(0, +inp.value || 0) : inp.value;
      draftDirty();
    };
  });
  p.querySelectorAll("[data-dellock]").forEach(b => b.onclick = () => {
    c().locks.splice(+b.dataset.dellock, 1);
    draft.dirty = true;
    renderForm();
  });
  if ($("addlock")) $("addlock").onclick = () => {
    (c().locks = c().locks || []).push({mutex: model.mutexes[0].name, hold_us: 100});
    draft.dirty = true;
    renderForm();
  };
  if ($("dsave2")) $("dsave2").onclick = saveDraft;
  const lab = $("f_label"), code = $("f_name");
  lab.oninput = () => {
    c().label = lab.value;
    if (!draft.nameTouched || draft.index < 0 && !code.dataset.touched) { c().name = slug(lab.value); code.value = c().name; }
    p.querySelector("legend").textContent = `${lab.value || "new component"} · identity and scheduling`;
    draftDirty();
  };
  code.oninput = () => {
    code.dataset.touched = "1";
    draft.nameTouched = true;
    c().name = code.value;
    draftDirty();
  };
  code.onchange = () => { c().name = slug(code.value); code.value = c().name; };
  p.querySelectorAll("[data-p]").forEach(inp => {
    const path = inp.dataset.p, type = inp.dataset.type;
    const ev = type === "check" || inp.tagName === "SELECT" ? "onchange" : "oninput";
    inp[ev] = () => {
      const v = type === "check" ? inp.checked : type === "number" ? (inp.value === "" ? 0 : +inp.value) : inp.value;
      set(c(), path, v);
      draftDirty();
    };
  });
  // Language: convert the custom code too (the runtime's C and C++ names, pointer vs reference).
  const lang = p.querySelector("[data-lang]");
  if (lang) lang.onchange = () => {
    setLanguage(c(), lang.value);
    draft.dirty = true;
    renderForm();
    scheduleCompile();
  };
  p.querySelectorAll("[data-cpu]").forEach(cb => cb.onchange = () => {
    const k = +cb.dataset.cpu, cur = new Set(c().cpus || []);
    cb.checked ? cur.add(k) : cur.delete(k);
    c().cpus = [...cur].sort();
    draftDirty();
  });
  p.querySelectorAll("[data-send]").forEach(inp => {
    const ev = inp.tagName === "SELECT" ? "onchange" : "oninput";
    inp[ev] = () => {
      const sd = c().sends[+inp.dataset.send], k = inp.dataset.k;
      sd[k] = k === "every" ? Math.max(1, +inp.value || 1) : inp.value;
      draftDirty();
    };
  });
  p.querySelectorAll("[data-delsend]").forEach(b => b.onclick = () => {
    c().sends.splice(+b.dataset.delsend, 1);
    draft.dirty = true;
    renderForm();
  });
  const addsend = $("addsend");
  if (addsend) addsend.onclick = () => {
    const target = model.components.find((_, i) => i !== draft.index);
    (c().sends = c().sends || []).push({to: target.name, kind: "send", every: 1});
    draft.dirty = true;
    renderForm();
  };
  p.querySelectorAll("[data-code]").forEach(ta => ta.oninput = () => {
    (c().code = c().code || {})[ta.dataset.code] = ta.value;
    draftDirty();
    scheduleCompile();
  });
  if (Object.values(c().code || {}).some(v => v && v.trim())) scheduleCompile(50);
  const ab = p.querySelector("[data-abil]");
  if (ab) ab.oninput = () => {
    c().abilities = ab.value.split(",").map(x => x.trim()).filter(Boolean);
    draftDirty();
  };
  bindListButtons();
}

// ---- live compile check of custom code (q++ -fsyntax-only on the server) -----
let ccTimer = null, ccSeq = 0;
function scheduleCompile(delay = 700) {
  clearTimeout(ccTimer);
  const st = $("cc_status");
  if (st) { st.className = "cc-status busy"; st.textContent = "checking with the QNX compiler…"; }
  ccTimer = setTimeout(compileDraft, delay);
}
async function compileDraft() {
  if (!draft) return;
  const my = ++ccSeq;
  const m = JSON.parse(JSON.stringify(model));
  const c = JSON.parse(JSON.stringify(draft.comp));
  c.name = c.name || slug(c.label || "new");
  if (draft.index >= 0) m.components[draft.index] = c; else m.components.push(c);
  let r;
  try {
    r = await (await fetch("/api/compile", {method: "POST", headers: {"Content-Type": "application/json"},
                                            body: JSON.stringify({model: m, component: c.name})})).json();
  } catch (e) { return; }
  if (my !== ccSeq || !$("cc_status")) return;
  showCompile(r);
}
function showCompile(r) {
  const st = $("cc_status");
  for (const [k] of HOOKS) {
    const box = $("cc_" + k), ta = document.querySelector(`[data-code="${k}"]`);
    const ds = (r.diagnostics || []).filter(d => d.hook === k);
    box.innerHTML = ds.map(d => `<div class="${d.kind}">line ${d.line}:${d.col} ${d.kind}: ${esc(d.msg)}</div>`).join("");
    if (ta) ta.classList.toggle("has-error", ds.some(d => d.kind === "error"));
  }
  if (r.error) { st.className = "cc-status bad"; st.textContent = r.error; return; }
  const errs = (r.diagnostics || []).filter(d => d.kind === "error"), warns = (r.diagnostics || []).filter(d => d.kind === "warning");
  const outside = (r.diagnostics || []).filter(d => !d.hook && d.kind !== "note");
  const note = r.edited_by_hand ? " · this file is edited by hand, so the check compiles your edited version" : "";
  if (r.ok && !warns.length) { st.className = "cc-status ok"; st.textContent = `✓ compiles with q++ for QNX (${r.seconds} s)${note}`; }
  else if (r.ok) { st.className = "cc-status warn"; st.textContent = `compiles, ${warns.length} warning${warns.length > 1 ? "s" : ""} (${r.seconds} s)${note}`; }
  else { st.className = "cc-status bad"; st.textContent = `✗ ${errs.length} error${errs.length > 1 ? "s" : ""}: Run on QNX would fail${note}`; }
  if (outside.length) st.innerHTML += outside.slice(0, 4).map(d => `<div class="${d.kind}">generated line ${d.file_line}: ${esc(d.msg)}${d.kind === "error" ? " (often a missing } or ; in custom code)" : ""}</div>`).join("");
}

function bindListButtons() {
  $("addc").onclick = () => {
    if (!leaveDraft()) return;
    draft = {index: -1, comp: {label: "", name: "", language: model.system.language || "cpp", priority: 10, policy: "RR", cpus: [],
             timer: {period_us: 10000, work_us: 500, deadline_us: 0}, sends: [], code: {}}, dirty: true, nameTouched: false};
    renderForm();
    $("f_label").focus();
  };
  $("dupc").onclick = () => {
    if (!draft || draft.index < 0 || !leaveDraft()) return;
    const d = JSON.parse(JSON.stringify(model.components[draft.index]));
    d.label = labelOf(d) + " copy";
    d.name = uniqueName(slug(d.label), -1);
    model.components.splice(draft.index + 1, 0, d);
    selected = draft.index + 1;
    commit(`duplicate as ${d.label}`);
    openDraft(selected);
    renderForm();
  };
  $("delc").onclick = () => {
    if (!draft) return;
    if (draft.index < 0) { cancelDraft(); return; }
    const c = model.components[draft.index];
    if (!confirm(`Delete “${labelOf(c)}”? (You can undo this.)`)) return;
    model.components.splice(draft.index, 1);
    for (const o of model.components) o.sends = (o.sends || []).filter(sd => sd.to !== c.name);
    selected = Math.max(0, draft.index - 1);
    commit(`delete ${labelOf(c)}`);
    draft = null;
    renderForm();
  };
  $("upc").onclick = () => move(-1);
  $("downc").onclick = () => move(1);
}
function move(d) {
  if (!draft || draft.index < 0 || !leaveDraft()) return;
  const i = draft.index, j = i + d;
  if (j < 0 || j >= model.components.length) return;
  [model.components[i], model.components[j]] = [model.components[j], model.components[i]];
  selected = j;
  commit(`move ${labelOf(model.components[j])} ${d < 0 ? "up" : "down"}`);
  openDraft(j);
  renderForm();
}

// JSON editor: edit freely, then Apply (or Ctrl+S). Nothing changes until then.
$("json").oninput = () => {
  try {
    const m = JSON.parse($("json").value);
    if (!m || !Array.isArray(m.components)) throw new Error("needs a \"components\" array");
    $("jsonerr").innerHTML = `<span style="color:var(--warn)">● edited, not applied</span>`;
    $("jsonapply").disabled = false;
  } catch (e) {
    $("jsonerr").textContent = "Invalid: " + e.message;
    $("jsonapply").disabled = true;
  }
};
function applyJson() {
  try {
    const m = JSON.parse($("json").value);
    if (!m || !Array.isArray(m.components)) throw new Error("needs a \"components\" array");
    model = m;
    selected = Math.min(selected, Math.max(0, model.components.length - 1));
    draft = null;
    commit("edit JSON by hand");
    renderForm();
    $("jsonerr").textContent = "applied";
    $("jsonapply").disabled = true;
  } catch (e) { $("jsonerr").textContent = "Not applied: " + e.message; }
}
$("jsonapply").onclick = applyJson;
$("jsonrevert").onclick = () => { $("json").value = JSON.stringify(model, null, 2); $("jsonerr").textContent = ""; $("jsonapply").disabled = true; };

// ---- checks -------------------------------------------------------------------
function findingHtml(f) {
  return `<div class="f ${f.level}" data-c="${esc(f.component)}"><span class="lvl">${f.level}</span>${f.component ? `<b>${esc(f.component)}</b>: ` : ""}${esc(f.message)}<div class="why">${esc(f.why)}</div></div>`;
}
function renderChecks() {
  const fs = checked.findings;
  const n = l => fs.filter(f => f.level === l).length;
  const errs = n("error"), warns = n("warning");
  $("checkpill").className = "pill " + (errs ? "bad" : "ok");
  $("checkpill").textContent = errs ? `${errs} error${errs > 1 ? "s" : ""}, ${warns} warning${warns === 1 ? "" : "s"}` : warns ? `ready · ${warns} warning${warns > 1 ? "s" : ""}` : "ready";
  $("ncheck").textContent = fs.length ? `(${errs + warns})` : "";
  const order = {error: 0, warning: 1, info: 2};
  const sorted = [...fs].sort((a, b) => order[a.level] - order[b.level]);
  $("p-checks").innerHTML = sorted.map(findingHtml).join("") || "<p>No findings.</p>";
  $("topfind").innerHTML = sorted.filter(f => f.level !== "info").slice(0, 4).map(findingHtml).join("") ||
    `<div class="f info"><span class="lvl">ok</span>No errors or warnings.</div>`;
  document.querySelectorAll(".findings .f").forEach(d => d.onclick = () => {
    const i = model.components.findIndex(c => c.name === d.dataset.c);
    if (i >= 0) { selected = i; renderForm(); renderSim(); }
  });
  $("run").disabled = errs > 0;
}

// ---- simulator view -------------------------------------------------------------
let live = null, livePrev = null, liveRates = {}, liveNames = [], lastSystem = "";
// Timeline view: start and length of the visible window, lane height (zoom and pan with the mouse).
const view = {start: 0, len: 50000, laneH: 20};
let simMs = 0;
function renderSim(ms) {
  if (!sim || !checked) return;
  if (ms != null) simMs = ms;
  const comps = checked.model.components;
  view.len = Math.max(500, Math.min(sim.horizon, view.len));
  view.start = Math.max(0, Math.min(sim.horizon - view.len, view.start));
  const t0 = view.start, t1 = view.start + view.len, winUs = view.len;
  const cv = $("timeline"), dpr = devicePixelRatio || 1;
  const laneH = view.laneH, cpuH = Math.max(12, Math.round(laneH * 0.8)), top = 18, labelW = 110;
  const H = top + comps.length * laneH + 10 + sim.ncpu * cpuH + 8;
  const W = cv.clientWidth;
  cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + "px";
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = "#0f141a"; g.fillRect(0, 0, W, H);
  const x = t => labelW + ((t - t0) / winUs) * (W - labelW - 8);
  const seg = (arr, y, h, color) => {
    for (const s of arr) {
      if (s.end < t0) continue;
      if (s.start > t1) break;
      g.fillStyle = color(s);
      const a = Math.max(s.start, t0), b = Math.min(s.end, t1);
      g.fillRect(x(a), y, Math.max(1, x(b) - x(a)), h);
    }
  };
  // grid: about 10 labelled lines whatever the zoom
  g.font = "10px system-ui"; g.fillStyle = "#8b949e"; g.strokeStyle = "#21262d";
  const nice = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000];
  const step = nice.find(n => winUs / n <= 12) || 50000;
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
    g.beginPath(); g.moveTo(x(t), top - 4); g.lineTo(x(t), H); g.stroke();
    g.fillText(step < 1000 ? (t / 1000).toFixed(2) + " ms" : t / 1000 + " ms", x(t) + 2, 11);
  }
  const colors = {run: "#3fb950", wait: "#d29922", blocked: "#f85149"};
  const fs = Math.max(9, Math.min(13, laneH * 0.55));
  comps.forEach((c, i) => {
    const y = top + i * laneH;
    g.fillStyle = i === selected ? "#e6edf3" : "#c9d1d9";
    g.font = (i === selected ? "bold " : "") + fs + "px system-ui";
    g.fillText(labelOf(c).slice(0, 15), 6, y + laneH * 0.65);
    g.fillStyle = colorOf(i); g.fillRect(labelW - 10, y + 3, 4, laneH - 6);
    seg(sim.lanes[i], y + 3, laneH - 6, s => colors[s.v]);
    if (c.timer.period_us) {  // release markers
      g.fillStyle = "#e6edf388";
      for (let t = Math.ceil(t0 / c.timer.period_us) * c.timer.period_us; t <= t1; t += c.timer.period_us) {
        g.beginPath(); g.moveTo(x(t) - 3, y + 1); g.lineTo(x(t) + 3, y + 1); g.lineTo(x(t), y + 5); g.fill();
      }
    }
  });
  const cy0 = top + comps.length * laneH + 10;
  for (let k = 0; k < sim.ncpu; k++) {
    const y = cy0 + k * cpuH;
    g.fillStyle = "#8b949e"; g.font = "11px system-ui"; g.fillText(`CPU${k} ${Math.round(sim.cpuLoad[k] * 100)}%`, 6, y + cpuH * 0.7);
    seg(sim.cpuLanes[k], y + 2, cpuH - 4, s => { const ci = parseInt(s.v, 10); return s.v.endsWith("L") ? colorOf(ci) + "55" : colorOf(ci); });
  }
  if (previewing) { g.fillStyle = "#d29922"; g.font = "bold 12px system-ui"; g.fillText("PREVIEW of unsaved changes", W - 200, H - 6); }
  drawTrace(t0, t1, labelW, laneH, cpuH, top, fs, colors);
  // overview bar: where the window is within the 200 ms simulated
  g.fillStyle = "#30363d"; g.fillRect(labelW, H - 3, W - labelW - 8, 2);
  g.fillStyle = "#a371f7"; g.fillRect(labelW + (t0 / sim.horizon) * (W - labelW - 8), H - 3, Math.max(4, (winUs / sim.horizon) * (W - labelW - 8)), 2);
  const misses = sim.stats.reduce((a, s) => a + s.misses, 0);
  $("simstat").innerHTML = `simulated <b>200 ms</b> in <b>${simMs ? simMs.toFixed(0) : "–"} ms</b> · showing ${(t0 / 1000).toFixed(1)}–${(t1 / 1000).toFixed(1)} ms · deadline misses: <b style="color:${misses ? "var(--bad)" : "var(--ok)"}">${misses}</b>`;
  if (ms != null) renderSimTable();
  const l = lesson;
  $("lesson").innerHTML = l ? `<div class="lesson"><b>${esc(l.title)}</b><br>${esc(l.lesson)}${l.details && l.details.length ? `<details><summary>What was guessed (${l.details.length} components): check these</summary><ul>${l.details.map(d => `<li><b>${esc(d.component)}</b>: ${d.notes.map(esc).join("; ")}</li>`).join("")}</ul></details>` : ""}</div>` : "";
}

// Mouse wheel zooms around the pointer; drag pans; double-click resets.
(function timelineControls() {
  const cv = $("timeline");
  const tAt = e => { const r = cv.getBoundingClientRect(), labelW = 110; return view.start + Math.max(0, e.clientX - r.left - labelW) / (r.width - labelW - 8) * view.len; };
  cv.addEventListener("wheel", e => {
    e.preventDefault();
    if (e.shiftKey) { view.start += (e.deltaY > 0 ? 1 : -1) * view.len * 0.15; renderSim(); return; }
    const at = tAt(e), f = e.deltaY > 0 ? 1.25 : 0.8;
    view.start = at - (at - view.start) * f;
    view.len *= f;
    renderSim();
  }, {passive: false});
  let drag = null;
  cv.addEventListener("mousedown", e => { drag = {x: e.clientX, start: view.start}; cv.style.cursor = "grabbing"; });
  addEventListener("mouseup", () => { drag = null; cv.style.cursor = ""; });
  addEventListener("mousemove", e => {
    if (!drag) return;
    const r = cv.getBoundingClientRect();
    view.start = drag.start - (e.clientX - drag.x) / (r.width - 118) * view.len;
    renderSim();
  });
  cv.addEventListener("dblclick", () => { view.start = 0; view.len = 50000; $("win").value = "50"; renderSim(); });
})();

// ---- real timeline from QNX (tracelogger) under the simulated one -------------------
let qtrace = null;
$("tracebtn").onclick = async () => {
  const b = $("tracebtn");
  b.disabled = true; b.textContent = "📼 tracing…";
  try {
    const d = await (await fetch("/api/trace", {method: "POST"})).json();
    if (d.error) alert(d.error); else qtrace = d;
  } finally { b.disabled = false; b.textContent = "📼 Trace on QNX"; }
  renderSim();
};
function drawTrace(t0, t1, labelW, laneH, cpuH, top, fs, colors) {
  const cv = $("qtimeline"), hdr = $("tracehdr");
  if (!qtrace) { cv.hidden = hdr.hidden = true; return; }
  cv.hidden = hdr.hidden = false;
  const comps = checked.model.components;
  // Align: the trace starts at an arbitrary moment, so put the first run of the
  // shortest-period component where the simulator has its first run.
  let shift = 0;
  const per = comps.map((c, i) => ({c, i})).filter(({c}) => c.timer.period_us && (qtrace.lanes[c.name] || []).some(z => z[2] === "run"))
                   .sort((a, b) => a.c.timer.period_us - b.c.timer.period_us)[0];
  if (per) {
    const q0 = qtrace.lanes[per.c.name].find(z => z[2] === "run")[0];
    const s0 = (sim.lanes[per.i].find(z => z.v === "run") || {start: 0}).start;
    shift = q0 - s0;
  }
  hdr.innerHTML = `<b>Measured on QNX</b> by tracelogger at ${esc(qtrace.captured)}: ${(qtrace.span_us / 1000).toFixed(0)} ms captured, ${qtrace.events} scheduling events · same time scale as above, aligned on ${per ? esc(labelOf(per.c)) + "'s first period" : "its start"} (main thread of each component; CPU lanes: who ran; grey: kernel) <button class="small" id="traceclear">×</button>`;
  $("traceclear").onclick = () => { qtrace = null; renderSim(); };
  const dpr = devicePixelRatio || 1, W = cv.clientWidth;
  const ncpu = qtrace.cpus.length;
  const H = top + comps.length * laneH + 10 + ncpu * cpuH + 8;
  cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + "px";
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = "#0d1a24"; g.fillRect(0, 0, W, H);
  const x = t => labelW + ((t - shift - t0) / (t1 - t0)) * (W - labelW - 8);
  const seg = (arr, y, h, color) => {
    for (const [s, e, v] of arr) {
      if (e - shift < t0 || s - shift > t1) continue;
      const c = color(v);
      if (!c) continue;
      g.fillStyle = c;
      const a = Math.max(s, t0 + shift), b = Math.min(e, t1 + shift);
      g.fillRect(x(a), y, Math.max(1, x(b) - x(a)), h);
    }
  };
  g.font = "10px system-ui"; g.fillStyle = "#58a6ff";
  g.fillText("QNX", 6, 11);
  comps.forEach((c, i) => {
    const y = top + i * laneH;
    g.fillStyle = "#c9d1d9"; g.font = fs + "px system-ui";
    g.fillText(labelOf(c).slice(0, 15), 6, y + laneH * 0.65);
    g.fillStyle = colorOf(i); g.fillRect(labelW - 10, y + 3, 4, laneH - 6);
    seg(qtrace.lanes[c.name] || [], y + 3, laneH - 6, v => colors[v]);
  });
  const idx = Object.fromEntries(comps.map((c, i) => [c.name, i]));
  const cy0 = top + comps.length * laneH + 10;
  for (let k = 0; k < ncpu; k++) {
    const y = cy0 + k * cpuH;
    g.fillStyle = "#8b949e"; g.font = "11px system-ui"; g.fillText(`CPU${k}`, 6, y + cpuH * 0.7);
    seg(qtrace.cpus[k], y + 2, cpuH - 4, o => o === "idle" ? null : o in idx ? colorOf(idx[o]) : o === "procnto" ? "#6e7681" : "#30363d");
  }
}

function renderSimTable() {
  const comps = checked.model.components;
  const running = live && !live.error && live.components && live.components.length;
  const realBy = {};
  if (running) for (const r of live.components) realBy[r.name] = r;
  $("realhdr").innerHTML = running ? `<span style="color:var(--info);text-transform:none;letter-spacing:0">· blue = measured on QNX</span>` : "";
  const cls = (bad, good) => bad ? "bad" : good ? "good" : "";
  const rta = RTA.analyse(checked.model);
  const rtaCell = b => {
    if (!b) return `<td>–</td>`;
    if (!isFinite(b.bound)) return `<td class="bad" title="${esc(b.reason)}">no bound ⓘ</td>`;
    const tip = `proven worst case: own work + requests ${fmtUs(b.C)}, blocking ${fmtUs(b.B)}, interference from ${b.hp} higher/equal-priority thread(s) on ${b.m} CPU(s)`;
    return `<td class="${cls(b.bound > b.D, b.bound <= b.D)}" title="${esc(tip)}">${fmtUs(b.bound)}</td>`;
  };
  let h = `<tr><th>component</th><th>prio</th><th>period</th><th>worst response</th><th title="Response-time analysis: an upper bound that holds for every possible timing, not just the 200 ms simulated">guaranteed ≤</th><th>deadline</th><th>misses/s</th><th>blocked max</th><th>CPU</th>${running ? "<th>QNX worst resp.</th><th>QNX misses/s</th><th>QNX MsgSend max</th>" : ""}</tr>`;
  comps.forEach((c, i) => {
    const s = sim.stats[i], r = realBy[c.name];
    const per = c.timer.period_us;
    h += `<tr class="${i === selected ? "sel" : ""}"><td><span style="color:${colorOf(i)}">■</span> ${esc(labelOf(c))}</td><td>${c.priority}${c.policy[0].toLowerCase()}</td>
      <td>${per ? fmtUs(per) : "–"}</td>
      <td class="${per ? cls(s.respMax > s.deadline, s.respMax <= s.deadline) : ""}">${per ? (s.done ? fmtUs(s.respMax) : "never ran") : "–"}</td>
      ${rtaCell(rta[c.name])}
      <td>${per ? fmtUs(s.deadline) : "–"}</td>
      <td class="${per ? cls(s.missRate > 0, s.missRate === 0) : ""}">${per ? s.missRate.toFixed(0) : "–"}</td>
      <td class="${cls(s.blockedMax > (per || 1e12) / 2, false)}">${s.blockedMax ? fmtUs(s.blockedMax) : "–"}</td>
      <td>${(s.cpuShare * 100).toFixed(0)}%</td>`;
    if (running && r && r.external) {
      h += `<td class="real" colspan="3">existing program · CPU ${(r.cpu_pct || 0).toFixed(1)}%${per ? ` ≈ ${fmtUs((r.cpu_pct || 0) / 100 * per)} per period` : ""}</td>`;
    } else if (running) {
      h += r ? `<td class="real">${per ? fmtUs(r.resp_max_us) : "–"}</td><td class="real">${per ? (liveRates[c.name] ?? 0).toFixed(0) : "–"}</td><td class="real">${r.lat_max_us ? fmtUs(r.lat_max_us) : "–"}</td>`
             : `<td colspan="3" style="color:var(--dim)">not running</td>`;
    }
    h += "</tr>";
  });
  $("simtable").innerHTML = h;
  renderProof(rta);
}

// ---- kernel costs measured on the target (qcs_bench) --------------------------------
$("benchbtn").onclick = async () => {
  const box = $("benchbox");
  box.hidden = false;
  box.innerHTML = "running qcs_bench on the target (about 10 s)…";
  const d = await (await fetch("/api/bench", {method: "POST"})).json();
  if (d.error) { box.innerHTML = `<span class="bad">${esc(d.error)}</span>`; return; }
  const row = (k, label, what) => { const x = d[k]; return `<tr><td style="text-align:left">${label}<div class="hint">${what}</div></td><td>${x.min.toFixed(2)}</td><td>${x.p50.toFixed(2)}</td><td>${x.p99.toFixed(2)}</td><td>${x.p999.toFixed(2)}</td><td>${x.max.toFixed(2)}</td></tr>`; };
  box.innerHTML = `<div class="hint">${esc(d.target)} · image: ${esc(d.mode || "?")} · µs, ${d.msg.n} samples each</div>
    <table class="t"><tr><th>cost</th><th>min</th><th>p50</th><th>p99</th><th>p99.9</th><th>max</th></tr>
    ${row("msg", "MsgSend round trip", "0-byte message, two threads on one CPU")}${row("pulse", "pulse → receiving thread", "delivery + preemption + context switch")}${row("jitter", "timer release jitter", "1 ms timer, from a fitted line")}
    ${d.monitor ? `<tr><td style="text-align:left">qcs_monitor per snapshot<div class="hint">platform load at priority 60, every 0.5 s (counted every 0.25 s)</div></td><td colspan="4"></td><td>${d.monitor.get_cpu_max_us.toFixed(0)}</td></tr>` : ""}</table>
    <div class="secbar" style="margin-top:6px"><button class="small primary" data-use="p99">Use p99 in the model</button><button class="small" data-use="max">Use the worst case</button><button class="small" id="benchclose">Close</button>
      <span class="hint">the simulator and the guaranteed bound then include them</span></div>`;
  $("benchclose").onclick = () => { box.hidden = true; };
  box.querySelectorAll("[data-use]").forEach(b => b.onclick = () => {
    const w = b.dataset.use, r1 = x => Math.round(x * 10) / 10;
    model.system.overheads = {msg_us: r1(d.msg[w]), pulse_us: r1(d.pulse[w]), jitter_us: Math.ceil(d.jitter[w]), switch_us: r1(d.pulse.p50),
                              source: `measured by qcs_bench (${w === "p99" ? "99th percentile" : "worst case"}) on ${d.target.split(" ").slice(0, 3).join(" ")}, ${new Date().toISOString().slice(0, 16).replace("T", " ")}`};
    if (d.monitor && d.monitor.get_cpu_max_us)
      model.system.background = [{name: "qcs_monitor", priority: 60, period_us: 250000, work_us: Math.ceil(d.monitor.get_cpu_max_us), cpus: []}];
    commit(`kernel costs from QNX (${w})`);
    renderForm();
    box.hidden = true;
  });
};

// ---- import from QNX: a running system becomes a model ------------------------------
$("scanbtn").onclick = async () => {
  const box = $("scanbox");
  box.hidden = false;
  box.innerHTML = "reading every process on the QNX target (1 s of CPU sampling)…";
  const d = await (await fetch("/api/scan")).json();
  if (d.error) { box.innerHTML = `<span class="bad">${esc(d.error)}</span>`; return; }
  const rows = d.candidates.sort((a, b) => (b.default - a.default) || b.cpu_pct - a.cpu_pct);
  box.innerHTML = `<div class="hint" style="margin-bottom:4px">${rows.length} processes, ${d.cpus} CPUs. Application processes are ticked; tick system services too if you want them in the model.</div>
    <table class="t"><tr><th></th><th>process</th><th>pid</th><th>uid</th><th>threads</th><th>priority</th><th>CPU</th><th>timers</th><th>registered name</th></tr>
    ${rows.map(c => `<tr class="${c.default ? "" : "sys"}"><td><input type="checkbox" data-pid="${c.pid}"${c.default ? " checked" : ""}></td><td style="text-align:left">${esc(c.name)}</td><td>${c.pid}</td><td>${c.uid}</td><td>${c.threads}</td><td>${c.prio}</td><td>${c.cpu_pct}%</td><td>${c.timers || ""}</td><td>${esc(c.registered)}</td></tr>`).join("")}</table>
    <div class="secbar" style="margin-top:6px"><label>model name <input type="text" id="impname" value="imported" style="width:120px"></label>
      <button class="small primary" id="impbtn">Import selected as a new model</button><button class="small" id="impclose">Close</button></div>`;
  $("impclose").onclick = () => { box.hidden = true; };
  $("impbtn").onclick = async () => {
    const pids = [...box.querySelectorAll("[data-pid]:checked")].map(x => +x.dataset.pid);
    const r = await (await fetch("/api/import", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({pids, name: $("impname").value})})).json();
    if (r.error) { alert(r.error); return; }
    if (draft && draft.dirty && !confirm("This discards your unsaved changes to the open component. Continue?")) return;
    model = r.model;
    lesson = {title: `Imported from QNX: ${r.model.components.length} processes`,
              lesson: "Measured on the target: priorities, policies, runmasks, timer periods, CPU per period or its estimate, registered names and who connects to whom. Deadlines default to the period. The simulator, checks and analysis now work on it, and Run on QNX rebuilds it from generated code.",
              details: r.notes};
    selected = 0;
    draft = null;
    box.hidden = true;
    commit(`import from QNX: ${r.model.components.map(c => c.name).join(", ")}`);
    renderForm();
    showTab("mtabs", "sim");
  };
};

// ---- evidence report ----------------------------------------------------------------
async function makeReport() {
  if (previewing || !checked) await runCheck();
  const info = await (await fetch("/api/report-info")).json();
  const name = checked.model.system.name;
  const running = live && !live.error && live.components && lastSystem === name;
  const html = await REPORT.build({
    model: checked.model, findings: checked.findings, files: checked.files, edited: checked.edited || [],
    sim, rta: RTA.analyse(checked.model), live: running ? live.components : null, info,
    timeline: $("timeline").toDataURL("image/png"), labelOf});
  const url = URL.createObjectURL(new Blob([html], {type: "text/html"}));
  const a = document.createElement("a");
  a.href = url; a.download = `${name}_evidence.html`; a.click();
  window.open(url, "_blank");
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return html;
}
$("reportbtn").onclick = async () => {
  await makeReport();
  logActivity("report", `🧾 evidence report generated: ${checked.model.system.name}_evidence.html`, [], checked.model);
};

// ---- Activity tab -----------------------------------------------------------------------
let actData = null;
async function loadActivity() {
  try { actData = await (await fetch("/api/activity")).json(); } catch (e) { return; }
  renderActivity();
}
function renderActivity() {
  if (!actData) return;
  const st = $("actstate");
  st.className = "pill " + (actData.chain_ok ? "ok" : "bad");
  st.textContent = actData.chain_ok ? `${actData.count} entries · hash chain verified ✓` : `chain BROKEN at entry ${actData.broken_at}: the log was changed`;
  st.title = `head ${actData.head}`;
  const f = $("actfilter").value;
  const rows = actData.entries.filter(e => !f || e.kind === f).slice().reverse();
  $("actlist").innerHTML = rows.length ? rows.map(e => `<div class="act ${e.kind}${e.verified ? "" : " bad"}">
    <div class="acth"><span class="actn">#${e.n}</span><span class="actt">${esc(e.t || "")}</span><span class="actk">${esc(e.kind)}</span>
      <span class="acttext">${esc(e.text)}</span>${e.model_sha ? `<code class="acth2" title="SHA-256 of the model at this point">model ${e.model_sha.slice(0, 12)}</code>` : ""}</div>
    ${e.detail && e.detail.length ? `<ul>${e.detail.map(d => `<li>${esc(d)}</li>`).join("")}</ul>` : ""}
    <div class="acthash" title="SHA-256(previous hash + this entry)">${e.verified ? "✓" : "✗"} ${esc((e.hash || "").slice(0, 16))}…</div></div>`).join("")
    : `<p class="hint">Nothing logged yet.</p>`;
}
$("actfilter").onchange = renderActivity;
$("actexport").onclick = async () => {
  const d = await (await fetch("/api/activity")).json();
  download("activity.jsonl", d.entries.map(e => { const x = {...e}; delete x.verified; return JSON.stringify(x); }).join("\n") + "\n");
};
setInterval(() => { if (!$("p-activity").hidden) loadActivity(); }, 3000);

// ---- "Fix it for me": search for settings that make every deadline provable ------
let fixResult = null, fixFor = "";
function renderProof(rta) {
  if (!previewing && fixFor && fixFor !== JSON.stringify(model)) { $("fixpanel").hidden = true; fixFor = ""; }  // the model changed
  const per = checked.model.components.filter(c => c.timer.period_us && c.policy !== "OTHER");
  const ok = per.filter(c => { const b = rta[c.name]; return b && isFinite(b.bound) && b.bound <= b.D; }).length;
  $("proofbar").innerHTML = per.length ? `<span>Guaranteed by analysis: <b class="${ok === per.length ? "ok" : "bad"}">${ok} of ${per.length}</b> deadlines proven${previewing ? " (preview)" : ""}</span><span class="grow"></span>
    ${ok < per.length ? `<button class="small" id="fixbtn" title="Search priorities (Audsley's optimal assignment), CPU placement and inheritance settings under which the analysis proves every deadline">🪄 Fix it for me</button>` : ""}` : "";
  if ($("fixbtn")) $("fixbtn").onclick = () => showFix();
  // Calibration: only while this system runs on QNX.
  const cal = calibration("p99");
  if (cal) {
    const drift = cal.rows.filter(r => r.drift);
    $("proofbar").insertAdjacentHTML("beforeend", `${drift.length ? `<span class="drift" title="${esc(drift.map(r => `${r.label}: ${r.what} ${fmtUs(r.measured)} on QNX, ${fmtUs(r.modelled)} in the model`).join("\n"))}">⚠ QNX uses more CPU than modelled: ${drift.map(r => esc(r.label)).join(", ")}</span>` : ""}
      <button class="small" id="calbtn" title="Set each component's measured extra CPU time from what QNX measured (CLOCK_THREAD_CPUTIME_ID per period and per request)">📏 Calibrate from QNX</button>`);
    $("calbtn").onclick = () => showCal("p99");
  }
}

// ---- "Calibrate from QNX": the model learns the CPU time the code really uses -------
// Measured per period: CPU time from tick_begin to tick_end. Its configured part is
// work_us + mutex hold times (busy_us burns exactly that much CPU), so the rest is the
// "extra": custom code and kernel calls. Same for requests (work per request).
const q10 = x => Math.ceil(Math.max(0, x) / 10) * 10;
function calibration(which) {
  const running = live && !live.error && live.components && live.components.length && lastSystem === checked.model.system.name;
  if (!running) return null;
  const by = Object.fromEntries(live.components.map(r => [r.name, r]));
  const rows = [];
  for (const c of checked.model.components) {
    const r = by[c.name];
    if (!r || !r.alive) continue;
    const label = labelOf(c);
    if (r.external && c.timer.period_us && r.cpu_pct != null) {
      // An existing program: no tick markers, so CPU share × period is its work.
      const holds = (c.locks || []).reduce((a, l) => a + l.hold_us, 0);
      const measured = r.cpu_pct / 100 * c.timer.period_us;
      rows.push({name: c.name, label, what: "CPU share × period (existing program)", field: "timer.work_us", from: c.timer.work_us, to: q10(measured),
                 measured, modelled: c.timer.work_us + (c.timer.extra_us || 0), base: 0, drift: measured > (c.timer.work_us + (c.timer.extra_us || 0)) * 1.1 + 20});
      continue;
    }
    if (c.timer.period_us && r.ticks > 20 && r.exec_max_us != null) {
      const holds = (c.locks || []).reduce((a, l) => a + l.hold_us, 0);
      const measured = which === "max" ? r.exec_max_us : which === "p99" ? Math.min(r.exec_p99_us || r.exec_max_us, r.exec_max_us) : r.exec_avg_us;
      const base = c.timer.work_us + holds, extra = q10(measured - base), modelled = base + (c.timer.extra_us || 0);
      rows.push({name: c.name, label, what: "CPU per period", field: "timer.extra_us", from: c.timer.extra_us || 0, to: extra,
                 measured, modelled, base, drift: measured > modelled * 1.1 + 20});
    }
    if (c.server.enabled && r.reqs > 20 && r.req_max_us != null) {
      const measured = which === "max" ? r.req_max_us : which === "p99" ? Math.min(r.req_p99_us || r.req_max_us, r.req_max_us) : r.req_avg_us;
      const base = c.server.reply_work_us, extra = q10(measured - base), modelled = base + (c.server.extra_us || 0);
      rows.push({name: c.name, label, what: "CPU per request", field: "server.extra_us", from: c.server.extra_us || 0, to: extra,
                 measured, modelled, base, drift: measured > modelled * 1.1 + 20});
    }
  }
  return {rows, which};
}
function showCal(which) {
  const cal = calibration(which);
  const p = $("fixpanel");
  if (!cal) { p.hidden = true; return; }
  const changes = cal.rows.filter(r => r.to !== r.from);
  const m = JSON.parse(JSON.stringify(checked.model));
  for (const ch of changes) set(m.components.find(c => c.name === ch.name), ch.field, ch.to);
  const before = RTA.analyse(checked.model), after = RTA.analyse(m);
  const cell = b => !b ? "–" : isFinite(b.bound) ? fmtUs(b.bound) : "no bound";
  const good = b => b && isFinite(b.bound) && b.bound <= b.D;
  let h = `<h3>📏 Calibrate from QNX: CPU time measured with CLOCK_THREAD_CPUTIME_ID</h3>
    <div class="row" style="margin:0 0 6px"><label><input type="radio" name="calw" value="p99"${which === "p99" ? " checked" : ""}> 99th percentile</label>
      <label><input type="radio" name="calw" value="max"${which === "max" ? " checked" : ""}> worst case seen</label>
      <label><input type="radio" name="calw" value="avg"${which === "avg" ? " checked" : ""}> average</label></div>
    <table class="t"><tr><th>component</th><th>measured</th><th>configured work</th><th>extra now</th><th>extra →</th><th>guaranteed ≤ now</th><th>after</th></tr>${cal.rows.map(r => {
      const b0 = before[r.name], b1 = after[r.name];
      return `<tr><td>${esc(r.label)} <span class="why">${r.what}</span></td><td>${fmtUs(r.measured)}</td><td>${fmtUs(r.base)}</td><td>${fmtUs(r.from)}</td>
        <td class="${r.to > r.from ? "bad" : r.to < r.from ? "ok" : ""}">${fmtUs(r.to)}</td>
        <td class="${good(b0) ? "ok" : b0 ? "bad" : ""}">${r.field === "timer.extra_us" ? cell(b0) : ""}</td><td class="${good(b1) ? "ok" : b1 ? "bad" : ""}">${r.field === "timer.extra_us" ? cell(b1) : ""}</td></tr>`;
    }).join("")}</table>
    <div class="why" style="margin-top:4px">extra = measured − configured work − mutex hold times, rounded up to 10 µs. The 99th percentile ignores the rare VM stall that inflates the worst case; use the worst case on real hardware. The simulator and the analysis count it; the generated stand-in work doesn't burn it, so calibrating again gives the same result.</div>
    <div class="row">${changes.length ? `<button class="small primary" id="calapply">Apply ${changes.length} change${changes.length > 1 ? "s" : ""} (one undo step)</button>` : `<span>The model already matches QNX.</span>`}<button class="small" id="fixclose">Close</button></div>`;
  p.innerHTML = h;
  p.hidden = false;
  fixFor = JSON.stringify(model);
  p.querySelectorAll("[name=calw]").forEach(r => r.onchange = () => showCal(r.value));
  $("fixclose").onclick = () => { p.hidden = true; };
  if ($("calapply")) $("calapply").onclick = () => {
    if (draft && draft.dirty && !confirm("This discards your unsaved changes to the open component. Continue?")) return;
    for (const ch of changes) { const c = model.components.find(x => x.name === ch.name); if (c) set(c, ch.field, ch.to); }
    draft = null;
    p.hidden = true;
    commit("📏 calibrate from QNX: " + changes.map(ch => `${ch.name} ${ch.field.split(".")[0]} extra ${ch.to} µs`).join(", "));
    renderForm();
  };
}
const cpuText = c => (c && c.length ? "CPU " + c.join(", ") : "any CPU");
function fixText(ch) {
  const c = ch.component && checked.model.components.find(x => x.name === ch.component);
  const who = c ? labelOf(c) : ch.mutex;
  if (ch.field === "priority") return [`<b>${esc(who)}</b>: priority ${ch.from} → ${ch.to}`, "pthread_setschedparam; levels reassigned with Audsley's optimal priority assignment"];
  if (ch.field === "cpus") return [`<b>${esc(who)}</b>: ${cpuText(ch.from)} → ${cpuText(ch.to)}`, "ThreadCtl(_NTO_TCTL_RUNMASK); its load threads move with it"];
  if (ch.field === "server.priority_inheritance") return [`<b>${esc(who)}</b>: priority inheritance ${ch.to ? "ON" : "OFF"}`, "no _NTO_CHF_FIXED_PRIORITY: the server runs at its client's priority"];
  if (ch.field === "protocol") return [`mutex <b>${esc(who)}</b>: ${ch.from.toUpperCase()} → ${ch.to.toUpperCase()}`, "pthread_mutexattr_setprotocol(PTHREAD_PRIO_INHERIT): the owner runs at its highest waiter's priority"];
  return [esc(JSON.stringify(ch)), ""];
}
function showFix() {
  const t0 = performance.now();
  fixResult = FIX.solve(checked.model);
  fixFor = JSON.stringify(model);
  const ms = performance.now() - t0;
  const {before, after, changes} = fixResult;
  const per = fixResult.model.components.filter(c => c.timer.period_us && c.policy !== "OTHER");
  const cell = b => !b ? "–" : isFinite(b.bound) ? fmtUs(b.bound) : "no bound";
  const good = b => b && isFinite(b.bound) && b.bound <= b.D;
  const left = per.filter(c => !good(after.r[c.name]));
  let h = `<h3>🪄 ${after.ok === after.n ? "Every deadline can be proven" : after.ok > before.ok ? `${after.ok} of ${after.n} deadlines can be proven (from ${before.ok})` : "No settings found that prove more deadlines"}</h3>`;
  h += changes.length ? `<div>${changes.length} change${changes.length > 1 ? "s" : ""}, found in ${ms.toFixed(0)} ms:</div><ul>${changes.map(ch => { const [t, w] = fixText(ch); return `<li>${t}<br><span class="why">${esc(w)}</span></li>`; }).join("")}</ul>` : "";
  h += `<table class="t"><tr><th>component</th><th>deadline</th><th>guaranteed ≤ now</th><th>after</th></tr>${per.map(c => {
    const b0 = before.r[c.name], b1 = after.r[c.name];
    return `<tr><td>${esc(labelOf(c))}</td><td>${fmtUs(b1 ? b1.D : 0)}</td><td class="${good(b0) ? "ok" : "bad"}">${cell(b0)}</td><td class="${good(b1) ? "ok" : "bad"}">${cell(b1)}</td></tr>`;
  }).join("")}</table>`;
  if (left.length) h += `<div class="why" style="margin-top:6px">Still not proven: ${left.map(c => `<b>${esc(labelOf(c))}</b>${after.r[c.name] && after.r[c.name].reason ? " (" + esc(after.r[c.name].reason) + ")" : ""}`).join("; ")}. Settings alone can't fix this: change the design (e.g. a pulse instead of a blocking send, less work, a longer period).</div>`;
  h += `<div class="row">${changes.length ? `<button class="small primary" id="fixapply">Apply (one undo step)</button><button class="small" id="fixprev">Preview</button>` : ""}<button class="small" id="fixclose">Close</button></div>`;
  const p = $("fixpanel");
  p.innerHTML = h;
  p.hidden = false;
  $("fixclose").onclick = () => { p.hidden = true; if (previewing) runCheck(); };
  if ($("fixprev")) $("fixprev").onclick = () => runCheck(applied(), true);
  if ($("fixapply")) $("fixapply").onclick = () => {
    if (draft && draft.dirty && !confirm("This discards your unsaved changes to the open component. Continue?")) return;
    FIX.apply(model, changes);
    draft = null;
    p.hidden = true;
    commit("🪄 fix: " + changes.map(ch => (ch.component || ch.mutex) + " " + ch.field.replace("server.", "")).join(", "));
    renderForm();
  };
}
function applied() { const m = JSON.parse(JSON.stringify(model)); FIX.apply(m, fixResult.changes); return m; }
$("win").onchange = () => { view.len = +$("win").value * 1000; renderSim(); };
$("lanes").oninput = () => { view.laneH = +$("lanes").value; savePrefs(); renderSim(); };
$("zin").onclick = () => { const c = view.start + view.len / 2; view.len *= 0.5; view.start = c - view.len / 2; renderSim(); };
$("zout").onclick = () => { const c = view.start + view.len / 2; view.len *= 2; view.start = c - view.len / 2; renderSim(); };

// ---- layout: column splitters, maximize, UI scale (remembered in this browser) ----
const prefs = Object.assign({cols: [360, 1, 0.95], scale: 1, laneH: 20}, JSON.parse(localStorage.getItem("qcs.layout") || "{}"));
function savePrefs() { prefs.laneH = view.laneH; localStorage.setItem("qcs.layout", JSON.stringify(prefs)); }
function applyLayout() {
  const [a, b, c] = prefs.cols;
  // column 1 in px, columns 2 and 3 share the rest
  document.querySelector("main").style.gridTemplateColumns = `${a}px 6px minmax(0, ${b}fr) 6px minmax(0, ${c}fr)`;
  document.documentElement.style.setProperty("--ui-scale", prefs.scale);
  document.body.style.zoom = prefs.scale;
  $("uiscale").textContent = Math.round(prefs.scale * 100) + "%";
  view.laneH = prefs.laneH; $("lanes").value = prefs.laneH;
}
document.querySelectorAll(".splitter").forEach((sp, i) => {
  sp.addEventListener("mousedown", e => {
    e.preventDefault();
    const cols = [...document.querySelectorAll("main > section")].map(x => x.getBoundingClientRect().width);
    const x0 = e.clientX;
    sp.classList.add("drag");
    const move = ev => {
      const d = (ev.clientX - x0) / prefs.scale;
      if (i === 0) prefs.cols[0] = Math.max(240, Math.min(900, cols[0] / prefs.scale + d));
      else { const w1 = Math.max(220, cols[1] / prefs.scale + d), w2 = Math.max(220, cols[2] / prefs.scale - d); prefs.cols[1] = w1; prefs.cols[2] = w2; }
      applyLayout();
      renderSim();
    };
    const up = () => { removeEventListener("mousemove", move); removeEventListener("mouseup", up); sp.classList.remove("drag"); savePrefs(); renderSim(); };
    addEventListener("mousemove", move);
    addEventListener("mouseup", up);
  });
  sp.addEventListener("dblclick", () => { prefs.cols = [360, 1, 0.95]; applyLayout(); savePrefs(); renderSim(); });
});
document.querySelectorAll(".maxbtn").forEach(b => b.onclick = () => {
  const col = b.closest("section");
  const on = !col.classList.contains("maxed");
  document.querySelectorAll("main > section").forEach(x => x.classList.remove("maxed"));
  if (on) col.classList.add("maxed");
  b.textContent = on ? "⤡" : "⤢";
  b.title = on ? "Restore (Esc)" : "Maximize this panel";
  setTimeout(() => { renderSim(); if (!$("p-runtime").hidden) RT.render(live, (checked ? checked.model.components : model.components), labelOf, colorOf, fmtUs, esc); }, 30);
});
$("scaleup").onclick = () => { prefs.scale = Math.min(1.6, +(prefs.scale + 0.1).toFixed(2)); applyLayout(); savePrefs(); renderSim(); };
$("scaledn").onclick = () => { prefs.scale = Math.max(0.6, +(prefs.scale - 0.1).toFixed(2)); applyLayout(); savePrefs(); renderSim(); };
$("uiscale").onclick = () => { prefs.scale = 1; applyLayout(); savePrefs(); renderSim(); };
applyLayout();
addEventListener("resize", () => renderSim());

// ---- generated code (editable) -----------------------------------------------------
function renderFiles() {
  const names = Object.keys(checked.files).concat(["qcs_runtime.h"]);
  if (!names.includes(fileSel)) fileSel = names[0];
  const ov = model.overrides || {};
  $("files").innerHTML = names.map(n => `<option value="${esc(n)}"${n === fileSel ? " selected" : ""}>${esc(n)}${ov[n] != null && checked.edited.includes(n) ? "  ✎" : ""}</option>`).join("");
  showFile();
}
function showFile() {
  const ta = $("code");
  const isRt = fileSel === "qcs_runtime.h";
  const text = isRt ? checked.runtime : checked.files[fileSel];
  const edited = !isRt && checked.edited.includes(fileSel);
  if (document.activeElement !== ta) ta.value = text || "";
  ta.readOnly = isRt;
  ta.classList.toggle("edited", edited);
  $("edited").textContent = isRt ? "runtime library (read-only)" : edited ? "✎ edited by hand: builds use your version; model changes don't reach this file" : "generated from the model · type to edit by hand";
  $("revert").hidden = !edited;
}
$("files").onchange = () => { fileSel = $("files").value; $("fcc").textContent = ""; showFile(); };
$("code").oninput = () => {
  if (fileSel === "qcs_runtime.h") return;
  model.overrides = model.overrides || {};
  model.overrides[fileSel] = $("code").value;
  commit(`edit ${fileSel} by hand`, "file." + fileSel);
  scheduleFileCompile();
};
// Hand-edited component file: compile it with q++ as you type.
let fccTimer = null, fccSeq = 0;
function scheduleFileCompile() {
  const comp = fileSel.endsWith(".cpp") ? fileSel.slice(0, -4) : fileSel.endsWith(".c") ? fileSel.slice(0, -2) : "";
  if (!comp) { $("fcc").textContent = ""; return; }
  $("fcc").className = "cc-status busy"; $("fcc").textContent = "checking with q++…";
  clearTimeout(fccTimer);
  fccTimer = setTimeout(async () => {
    const my = ++fccSeq;
    const r = await (await fetch("/api/compile", {method: "POST", headers: {"Content-Type": "application/json"},
                                                  body: JSON.stringify({model, component: comp})})).json();
    if (my !== fccSeq) return;
    const ds = (r.diagnostics || []).filter(d => d.kind !== "note");
    const errs = ds.filter(d => d.kind === "error").length;
    $("fcc").className = "cc-status " + (r.error || errs ? "bad" : ds.length ? "warn" : "ok");
    $("fcc").innerHTML = r.error ? esc(r.error) : (errs ? `✗ ${errs} error${errs > 1 ? "s" : ""}` : ds.length ? `compiles, ${ds.length} warning${ds.length > 1 ? "s" : ""}` : `✓ compiles with q++ for QNX (${r.seconds} s)`) +
      ds.slice(0, 6).map(d => `<div class="${d.kind}">line ${d.file_line}: ${esc(d.msg)}</div>`).join("");
  }, 700);
}
$("code").onblur = () => showFile();
$("revert").onclick = () => {
  delete (model.overrides || {})[fileSel];
  commit(`revert ${fileSel} to generated`);
};
$("copy").onclick = () => navigator.clipboard && navigator.clipboard.writeText($("code").value);
$("dl").onclick = () => download(fileSel, $("code").value);
function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], {type: "text/plain"}));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- run on QNX ------------------------------------------------------------------
$("run").onclick = async () => {
  showTab("rtabs", "qnx");
  $("runlog").textContent = "starting…";
  await fetch("/api/run", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({model})});
  livePrev = null; liveRates = {}; appliedJson = JSON.stringify(model);
};
$("stop").onclick = async () => { await fetch("/api/stop", {method: "POST"}); };

// ---- security policy: enforce it on a secure image, and probe it --------------------
$("enforce").onclick = async () => {
  if (!confirm("Build an image that enforces this system's security policy, reboot the QNX VM with it (about a minute) and run the system there?")) return;
  showTab("rtabs", "qnx");
  $("runlog").textContent = "starting…";
  await fetch("/api/enforce", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({model})});
  livePrev = null; liveRates = {};
};
$("todevelop").onclick = async () => {
  if (!confirm("Reboot the QNX VM with the develop image (policy recorded, not enforced)?")) return;
  await fetch("/api/vm", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({mode: "develop"})});
};
let lastProbeKey = "";
function renderSecurity(j) {
  const m = $("secmode");
  m.className = "pill" + (j.mode === "secure" ? " secure" : "");
  m.textContent = j.mode === "secure" ? "image: secure · policy ENFORCED" : j.mode === "develop" ? "image: develop · policy recorded, not enforced" : "image: unknown (run a system)";
  $("enforce").disabled = $("todevelop").disabled = j.state === "running";
  $("todevelop").hidden = j.mode !== "secure";
  const key = JSON.stringify(j.probes || []);
  if (key === lastProbeKey) return;
  lastProbeKey = key;
  const ps = j.probes || [];
  $("probes").innerHTML = ps.length ? `<tr><th>component</th><th>tries to</th><th>policy says</th><th>QNX answered</th></tr>` + ps.map(p =>
    `<tr><td>${esc(p.component)}</td><td style="text-align:left">${esc(p.what)}</td><td>${p.expect}</td><td class="${p.ok ? "ok" : "no"}" title="${esc(p.why || "")}">${p.ok ? "✓ " : "✗ "}${p.result}</td></tr>`).join("") : "";
}

// ---- live tuning: change the running system without a rebuild --------------------
let appliedJson = "", autoTuneTimer = null, tuning = false;
const canTune = () => liveNames.length && lastJobState !== "running" && checked && checked.model.system.name === lastSystem &&
                      !checked.findings.some(f => f.level === "error");
function updateTuneBtn() {
  const b = $("tunelive");
  b.disabled = !canTune() || tuning;
  b.classList.toggle("pending", !!appliedJson && JSON.stringify(model) !== appliedJson);
}
async function applyLive(auto = false) {
  if (!canTune() || tuning) return;
  tuning = true; updateTuneBtn();
  const sent = JSON.stringify(model);
  let r;
  try {
    r = await (await fetch("/api/tune", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({model: JSON.parse(sent), auto})})).json();
  } catch (e) { r = {ok: false, error: "studio server not reachable"}; }
  tuning = false;
  // The server writes what it did into the run log (QNX tab).
  if (!auto || !r.ok) showTab("rtabs", "qnx");
  await pollJob();
  $("runlog").scrollTop = $("runlog").scrollHeight;
  if (r.ok) { appliedJson = sent; liveRates = {}; livePrev = null; }
  updateTuneBtn();
}
$("tunelive").onclick = () => applyLive(false);

let lastJobState = "";
async function pollJob() {
  try {
    const j = await (await fetch("/api/job")).json();
    if (j.log.length) $("runlog").textContent = j.log.join("\n");
    const p = $("runpill");
    if (j.state === "running") { p.className = "pill run"; p.textContent = "QNX: building…"; }
    else if (j.state === "failed") { p.className = "pill bad"; p.textContent = "QNX: failed"; }
    else if (j.names && j.names.length) { p.className = "pill ok"; p.textContent = `QNX: running ${j.system}`; }
    else { p.className = "pill"; p.textContent = "QNX: not running"; }
    $("run").disabled = j.state === "running" || (checked && checked.findings.some(f => f.level === "error"));
    lastJobState = j.state;
    renderSecurity(j);
    liveNames = j.names || [];
    lastSystem = j.system || "";
    updateTuneBtn();
  } catch (e) { /* server restarting */ }
}
async function pollLive() {
  try {
    const d = await (await fetch("/api/live")).json();
    // Only the system the Studio started (the VM may still hold others' statistics).
    if (d.components) d.components = d.components.filter(r => liveNames.includes(r.name));
    if (d.components) {
      const now = performance.now();
      if (livePrev) {
        const dt = (now - livePrev.t) / 1000;
        for (const r of d.components) {
          const p = livePrev.by[r.name];
          if (p && dt > 0) liveRates[r.name] = Math.max(0, r.misses - p.misses) / dt;
        }
      }
      livePrev = {t: now, by: Object.fromEntries(d.components.map(r => [r.name, r]))};
    }
    live = d;
    if (d.system) { d.system_name = lastSystem; RT.update(d, performance.now()); }
    if (!$("p-runtime").hidden) RT.render(d, (checked ? checked.model.components : model.components), labelOf, colorOf, fmtUs, esc);
    renderLive();
    if (checked) renderSimTable();
  } catch (e) { /* ignore */ }
}
const STATES = ["idle", "working", "sending", "replying", "starting", "locking"];
let seenEv = new Set(), evLines = [];
function renderLive() {
  if (!live || live.error || !live.components || !live.components.length) {
    $("livetable").innerHTML = `<tr><td style="color:var(--dim)">${esc((live && live.error) || "nothing running: press Run on QNX")}</td></tr>`;
    return;
  }
  let h = `<tr><th>component</th><th>pid</th><th>prio</th><th>state</th><th>loops</th><th>jitter max</th><th>resp. max</th><th>misses</th><th>MsgSend max</th><th>in</th><th>value</th></tr>`;
  for (const r of live.components) {
    const st = r.alive ? STATES[r.state] + ((r.state === 2 || r.state === 5) && r.peer ? " → " + r.peer : "") : "exited";
    h += `<tr><td>${esc(r.name)}</td><td>${r.pid}</td><td>${r.prio}</td><td class="${r.alive ? (r.state === 2 && r.age_ms > 500 ? "bad" : "") : "bad"}">${esc(st)}${r.age_ms > 1000 && r.alive ? ` (${(r.age_ms / 1000).toFixed(0)} s)` : ""}</td>
      <td>${r.ticks}</td><td>${r.period_us ? fmtUs(r.jit_max_us) : "–"}</td><td>${r.period_us ? fmtUs(r.resp_max_us) : "–"}</td>
      <td class="${r.misses ? "bad" : ""}">${r.misses}</td><td>${r.lat_max_us ? fmtUs(r.lat_max_us) : "–"}</td><td>${r.msgs_in + r.pulses_in}</td>
      <td>${r.value_label ? esc(r.value_label) + ": " : ""}${r.value}</td></tr>`;
    for (const e of r.events) {
      const k = r.name + e.i + e.t;
      if (seenEv.has(k)) continue;
      seenEv.add(k);
      evLines.unshift(`<div class="l${e.lvl}"><span class="src">${esc(r.name)}</span>${esc(e.msg)}</div>`);
    }
  }
  evLines = evLines.slice(0, 150);
  $("livetable").innerHTML = h;
  $("events").innerHTML = evLines.join("");
}
let prevThr = {};
async function pollThreads() {
  if ($("p-qnx").hidden) return;
  try {
    const d = await (await fetch("/api/threads")).json();
    $("thrage").textContent = d.age_s == null ? "" : `· ${d.age_s}s old${d.error ? " · " + d.error : ""}`;
    if (!d.rows || !d.rows.length) { $("thr").innerHTML = `<tr><td style="color:var(--dim)">no running components</td></tr>`; return; }
    const cur = {};
    $("thr").innerHTML = `<tr><th>process</th><th>tid</th><th>priority</th><th>state</th><th>CPU</th><th>runmask</th></tr>` + d.rows.map(t => {
      const k = t.proc + "/" + t.tid, p = prevThr[k];
      cur[k] = t;
      const c = f => p && p[f] !== t[f] ? ' class="chg"' : "";
      return `<tr><td>${esc(t.proc)}</td><td>${t.tid}</td><td${c("prio")}>${t.prio}${t.policy}</td><td${c("state")}>${esc(t.state)}</td><td>${esc(t.cpu)}</td><td${c("runmask")}>${esc(t.runmask)}</td></tr>`;
    }).join("");
    prevThr = cur;
  } catch (e) { /* ignore */ }
}
setInterval(pollJob, 700);
setInterval(pollLive, 500);
setInterval(pollThreads, 1500);

// ---- tabs, templates, files, keyboard ------------------------------------------
function showTab(bar, t) {
  document.querySelectorAll(`#${bar} button[data-t]`).forEach(b => b.classList.toggle("on", b.dataset.t === t));
  document.querySelectorAll(`#${bar} button[data-t]`).forEach(b => { $("p-" + b.dataset.t).hidden = b.dataset.t !== t; });
  if (t === "sim") renderSim();
  if (t === "runtime") RT.render(live, (checked ? checked.model.components : model.components), labelOf, colorOf, fmtUs, esc);
  if (t === "json") $("json").value = JSON.stringify(model, null, 2);
  if (t === "activity") loadActivity();
}
for (const bar of ["ltabs", "mtabs", "rtabs"]) document.querySelectorAll(`#${bar} button[data-t]`).forEach(b => b.onclick = () => showTab(bar, b.dataset.t));

async function loadTemplates() {
  const list = await (await fetch("/api/templates")).json();
  $("tpl").innerHTML = `<option value="">Examples…</option>` + list.map(t => `<option value="${esc(t.id)}" title="${esc(t.summary)}">${esc(t.title)}</option>`).join("");
}
async function loadTemplate(id) {
  const t = await (await fetch("/api/template?name=" + encodeURIComponent(id))).json();
  if (!t.model) return;
  model = t.model;
  lesson = {title: t.title, lesson: t.lesson};
  selected = 0;
  draft = null;
  commit(`load example: ${t.title}`);
  renderForm();
}
$("tpl").onchange = () => { if ($("tpl").value && leaveDraft()) loadTemplate($("tpl").value); $("tpl").value = ""; };
$("new").onclick = e => {
  const m = $("newmenu");
  m.hidden = !m.hidden;
  if (!m.hidden) { const r = $("new").getBoundingClientRect(); m.style.left = r.left + "px"; m.style.top = r.bottom + 4 + "px"; }
  e.stopPropagation();
};
document.addEventListener("click", e => { if (!$("newmenu").contains(e.target) && e.target !== $("new")) $("newmenu").hidden = true; });
document.querySelectorAll("[data-newlang]").forEach(b => b.onclick = () => {
  $("newmenu").hidden = true;
  if (!leaveDraft()) return;
  const lang = b.dataset.newlang;
  model = {system: {name: "mysystem", cpus: 2, language: lang}, components: [NEW_COMPONENT("task1", lang)]};
  lesson = null; selected = 0;
  draft = null;
  commit(`new system in ${lang === "c" ? "C" : "C++"}`);
  renderForm();
});
$("export").onclick = () => download(`${model.system.name || "model"}.json`, JSON.stringify(model, null, 2));
$("import").onclick = () => $("file").click();
$("file").onchange = async () => {
  const f = $("file").files[0];
  if (!f) return;
  try {
    const m = JSON.parse(await f.text());
    model = m.model || m;
    lesson = m.lesson ? {title: m.title, lesson: m.lesson} : null;
    selected = 0;
  draft = null;
    commit(`open ${f.name}`);
    renderForm();
  } catch (e) { alert("Not a model file: " + e.message); }
  $("file").value = "";
};
$("histbtn").onclick = e => {
  const m = $("histmenu");
  m.hidden = !m.hidden;
  const r = e.target.getBoundingClientRect();
  m.style.left = r.left + "px"; m.style.top = r.bottom + 4 + "px";
};
$("history").onclick = e => { const d = e.target.closest("[data-i]"); if (d) goto(+d.dataset.i); };
document.addEventListener("click", e => { if (!e.target.closest("#histmenu,#histbtn")) $("histmenu").hidden = true; });
$("undo").onclick = undo;
$("redo").onclick = redo;
document.addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    if (!$("p-json").hidden && !$("jsonapply").disabled) applyJson();
    else if (draft && (draft.dirty || draft.index < 0)) saveDraft();
    return;
  }
  if (e.key === "Escape" && document.querySelector("main > section.maxed")) {
    document.querySelector("main > section.maxed .maxbtn").click(); return;
  }
  if (e.key === "Escape" && draft && (draft.dirty || draft.index < 0) && !$("p-form").hidden) { cancelDraft(); return; }
  const inText = e.target.tagName === "TEXTAREA" || (e.target.tagName === "INPUT" && e.target.type === "text");
  if (inText) return;  // text fields keep their own undo
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
});

(async () => {
  await loadTemplates();
  await loadTemplate("06_vehicle_ecu");
})();
