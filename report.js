// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio: evidence report. One self-contained HTML file (print it to PDF)
// that collects, for one system, everything a reviewer needs to judge its timing and
// isolation: the model, the checks, the guaranteed response-time bounds and what they
// assume, the simulation, what QNX measured, the security policy and how it was tested,
// and the SHA-256 of every generated file so the evidence can be tied to a build.
"use strict";

const REPORT = (() => {
  const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));
  const us = v => v == null || !isFinite(v) ? "–" : v >= 1000 ? (v / 1000).toFixed(2) + " ms" : Math.round(v) + " µs";
  const POL = {1: "FIFO", 2: "RR", 3: "OTHER"};

  async function sha256(text) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
  }

  async function build({model, findings, files, edited, sim, rta, live, info, timeline, labelOf}) {
    const comps = model.components;
    const now = new Date();
    const per = comps.filter(c => c.timer.period_us && c.policy !== "OTHER");
    const proven = c => { const b = rta[c.name]; return b && isFinite(b.bound) && b.bound <= b.D; };
    const nProven = per.filter(proven).length;
    const errors = findings.filter(f => f.level === "error"), warns = findings.filter(f => f.level === "warning");
    const liveBy = live ? Object.fromEntries(live.map(r => [r.name, r])) : {};
    const measuredMisses = live ? per.reduce((a, c) => a + ((liveBy[c.name] || {}).misses || 0), 0) : null;
    const probes = (info.probes || []).length && info.enforced_for === model.system.name ? info.probes : [];
    const probesOk = probes.filter(p => p.ok).length;
    const hashes = [];
    for (const name of Object.keys(files).sort()) hashes.push({name, sha: await sha256(files[name]), bytes: files[name].length, edited: edited.includes(name)});
    const modelJson = JSON.stringify(model, null, 2);
    const modelSha = await sha256(modelJson);

    // ---- requirements and evidence -------------------------------------------------
    const ncpu = model.system.cpus || 2, allm = (1 << ncpu) - 1;
    const maskOf = c => (c.cpus && c.cpus.length ? c.cpus.reduce((m, x) => m | (1 << x), 0) & allm : allm) || allm;
    const granted = c => {  // same rule as codegen.granted_priority
      let top = Math.max(c.priority, c.load.threads ? c.load.priority : 0, c.resmgr.priority || 0);
      if (!(c.server.enabled && !c.server.priority_inheritance))
        for (const o of comps) for (const s of o.sends) if (s.to === c.name) top = Math.max(top, o.priority);
      return top;
    };
    const rid = (c, k) => (c.requirements && c.requirements[k]) || `${k === "timing" ? "TIM" : "ISO"}-${c.name.toUpperCase()}`;
    const costs = model.system.overheads && model.system.overheads.source ? `includes measured kernel costs (${esc(model.system.overheads.source)})` : "built-in kernel cost defaults";
    const reqRows = [];
    for (const c of comps) {
      const i = comps.indexOf(c), t = c.timer, b = rta[c.name], s = sim.stats[i], r = liveBy[c.name];
      if (t.period_us && b) {
        const pr = proven(c), meas = r && !r.external ? r : null;
        const measOk = meas ? meas.misses === 0 && meas.resp_max_us <= b.D : null;
        const v = pr && measOk !== false ? (meas ? "verified" : "proven (not measured)") : pr ? "proven, but QNX measured misses" : "not verified";
        reqRows.push(`<tr><td><b>${esc(rid(c, "timing"))}</b></td><td>${esc(labelOf(c))} completes every period (${us(t.period_us)}) within ${us(b.D)} of its release.</td>
          <td>analysis: ${isFinite(b.bound) ? `≤ ${us(b.bound)}` : "no bound: " + esc(b.reason)} (${costs})<br>simulation: worst ${us(s.respMax)}, ${s.missRate.toFixed(0)} misses/s<br>
          ${meas ? `QNX: worst ${us(meas.resp_max_us)}, ${meas.misses} misses in ${meas.ticks} periods` : "QNX: not measured"}</td>
          <td class="${v === "verified" ? "ok" : v.startsWith("proven (") ? "warn" : "bad"}">${v}</td></tr>`);
      }
      const targets = [...new Set(c.sends.map(x => x.to))];
      const names = [c.server.enabled ? "/dev/name/local/" + c.name : "", c.resmgr.path].filter(Boolean);
      const pr = probes.filter(p => p.component === c.name), prOk = pr.filter(p => p.ok).length;
      const v = pr.length && prOk === pr.length ? "verified" : pr.length ? "not verified" : "specified (policy not enforced)";
      reqRows.push(`<tr><td><b>${esc(rid(c, "isolation"))}</b></td><td>${esc(labelOf(c))} runs as user ${c.user}, type ${esc(c.security_type || "qcs_" + c.name + "_t")}, in its own process; it may connect only to ${targets.length ? targets.map(esc).join(", ") : "no other component"}, use priorities up to ${granted(c)} and register ${names.length ? names.map(esc).join(", ") : "no names"}.</td>
        <td>generated policy (section 7)${pr.length ? `<br>enforced on QNX: ${prOk} of ${pr.length} probes as the policy says (${pr.map(p => esc(p.what) + " → " + p.result).join("; ")})` : ""}</td>
        <td class="${v === "verified" ? "ok" : v.startsWith("specified") ? "warn" : "bad"}">${v}</td></tr>`);
    }
    const ffiRows = comps.map(c => {
      const m = maskOf(c);
      const preempt = comps.filter(o => o !== c && (o.priority >= c.priority || (o.load.threads && o.load.priority >= c.priority)) && (maskOf(o) & m)).map(o => esc(o.name) + (o.priority >= c.priority ? ` (${o.priority})` : ` load (${o.load.priority})`));
      for (const bg of model.system.background || []) if (bg.priority >= c.priority) preempt.push(esc(bg.name) + ` (${bg.priority}, platform)`);
      const waits = c.sends.filter(x => x.kind !== "pulse").map(x => { const sv = comps.find(o => o.name === x.to); return sv ? `${esc(sv.name)} (MsgSend, inheritance ${sv.server.priority_inheritance ? "on" : "OFF"})` : esc(x.to); });
      for (const l of c.locks || []) { const mx = (model.mutexes || []).find(x => x.name === l.mutex); const others = comps.filter(o => o !== c && (o.locks || []).some(x => x.mutex === l.mutex)).map(o => o.name); if (mx && others.length) waits.push(`mutex ${esc(mx.name)} with ${others.map(esc).join(", ")} (${mx.protocol})`); }
      const b = rta[c.name];
      return `<tr><td>${esc(labelOf(c))}</td><td>own process, user ${c.user}, type ${esc(c.security_type || "qcs_" + c.name + "_t")}</td>
        <td>${c.cpus.length ? "CPU " + c.cpus.join(", ") : "any CPU"}; can be preempted by ${preempt.length ? preempt.join(", ") : "nothing in the model"}</td>
        <td>${waits.length ? waits.join("<br>") : "never waits for another component"}</td>
        <td>${b && isFinite(b.bound) ? `all of it is inside the bound ${us(b.bound)} ≤ ${us(b.D)}` : b ? "not bounded: " + esc(b.reason || "") : "no deadline"}</td></tr>`;
    }).join("");

    const verdict = (ok, text) => `<span class="v ${ok ? "ok" : "bad"}">${ok ? "✓" : "✗"}</span> ${text}`;
    const sum = [
      verdict(nProven === per.length, `<b>${nProven} of ${per.length}</b> deadlines proven by response-time analysis`),
      verdict(!errors.length, `<b>${errors.length}</b> errors, ${warns.length} warnings in the checks`),
      live ? verdict(measuredMisses === 0, `measured on QNX: <b>${measuredMisses}</b> deadline misses in total (${esc(info.target.split(" ").slice(0, 3).join(" "))})`)
           : `<span class="v na">–</span> not measured on QNX in this report (run the system, then generate the report)`,
      probes.length ? verdict(probesOk === probes.length, `security policy <b>enforced</b> on QNX: ${probesOk} of ${probes.length} probe results as the policy says`)
                    : `<span class="v na">–</span> security policy not enforced in this report (🔒 Enforce policy on QNX, then generate the report)`,
    ];

    // Timing table
    const timing = comps.map((c, i) => {
      const s = sim.stats[i], b = rta[c.name], r = liveBy[c.name];
      const t = c.timer;
      if (!t.period_us) return "";
      const why = !b ? "" : isFinite(b.bound) ? `own ${us(b.C)} · blocking ${us(b.B)} · ${b.hp} higher/equal-priority sources on ${b.m} CPU${b.m > 1 ? "s" : ""}` : esc(b.reason);
      return `<tr><td>${esc(labelOf(c))}</td><td>${c.priority} ${c.policy}</td><td>${us(t.period_us)}</td><td>${us(t.work_us)}${t.extra_us ? ` + ${us(t.extra_us)} measured` : ""}</td>
        <td>${us(b ? b.D : t.deadline_us || t.period_us)}</td>
        <td class="${s.respMax > s.deadline ? "bad" : ""}">${s.done ? us(s.respMax) : "never ran"} · ${s.missRate.toFixed(0)}/s</td>
        <td class="${proven(c) ? "ok" : "bad"}">${b && isFinite(b.bound) ? us(b.bound) : "no bound"}<div class="small">${why}</div></td>
        <td>${r ? `${us(r.resp_max_us)} · ${r.misses} misses<div class="small">CPU/period p99 ${us(Math.min(r.exec_p99_us, r.exec_max_us))}, max ${us(r.exec_max_us)} · ${r.ticks} periods</div>` : "–"}</td>
        <td class="${proven(c) ? "ok" : "bad"}">${proven(c) ? "proven" : "not proven"}</td></tr>`;
    }).join("");

    const modelRows = comps.map(c => `<tr><td>${esc(labelOf(c))}<div class="small">${esc(c.name)} · uid ${c.user} · ${esc(c.security_type || "qcs_" + c.name + "_t")}</div></td>
      <td>${c.priority} ${c.policy}</td><td>${c.cpus.length ? "CPU " + c.cpus.join(", ") : "any"}</td>
      <td>${c.timer.period_us ? `${us(c.timer.period_us)}, work ${us(c.timer.work_us)}${c.timer.extra_us ? " + " + us(c.timer.extra_us) : ""}, deadline ${us(c.timer.deadline_us || c.timer.period_us)}` : "–"}</td>
      <td>${c.server.enabled ? `/dev/name/local/${esc(c.name)}, ${us(c.server.reply_work_us)} per request, inheritance ${c.server.priority_inheritance ? "on" : "OFF"}` : "–"}</td>
      <td>${c.sends.map(s => `${s.kind === "pulse" ? "pulse" : "MsgSend"} → ${esc(s.to)}${s.every > 1 ? " every " + s.every : ""}`).join("<br>") || "–"}</td>
      <td>${(c.locks || []).map(l => `${esc(l.mutex)} ${us(l.hold_us)}`).join("<br>") || "–"}</td>
      <td>${c.load.threads ? `${c.load.threads} × ${c.load.duty_pct}% at ${c.load.priority}` : "–"}${c.resmgr.path ? `<br>resmgr ${esc(c.resmgr.path)}` : ""}</td></tr>`).join("");
    const mutexRows = (model.mutexes || []).map(m => `<tr><td>${esc(m.name)}</td><td>${({inherit: "PTHREAD_PRIO_INHERIT", ceiling: "PTHREAD_PRIO_PROTECT, ceiling " + m.ceiling, none: "PTHREAD_PRIO_NONE"})[m.protocol]}</td>
      <td>${comps.filter(c => (c.locks || []).some(l => l.mutex === m.name)).map(c => esc(c.name)).join(", ")}</td></tr>`).join("");

    const findRows = findings.map(f => `<tr><td class="${f.level === "error" ? "bad" : f.level === "warning" ? "warn" : ""}">${f.level}</td><td>${esc(f.component || "system")}</td><td>${esc(f.message)}<div class="small">${esc(f.why)}</div></td><td class="small">${esc(f.rule)}</td></tr>`).join("");

    const measRows = live ? comps.map(c => {
      const r = liveBy[c.name];
      if (!r) return "";
      const res = r.res || {};
      return `<tr><td>${esc(labelOf(c))}</td><td>${r.prio} ${POL[r.policy] || r.policy}</td><td>${r.ticks}</td><td>${r.period_us ? us(r.resp_max_us) : "–"}</td><td>${r.misses}</td>
        <td>${r.lat_max_us ? us(r.lat_max_us) : "–"}</td><td>${r.reqs ? `${r.reqs} · p99 ${us(Math.min(r.req_p99_us, r.req_max_us))}` : "–"}</td>
        <td>${(r.locks || []).map(l => `${esc(l.mutex)}: wait ≤ ${us(l.wait_max_us)}, held ≤ ${us(l.hold_max_us)}`).join("<br>") || "–"}</td>
        <td class="small">${res.mem_private ? (res.mem_private / 1024).toFixed(0) + " KB · " + res.threads_n + " threads · " + res.fds + " fds · " + (res.channels || []).length + " ch · " + (res.timers || []).length + " timers" : "–"}</td></tr>`;
    }).join("") : "";

    const probeRows = probes.map(p => `<tr><td>${esc(p.component)}</td><td>${esc(p.what)}</td><td>${p.expect}</td><td class="${p.ok ? "ok" : "bad"}">${p.result}${p.why ? `<div class="small">${esc(p.why)}</div>` : ""}</td></tr>`).join("");
    const diffRows = (info.policy_diff || []).map(d => `<tr><td>${esc(d.type)}</td><td>${d.recorded ? (d.missing.length ? `<span class="bad">${d.missing.map(esc).join("<br>")}</span>` : "nothing") : "not recorded"}</td><td class="small">${d.unused.map(esc).join("<br>") || "–"}</td></tr>`).join("");

    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Evidence report: ${esc(model.system.name)}</title>
<style>
  body { font: 13px/1.45 system-ui, sans-serif; color: #1f2328; margin: 28px auto; max-width: 1100px; padding: 0 18px; }
  h1 { font-size: 22px; margin: 0 0 2px; } h2 { font-size: 16px; margin: 26px 0 8px; border-bottom: 2px solid #d0d7de; padding-bottom: 3px; }
  h3 { font-size: 13px; margin: 14px 0 4px; }
  .meta { color: #57606a; font-size: 12px; } .small { color: #57606a; font-size: 11px; }
  table { border-collapse: collapse; width: 100%; margin: 4px 0 8px; } th, td { border: 1px solid #d0d7de; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { background: #f6f8fa; font-weight: 600; font-size: 12px; }
  .ok { color: #1a7f37; } .bad { color: #cf222e; } .warn { color: #9a6700; }
  .v { display: inline-block; width: 18px; font-weight: 700; } .v.ok { color: #1a7f37; } .v.bad { color: #cf222e; } .v.na { color: #8c959f; }
  .summary { border: 1px solid #d0d7de; border-radius: 8px; padding: 10px 14px; background: #f6f8fa; } .summary div { margin: 3px 0; font-size: 14px; }
  pre { background: #f6f8fa; border: 1px solid #d0d7de; border-radius: 6px; padding: 8px; font-size: 11px; overflow: auto; white-space: pre-wrap; }
  code { font-size: 12px; } img { max-width: 100%; border: 1px solid #d0d7de; border-radius: 6px; }
  ul { margin: 4px 0 4px 20px; padding: 0; }
  @media print { body { margin: 0; max-width: none; } h2 { break-after: avoid; } tr, .summary { break-inside: avoid; } pre { white-space: pre-wrap; } }
</style></head><body>
<h1>Evidence report: system “${esc(model.system.name)}”</h1>
<div class="meta">Generated ${esc(now.toISOString().replace("T", " ").slice(0, 19))} UTC by QNX Composer Studio ${esc(info.commit || "")} ·
  host ${esc(info.host)} · compiler q++ ${esc(info.compiler || "?")} · ${model.system.cpus} CPUs · model SHA-256 <code>${modelSha.slice(0, 16)}…</code></div>

<h2>1. Summary</h2>
<div class="summary">${sum.map(x => `<div>${x}</div>`).join("")}</div>
${model.system.description ? `<p>${esc(model.system.description)}</p>` : ""}

<h2>2. Requirements and evidence</h2>
<p class="small">One timing and one isolation requirement per component (IDs from the model, or TIM-/ISO-&lt;name&gt;), each traced to its evidence. “Verified” means proven by the analysis and, where measured, met on QNX (timing), or every policy probe answered as specified on the enforcing image (isolation).</p>
<table><tr><th>ID</th><th>requirement</th><th>evidence</th><th>status</th></tr>${reqRows.join("")}</table>

<h2>3. Timing</h2>
<table><tr><th>component</th><th>priority</th><th>period</th><th>work per period</th><th>deadline</th><th>simulated worst · misses</th><th>guaranteed ≤ (analysis)</th><th>measured on QNX</th><th>verdict</th></tr>${timing}</table>
<h3>How to read it</h3>
<ul>
  <li><b>Guaranteed ≤</b>: response-time analysis (fixed-priority, global over each component's CPUs): the smallest r with r = C + B + ⌊Σ ⌈(r + T<sub>j</sub> − C<sub>j</sub>)/T<sub>j</sub>⌉·C<sub>j</sub> / m⌋, plus, for each blocking MsgSend and each mutex, the time to get the reply or the mutex. It holds for every release pattern, not just the simulated one; it is a sufficient test (“not proven” does not mean it will miss).</li>
  <li>It covers the configured and the <i>measured</i> work (calibrated from QNX), preemption, runmasks, priority inheritance on channels, PRIO_INHERIT / PRIO_PROTECT / PRIO_NONE mutexes, pulses and CPU load threads. It does <b>not</b> cover kernel and interrupt overheads, cache effects or hypervisor stalls: keep margin, and compare with the measured column.</li>
  <li><b>Simulated</b>: 200 ms in 10 µs steps with QNX's scheduling rules. <b>Measured</b>: qcs_monitor on the QNX target, worst release-to-completion time since start or since the last live tuning.</li>
</ul>
${timeline ? `<h3>Simulated timeline (first 50 ms)</h3><img src="${timeline}" alt="simulated timeline">` : ""}

<h2>4. System model</h2>
<table><tr><th>component</th><th>priority</th><th>CPUs</th><th>timer</th><th>channel</th><th>sends</th><th>mutexes</th><th>load / resmgr</th></tr>${modelRows}</table>
${mutexRows ? `<h3>Mutexes</h3><table><tr><th>mutex</th><th>protocol</th><th>locked by</th></tr>${mutexRows}</table>` : ""}

<h2>5. Checks</h2>
${findRows ? `<table><tr><th>level</th><th>where</th><th>finding</th><th>rule</th></tr>${findRows}</table>` : "<p>No findings.</p>"}

<h2>6. Measured on QNX</h2>
${live ? `<p class="small">Target: ${esc(info.target)} · image: ${esc(info.mode || "?")}${info.mode === "secure" ? " (security policy enforced)" : " (policy recorded, not enforced)"}</p>
<table><tr><th>component</th><th>running priority</th><th>periods</th><th>worst response</th><th>misses</th><th>MsgSend max</th><th>requests · CPU p99</th><th>mutexes</th><th>kernel resources</th></tr>${measRows}</table>`
      : "<p>Not measured: the system was not running on QNX when this report was generated.</p>"}

<h2>7. Freedom from interference and isolation</h2>
<table><tr><th>component</th><th>spatial</th><th>temporal: who can delay it</th><th>blocking: what it waits for</th><th>bounded?</th></tr>${ffiRows}</table>
<p class="small">Spatial: each component is its own QNX process (own address space), user and security type; the kernel enforces the policy below on the secure image. Temporal: fixed-priority preemptive scheduling; only the listed higher- or equal-priority work on shared CPUs, the listed servers and mutex holders can delay a component, and the guaranteed bound accounts for all of them.</p>
<p>Each component runs as its own user and security type. The generated policy (below) grants each type only: running as non-root, the priorities it needs (including those of components that send to it), connections to the components it sends to, the names and paths it registers. On the secure image procnto enforces it; anything else is refused.</p>
${probes.length ? `<h3>Tested on the enforcing image: ${probesOk} of ${probes.length} as the policy says</h3>
<table><tr><th>component (run as its type and user)</th><th>tries to</th><th>policy says</th><th>QNX answered</th></tr>${probeRows}</table>` : "<p><i>The policy has not been enforced and probed for this system in this session.</i></p>"}
${diffRows ? `<h3>Recorded on the develop image vs generated</h3><table><tr><th>type</th><th>used but not granted (would be denied)</th><th>granted but not used</th></tr>${diffRows}</table>` : ""}
<h3>Generated policy (policy.pol)</h3><pre>${esc(files["policy.pol"] || "")}</pre>

<h2>8. Configuration integrity</h2>
<p>SHA-256 of every file generated for this system${edited.length ? ` (<b>${edited.length} edited by hand</b>: ${edited.map(esc).join(", ")})` : ""}. Compare with <code>sha256sum work/${esc(model.system.name)}/*</code>.</p>
<table><tr><th>file</th><th>bytes</th><th>SHA-256</th></tr>${hashes.map(h => `<tr><td>${esc(h.name)}${h.edited ? " ✎" : ""}</td><td>${h.bytes}</td><td><code>${h.sha}</code></td></tr>`).join("")}
<tr><td>model (normalised JSON, appendix)</td><td>${modelJson.length}</td><td><code>${modelSha}</code></td></tr></table>

<h2>9. Activity log</h2>
${info.activity && info.activity.count ? `<p>${info.activity.count} entries in <code>work/activity.jsonl</code>, SHA-256 hash chain ${info.activity.chain_ok ? "<b class=\"ok\">verified</b>" : `<b class="bad">broken at entry ${info.activity.broken_at}</b>`}; head <code>${esc(info.activity.head)}</code>. The model above has SHA-256 <code>${modelSha.slice(0, 16)}…</code>; entries with the same model hash describe this exact model. Last ${info.activity.entries.length}:</p>
<table><tr><th>#</th><th>time</th><th>kind</th><th>what</th><th>model</th></tr>${info.activity.entries.slice().reverse().map(e => `<tr><td>${e.n}</td><td>${esc(e.t || "")}</td><td>${esc(e.kind)}</td><td>${esc(e.text)}${e.detail && e.detail.length ? `<div class="small">${e.detail.slice(0, 6).map(esc).join("<br>")}</div>` : ""}</td><td><code class="${e.model_sha === modelSha ? "ok" : ""}">${e.model_sha ? e.model_sha.slice(0, 10) : ""}</code></td></tr>`).join("")}</table>` : "<p>No activity logged.</p>"}

<h2>Appendix: model</h2><pre>${esc(modelJson)}</pre>
<p class="small">QNX Composer Studio is a development and learning tool. This report collects engineering evidence; it is not a certification artifact by itself.</p>
</body></html>`;
  }
  return {build};
})();
