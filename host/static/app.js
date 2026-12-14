// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio page: model editor (form + JSON), undo/redo, instant
// simulator, checks, editable generated code, and the live QNX view.
"use strict";

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));
const COLORS = ["#a371f7", "#3fb950", "#58a6ff", "#f778ba", "#d29922", "#39c5cf", "#ff7b72", "#bc8cff", "#7ee787", "#ffa657"];
const colorOf = i => COLORS[i % COLORS.length];
const fmtUs = v => v >= 10000 ? (v / 1000).toFixed(1) + " ms" : v >= 1000 ? (v / 1000).toFixed(2) + " ms" : Math.round(v) + " µs";

const NEW_COMPONENT = name => ({name, priority: 10, policy: "RR", cpus: [], timer: {period_us: 10000, work_us: 500, deadline_us: 0},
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
function commit(label, key = null) {
  const json = JSON.stringify(model);
  if (hpos >= 0 && hist[hpos].json === json) return;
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
  hpos = i;
  model = JSON.parse(hist[i].json);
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
  if (document.activeElement !== $("json")) $("json").value = JSON.stringify(model, null, 2);
  clearTimeout(checkTimer);
  checkTimer = setTimeout(runCheck, 120);
}

async function runCheck() {
  const my = ++checkSeq;
  let r;
  try {
    r = await (await fetch("/api/check", {method: "POST", headers: {"Content-Type": "application/json"},
                                          body: JSON.stringify({model})})).json();
  } catch (e) { $("checkpill").textContent = "studio server not reachable"; return; }
  if (my !== checkSeq) return;  // a newer change is already on its way
  const first = !checked;
  checked = r;
  if (first) renderForm();
  const t0 = performance.now();
  sim = SIM.simulate(r.model, 200);
  const ms = performance.now() - t0;
  renderChecks();
  renderSim(ms);
  renderFiles();
}

// ---- model form ------------------------------------------------------------------
function get(obj, path) { return path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj); }
function set(obj, path, v) {
  const ks = path.split("."), last = ks.pop();
  let o = obj;
  for (const k of ks) { if (o[k] == null || typeof o[k] !== "object") o[k] = {}; o = o[k]; }
  o[last] = v;
}

function field(label, path, type, opts = {}) {
  const c = model.components[selected];
  // Show the default when the model doesn't set the field (the checked, normalised model has it).
  const nc = checked && checked.model.components[selected];
  const norm = nc && nc.name === c.name ? nc : null;  // only if the check is for this model
  let v = get(c, path);
  if (v === undefined && norm) v = get(norm, path);
  const id = "f_" + path.replace(/\./g, "_");
  let input;
  if (type === "select") input = `<select id="${id}" data-p="${path}">${opts.options.map(o => `<option${o === v ? " selected" : ""}>${o}</option>`).join("")}</select>`;
  else if (type === "check") input = `<input type="checkbox" id="${id}" data-p="${path}" data-type="check"${v ? " checked" : ""}>`;
  else input = `<input type="${type}" id="${id}" data-p="${path}" data-type="${type}" value="${esc(v ?? "")}"${opts.min != null ? ` min="${opts.min}"` : ""}${opts.max != null ? ` max="${opts.max}"` : ""}${opts.step ? ` step="${opts.step}"` : ""}>`;
  return `<div class="row"><label for="${id}">${label}</label>${input}${opts.hint ? `<span class="hint">${opts.hint}</span>` : ""}</div>`;
}

const HOOKS = [
  ["tick", "on_tick(uint64_t tick): every period, after the period's work"],
  ["message", "on_message(const qcs::Msg &msg, qcs::Reply &reply): for each request (set reply.value)"],
  ["pulse", "on_pulse(int value): for each pulse received"],
  ["write", "io_write: `data` holds what was written to the resource manager"],
  ["init", "main(): once, after setup and before the event loop"],
  ["globals", "file scope: your own variables and functions"],
  ["includes", "extra #include lines"],
];

function renderForm() {
  const p = $("p-form");
  const s = model.system;
  let h = `<h2>System</h2>
    <div class="row"><label>name</label><input type="text" data-sys="name" value="${esc(s.name || "")}"></div>
    <div class="row"><label>CPUs</label><input type="number" data-sys="cpus" min="1" max="8" value="${s.cpus || 2}"><span class="hint">the QEMU VM has 2</span></div>
    <h2>Components</h2><div class="comp-list" id="complist"></div>
    <div class="row"><button class="small" id="addc">+ Add</button><button class="small" id="dupc">Duplicate</button>
      <button class="small" id="upc">↑</button><button class="small" id="downc">↓</button><button class="small danger" id="delc">Delete</button></div>`;
  const c = model.components[selected];
  if (c) {
    const ncpu = s.cpus || 2;
    const others = model.components.filter((_, i) => i !== selected).map(x => x.name);
    h += `<fieldset><legend>${esc(c.name)} · scheduling</legend>
      ${field("name", "name", "text")}
      ${field("description", "description", "text")}
      ${field("priority", "priority", "number", {min: 1, max: 254, hint: "1–254 · >63 needs the priority ability"})}
      ${field("policy", "policy", "select", {options: ["FIFO", "RR", "OTHER"]})}
      <div class="row"><label>CPUs (runmask)</label>${Array.from({length: ncpu}, (_, k) =>
        `<label style="width:auto"><input type="checkbox" data-cpu="${k}"${(c.cpus || []).includes(k) ? " checked" : ""}> ${k}</label>`).join(" ")}
        <span class="hint">none = any CPU</span></div>
      ${field("user (uid)", "user", "number", {min: 0, hint: "0 = automatic (301, 302, …)"})}
      ${field("security type", "security_type", "text", {hint: "empty = qcs_<name>_t"})}
    </fieldset>
    <fieldset><legend>timer · periodic work</legend>
      ${field("period (µs)", "timer.period_us", "number", {min: 0, step: 100, hint: "0 = no timer"})}
      ${field("work (µs)", "timer.work_us", "number", {min: 0, step: 50})}
      ${field("deadline (µs)", "timer.deadline_us", "number", {min: 0, step: 100, hint: "0 = the period"})}
    </fieldset>
    <fieldset><legend>server · channel (name_attach)</legend>
      ${field("enabled", "server.enabled", "check")}
      ${field("work per request", "server.reply_work_us", "number", {min: 0, step: 10, hint: "µs"})}
      ${field("priority inherit.", "server.priority_inheritance", "check", {hint: "off = _NTO_CHF_FIXED_PRIORITY"})}
    </fieldset>
    <fieldset><legend>sends (every N periods)</legend>
      ${(c.sends || []).map((sd, i) => `<div class="send">
        <select data-send="${i}" data-k="to">${others.concat(others.includes(sd.to) ? [] : [sd.to]).map(o => `<option${o === sd.to ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>
        <select data-send="${i}" data-k="kind"><option value="send"${sd.kind !== "pulse" ? " selected" : ""}>MsgSend</option><option value="pulse"${sd.kind === "pulse" ? " selected" : ""}>pulse</option></select>
        <input type="number" min="1" data-send="${i}" data-k="every" value="${sd.every || 1}" title="every N periods">
        <button class="small" data-delsend="${i}" title="remove">×</button></div>`).join("")}
      <button class="small" id="addsend"${others.length ? "" : " disabled"}>+ Add send</button>
    </fieldset>
    <fieldset><legend>resource manager (resmgr_attach)</legend>
      ${field("path", "resmgr.path", "text", {hint: "e.g. /dev/actuator · empty = none"})}
      ${field("thread priority", "resmgr.priority", "number", {min: 0, hint: "0 = component's"})}
    </fieldset>
    <fieldset><legend>CPU load threads</legend>
      ${field("threads", "load.threads", "number", {min: 0, max: 16})}
      ${field("priority", "load.priority", "number", {min: 1, max: 254, hint: "keep below 21 (io-sock)"})}
      ${field("busy %", "load.duty_pct", "number", {min: 1, max: 100})}
    </fieldset>
    <fieldset><legend>custom C++ code (pasted into ${esc(c.name)}.cpp)</legend>
      <div class="codehint">Available: <code>comp.log(level, fmt, ...)</code>, <code>comp.set_value(v, "label")</code>, <code>comp.value()</code>, <code>qcs::busy_us(us)</code></div>
      ${HOOKS.map(([k, d]) => `<div class="codehint">${d}</div><textarea class="code" spellcheck="false" data-code="${k}">${esc((c.code || {})[k] || "")}</textarea>`).join("")}
    </fieldset>
    <fieldset><legend>extra policy abilities</legend>
      <div class="row"><label>abilities</label><input type="text" data-abil value="${esc((c.abilities || []).join(", "))}"><span class="hint">comma separated</span></div>
    </fieldset>`;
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
  el.innerHTML = model.components.map((c, i) => {
    const t = c.timer || {};
    const meta = [`${c.priority ?? 10}${(c.policy || "RR")[0].toLowerCase()}`, t.period_us ? `${t.period_us / 1000} ms` : "",
                  c.server && c.server.enabled ? "server" : "", c.load && c.load.threads ? `load×${c.load.threads}` : ""].filter(Boolean).join(" · ");
    return `<div class="item${i === selected ? " on" : ""}" data-i="${i}"><span class="swatch" style="background:${colorOf(i)}"></span>${esc(c.name)}<span class="meta">${meta}</span></div>`;
  }).join("");
  el.querySelectorAll(".item").forEach(d => d.onclick = () => { selected = +d.dataset.i; renderForm(); renderSim(); });
}

function bindForm() {
  const p = $("p-form");
  const c = () => model.components[selected];
  p.querySelectorAll("[data-sys]").forEach(inp => inp.oninput = () => {
    const k = inp.dataset.sys;
    model.system[k] = k === "cpus" ? Math.max(1, +inp.value || 1) : inp.value;
    commit(`system ${k} → ${inp.value}`, "sys." + k);
    if (k === "cpus") renderForm();
  });
  p.querySelectorAll("[data-p]").forEach(inp => {
    const path = inp.dataset.p, type = inp.dataset.type;
    const ev = type === "check" || inp.tagName === "SELECT" ? "onchange" : "oninput";
    inp[ev] = () => {
      const v = type === "check" ? inp.checked : type === "number" ? (inp.value === "" ? 0 : +inp.value) : inp.value;
      const old = c().name;
      set(c(), path, v);
      if (path === "name") for (const o of model.components) for (const s of o.sends || []) if (s.to === old) s.to = v;
      commit(`${c().name}: ${path.replace("_us", "").replace(".", " ")} → ${v}`, `${selected}.${path}`);
      if (path === "name") renderForm();
    };
  });
  p.querySelectorAll("[data-cpu]").forEach(cb => cb.onchange = () => {
    const k = +cb.dataset.cpu, cur = new Set(c().cpus || []);
    cb.checked ? cur.add(k) : cur.delete(k);
    c().cpus = [...cur].sort();
    commit(`${c().name}: CPUs → ${c().cpus.length ? c().cpus.join(",") : "any"}`);
  });
  p.querySelectorAll("[data-send]").forEach(inp => {
    const ev = inp.tagName === "SELECT" ? "onchange" : "oninput";
    inp[ev] = () => {
      const s = c().sends[+inp.dataset.send], k = inp.dataset.k;
      s[k] = k === "every" ? Math.max(1, +inp.value || 1) : inp.value;
      commit(`${c().name}: send ${k} → ${s[k]}`, `${selected}.send.${inp.dataset.send}.${k}`);
    };
  });
  p.querySelectorAll("[data-delsend]").forEach(b => b.onclick = () => {
    const s = c().sends.splice(+b.dataset.delsend, 1)[0];
    commit(`${c().name}: remove send to ${s.to}`);
    renderForm();
  });
  const addsend = $("addsend");
  if (addsend) addsend.onclick = () => {
    const target = model.components.find((_, i) => i !== selected);
    (c().sends = c().sends || []).push({to: target.name, kind: "send", every: 1});
    commit(`${c().name}: add send to ${target.name}`);
    renderForm();
  };
  p.querySelectorAll("[data-code]").forEach(ta => ta.oninput = () => {
    (c().code = c().code || {})[ta.dataset.code] = ta.value;
    commit(`${c().name}: edit ${ta.dataset.code} code`, `${selected}.code.${ta.dataset.code}`);
  });
  const ab = p.querySelector("[data-abil]");
  if (ab) ab.oninput = () => {
    c().abilities = ab.value.split(",").map(x => x.trim()).filter(Boolean);
    commit(`${c().name}: abilities → ${ab.value}`, `${selected}.abil`);
  };
  $("addc").onclick = () => {
    let n = 1;
    while (model.components.some(x => x.name === `task${n}`)) n++;
    model.components.push(NEW_COMPONENT(`task${n}`));
    selected = model.components.length - 1;
    commit(`add component task${n}`);
    renderForm();
  };
  $("dupc").onclick = () => {
    if (!c()) return;
    const d = JSON.parse(JSON.stringify(c()));
    let n = 2;
    while (model.components.some(x => x.name === `${c().name}${n}`)) n++;
    d.name = `${c().name}${n}`;
    model.components.splice(selected + 1, 0, d);
    selected++;
    commit(`duplicate as ${d.name}`);
    renderForm();
  };
  $("delc").onclick = () => {
    if (!c()) return;
    const n = c().name;
    model.components.splice(selected, 1);
    for (const o of model.components) o.sends = (o.sends || []).filter(s => s.to !== n);
    selected = Math.max(0, selected - 1);
    commit(`delete ${n}`);
    renderForm();
  };
  $("upc").onclick = () => move(-1);
  $("downc").onclick = () => move(1);
}
function move(d) {
  const j = selected + d;
  if (j < 0 || j >= model.components.length) return;
  [model.components[selected], model.components[j]] = [model.components[j], model.components[selected]];
  selected = j;
  commit(`move ${model.components[j].name} ${d < 0 ? "up" : "down"}`);
  renderForm();
}

// JSON editor: any valid JSON is applied immediately.
$("json").oninput = () => {
  try {
    const m = JSON.parse($("json").value);
    if (!m || !Array.isArray(m.components)) throw new Error("needs a \"components\" array");
    model = m;
    $("jsonerr").textContent = "";
    selected = Math.min(selected, Math.max(0, model.components.length - 1));
    commit("edit JSON by hand", "json");
  } catch (e) { $("jsonerr").textContent = "Not applied: " + e.message; }
};
$("json").onblur = () => { $("json").value = JSON.stringify(model, null, 2); renderForm(); };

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
let live = null, livePrev = null, liveRates = {}, liveNames = [];
function renderSim(ms) {
  if (!sim || !checked) return;
  const comps = checked.model.components;
  const winUs = +$("win").value * 1000;
  const cv = $("timeline"), dpr = devicePixelRatio || 1;
  const laneH = 20, cpuH = 16, top = 18, labelW = 110;
  const H = top + comps.length * laneH + 10 + sim.ncpu * cpuH + 8;
  const W = cv.clientWidth;
  cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + "px";
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = "#0f141a"; g.fillRect(0, 0, W, H);
  const x = t => labelW + (t / winUs) * (W - labelW - 8);
  // grid
  g.font = "10px system-ui"; g.fillStyle = "#8b949e"; g.strokeStyle = "#21262d";
  const step = winUs <= 20000 ? 1000 : winUs <= 50000 ? 5000 : winUs <= 100000 ? 10000 : 20000;
  for (let t = 0; t <= winUs; t += step) { g.beginPath(); g.moveTo(x(t), top - 4); g.lineTo(x(t), H); g.stroke(); g.fillText(t / 1000 + " ms", x(t) + 2, 11); }
  const colors = {run: "#3fb950", wait: "#d29922", blocked: "#f85149"};
  comps.forEach((c, i) => {
    const y = top + i * laneH;
    g.fillStyle = i === selected ? "#e6edf3" : "#c9d1d9";
    g.font = (i === selected ? "bold " : "") + "11px system-ui";
    g.fillText(c.name.slice(0, 14), 6, y + 13);
    g.fillStyle = colorOf(i); g.fillRect(labelW - 10, y + 4, 4, laneH - 8);
    for (const s of sim.lanes[i]) {
      if (s.start > winUs) break;
      g.fillStyle = colors[s.v];
      g.fillRect(x(s.start), y + 4, Math.max(1, x(Math.min(s.end, winUs)) - x(s.start)), laneH - 8);
    }
    if (c.timer.period_us) {  // release markers
      g.fillStyle = "#e6edf388";
      for (let t = 0; t <= winUs; t += c.timer.period_us) { g.beginPath(); g.moveTo(x(t) - 3, y + 1); g.lineTo(x(t) + 3, y + 1); g.lineTo(x(t), y + 5); g.fill(); }
    }
  });
  const cy0 = top + comps.length * laneH + 10;
  for (let k = 0; k < sim.ncpu; k++) {
    const y = cy0 + k * cpuH;
    g.fillStyle = "#8b949e"; g.font = "11px system-ui"; g.fillText(`CPU${k} ${Math.round(sim.cpuLoad[k] * 100)}%`, 6, y + 11);
    for (const s of sim.cpuLanes[k]) {
      if (s.start > winUs) break;
      const isLoad = s.v.endsWith("L"), ci = parseInt(s.v, 10);
      g.fillStyle = isLoad ? colorOf(ci) + "55" : colorOf(ci);
      g.fillRect(x(s.start), y + 2, Math.max(1, x(Math.min(s.end, winUs)) - x(s.start)), cpuH - 4);
    }
  }
  const misses = sim.stats.reduce((a, s) => a + s.misses, 0);
  $("simstat").innerHTML = `simulated <b>200 ms</b> in <b>${ms ? ms.toFixed(0) : "–"} ms</b> · deadline misses: <b style="color:${misses ? "var(--bad)" : "var(--ok)"}">${misses}</b>`;
  renderSimTable();
  const l = lesson;
  $("lesson").innerHTML = l ? `<div class="lesson"><b>${esc(l.title)}</b><br>${esc(l.lesson)}</div>` : "";
}

function renderSimTable() {
  const comps = checked.model.components;
  const running = live && !live.error && live.components && live.components.length;
  const realBy = {};
  if (running) for (const r of live.components) realBy[r.name] = r;
  $("realhdr").innerHTML = running ? `<span style="color:var(--info);text-transform:none;letter-spacing:0">· blue = measured on QNX</span>` : "";
  const cls = (bad, good) => bad ? "bad" : good ? "good" : "";
  let h = `<tr><th>component</th><th>prio</th><th>period</th><th>worst response</th><th>deadline</th><th>misses/s</th><th>blocked max</th><th>CPU</th>${running ? "<th>QNX worst resp.</th><th>QNX misses/s</th><th>QNX MsgSend max</th>" : ""}</tr>`;
  comps.forEach((c, i) => {
    const s = sim.stats[i], r = realBy[c.name];
    const per = c.timer.period_us;
    h += `<tr class="${i === selected ? "sel" : ""}"><td><span style="color:${colorOf(i)}">■</span> ${esc(c.name)}</td><td>${c.priority}${c.policy[0].toLowerCase()}</td>
      <td>${per ? fmtUs(per) : "–"}</td>
      <td class="${per ? cls(s.respMax > s.deadline, s.respMax <= s.deadline) : ""}">${per ? (s.done ? fmtUs(s.respMax) : "never ran") : "–"}</td>
      <td>${per ? fmtUs(s.deadline) : "–"}</td>
      <td class="${per ? cls(s.missRate > 0, s.missRate === 0) : ""}">${per ? s.missRate.toFixed(0) : "–"}</td>
      <td class="${cls(s.blockedMax > (per || 1e12) / 2, false)}">${s.blockedMax ? fmtUs(s.blockedMax) : "–"}</td>
      <td>${(s.cpuShare * 100).toFixed(0)}%</td>`;
    if (running) {
      h += r ? `<td class="real">${per ? fmtUs(r.resp_max_us) : "–"}</td><td class="real">${per ? (liveRates[c.name] ?? 0).toFixed(0) : "–"}</td><td class="real">${r.lat_max_us ? fmtUs(r.lat_max_us) : "–"}</td>`
             : `<td colspan="3" style="color:var(--dim)">not running</td>`;
    }
    h += "</tr>";
  });
  $("simtable").innerHTML = h;
}
$("win").onchange = () => renderSim();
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
$("files").onchange = () => { fileSel = $("files").value; showFile(); };
$("code").oninput = () => {
  if (fileSel === "qcs_runtime.h") return;
  model.overrides = model.overrides || {};
  model.overrides[fileSel] = $("code").value;
  commit(`edit ${fileSel} by hand`, "file." + fileSel);
};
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
  livePrev = null; liveRates = {};
};
$("stop").onclick = async () => { await fetch("/api/stop", {method: "POST"}); };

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
    liveNames = j.names || [];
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
    renderLive();
    if (checked) renderSimTable();
  } catch (e) { /* ignore */ }
}
const STATES = ["idle", "working", "sending", "replying", "starting"];
let seenEv = new Set(), evLines = [];
function renderLive() {
  if (!live || live.error || !live.components || !live.components.length) {
    $("livetable").innerHTML = `<tr><td style="color:var(--dim)">${esc((live && live.error) || "nothing running: press Run on QNX")}</td></tr>`;
    return;
  }
  let h = `<tr><th>component</th><th>pid</th><th>prio</th><th>state</th><th>loops</th><th>jitter max</th><th>resp. max</th><th>misses</th><th>MsgSend max</th><th>in</th><th>value</th></tr>`;
  for (const r of live.components) {
    const st = r.alive ? STATES[r.state] + (r.state === 2 && r.peer ? " → " + r.peer : "") : "exited";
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
setInterval(pollLive, 600);
setInterval(pollThreads, 1500);

// ---- tabs, templates, files, keyboard ------------------------------------------
function showTab(bar, t) {
  document.querySelectorAll(`#${bar} button`).forEach(b => b.classList.toggle("on", b.dataset.t === t));
  document.querySelectorAll(`#${bar} button`).forEach(b => { $("p-" + b.dataset.t).hidden = b.dataset.t !== t; });
  if (t === "sim") renderSim();
  if (t === "json") $("json").value = JSON.stringify(model, null, 2);
}
for (const bar of ["ltabs", "mtabs", "rtabs"]) document.querySelectorAll(`#${bar} button`).forEach(b => b.onclick = () => showTab(bar, b.dataset.t));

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
  commit(`load example: ${t.title}`);
  renderForm();
}
$("tpl").onchange = () => { if ($("tpl").value) loadTemplate($("tpl").value); $("tpl").value = ""; };
$("new").onclick = () => {
  model = {system: {name: "mysystem", cpus: 2}, components: [NEW_COMPONENT("task1")]};
  lesson = null; selected = 0;
  commit("new system");
  renderForm();
};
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
  const inText = e.target.tagName === "TEXTAREA" || (e.target.tagName === "INPUT" && e.target.type === "text");
  if (inText) return;  // text fields keep their own undo
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
});

(async () => {
  await loadTemplates();
  await loadTemplate("06_vehicle_ecu");
})();
