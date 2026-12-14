// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio: live view of the running system, layer by layer.
// Data comes from qcs_monitor on the QNX target (kernel thread status, procnto's
// idle threads, /proc, and each component's statistics), refreshed every 0.5 s.
"use strict";

const RT = (() => {
  const HIST = 120;  // samples kept for the CPU charts (60 s at 0.5 s)
  const cpuHist = [];
  let prev = null;   // previous snapshot, for rates
  let rates = {};    // name -> {periods, misses, msgsIn, peers: {to|kind: rate}}

  const STATE_COLOR = {RUNNING: "#3fb950", READY: "#d29922", SEND: "#f85149", REPLY: "#f85149",
                       RECEIVE: "#8b949e", NANOSLEEP: "#6e7681", SIGWAITINFO: "#6e7681", CONDVAR: "#6e7681"};
  const STATE_HELP = {RUNNING: "on a CPU now", READY: "ready, waiting for a CPU", SEND: "sent a message, not yet received by the server",
                      REPLY: "message received by the server, waiting for its reply", RECEIVE: "waiting for a pulse or message",
                      NANOSLEEP: "sleeping", SIGWAITINFO: "waiting for a signal", CONDVAR: "waiting on a condition variable"};
  const POLICY = {1: "FIFO", 2: "RR", 3: "OTHER", 4: "SPORADIC"};

  function update(live, now) {
    if (!live || !live.system) return;
    cpuHist.push(live.system.cpu_busy.slice());
    if (cpuHist.length > HIST) cpuHist.shift();
    if (prev) {
      const dt = (now - prev.t) / 1000;
      const pb = Object.fromEntries(prev.d.components.map(c => [c.name, c]));
      rates = {};
      for (const c of live.components) {
        const p = pb[c.name];
        if (!p || dt <= 0) continue;
        const r = {periods: (c.ticks - p.ticks) / dt, misses: Math.max(0, c.misses - p.misses) / dt,
                   msgsIn: (c.msgs_in + c.pulses_in - p.msgs_in - p.pulses_in) / dt, peers: {}};
        const pp = Object.fromEntries((p.peers || []).map(x => [x.to + "|" + x.kind, x]));
        for (const x of c.peers || []) {
          const q = pp[x.to + "|" + x.kind];
          r.peers[x.to + "|" + x.kind] = q ? Math.max(0, x.count - q.count) / dt : 0;
        }
        rates[c.name] = r;
      }
    }
    prev = {t: now, d: live};
  }

  const fmtBytes = b => b >= 1 << 30 ? (b / (1 << 30)).toFixed(2) + " GB" : (b / (1 << 20)).toFixed(0) + " MB";
  const fmtRate = r => r >= 100 ? r.toFixed(0) : r >= 10 ? r.toFixed(0) : r.toFixed(1);

  function render(live, comps, labelOf, colorOf, fmtUs, esc) {
    const el = document.getElementById("p-runtime");
    if (!live || live.error || !live.system) {
      el.innerHTML = `<div class="rt-empty">${esc((live && live.error) || "No live data.")}<br><br>Press <b>▶ Run on QNX</b> to build this system and run it on the QNX VM. This view then shows it live, from the hardware up to your components.</div>`;
      return;
    }
    const sys = live.system;
    const byName = Object.fromEntries(live.components.map(c => [c.name, c]));
    const byPid = Object.fromEntries(live.components.map(c => [c.pid, c]));
    const order = comps.map(c => c.name).filter(n => byName[n]);
    const colorIdx = Object.fromEntries(comps.map((c, i) => [c.name, i]));
    const lab = n => { const c = comps.find(x => x.name === n); return c ? labelOf(c) : n; };

    // Layer 5: application
    let app = order.map(n => {
      const r = byName[n], rt = rates[n] || {}, per = r.period_us;
      const dl = r.deadline_us || per;
      const frac = per ? Math.min(1, r.resp_max_us / dl) : 0;
      const bad = rt.misses > 0 || !r.alive;
      return `<div class="rt-app${bad ? " bad" : ""}"><div class="rt-h"><span class="sw" style="background:${colorOf(colorIdx[n])}"></span>${esc(lab(n))}
        <span class="rt-dim">${r.alive ? "" : "EXITED"}</span></div>
        ${per ? `<div class="rt-kv"><span>periods/s</span><b>${fmtRate(rt.periods || 0)}</b><span class="rt-dim">of ${fmtRate(1e6 / per)}</span></div>
        <div class="rt-kv"><span>worst response</span><b class="${r.resp_max_us > dl ? "bad" : ""}">${fmtUs(r.resp_max_us)}</b><span class="rt-dim">deadline ${fmtUs(dl)}</span></div>
        <div class="rt-bar"><i style="width:${frac * 100}%;background:${frac >= 1 ? "#f85149" : frac > 0.7 ? "#d29922" : "#3fb950"}"></i></div>
        <div class="rt-kv"><span>misses/s</span><b class="${rt.misses ? "bad" : ""}">${fmtRate(rt.misses || 0)}</b><span class="rt-dim">total ${r.misses}</span></div>` :
        `<div class="rt-kv"><span>no timer</span><b></b></div>`}
        ${r.msgs_in + r.pulses_in ? `<div class="rt-kv"><span>requests in/s</span><b>${fmtRate(rt.msgsIn || 0)}</b></div>` : ""}
        ${r.value_label || r.value ? `<div class="rt-kv"><span>${esc(r.value_label || "value")}</span><b>${r.value}</b></div>` : ""}
      </div>`;
    }).join("");

    // Layer 3: threads
    const thr = order.flatMap(n => (byName[n].threads || []).map(t => ({n, t})));
    const thrRows = thr.map(({n, t}) => {
      // The main thread's configured priority comes from the model; a different
      // running priority means it inherited a client's (or a pulse's) priority.
      const cfg = comps.find(x => x.name === n);
      const own = t.tid === 1 && cfg ? cfg.priority : t.real_prio;
      const inh = t.prio !== own;
      t.real_prio = own;
      const on = t.blocked_pid && byPid[t.blocked_pid] ? byPid[t.blocked_pid].name : "";
      const blk = (t.state === "SEND" || t.state === "REPLY") ? `on ${esc(on ? lab(on) : "pid " + t.blocked_pid)} for ${t.blocked_ms >= 1000 ? (t.blocked_ms / 1000).toFixed(1) + " s" : t.blocked_ms.toFixed(1) + " ms"}` : "";
      return `<tr><td><span class="sw" style="background:${colorOf(colorIdx[n])}"></span>${esc(lab(n))}</td><td>${t.tid}</td>
        <td title="${inh ? "running at an inherited priority; its own is " + t.real_prio : ""}">${t.prio}${inh ? ` <span class="rt-inh">⇡ from ${t.real_prio}</span>` : ""}</td>
        <td>${POLICY[t.policy] || t.policy}</td>
        <td><span class="st" style="background:${STATE_COLOR[t.state] || "#6e7681"}" title="${esc(STATE_HELP[t.state] || "")}">${t.state}</span> <span class="rt-dim">${blk}</span></td>
        <td>CPU${t.cpu}</td><td><div class="rt-bar small"><i style="width:${Math.min(100, t.cpu_pct)}%"></i></div>${t.cpu_pct.toFixed(0)}%</td></tr>`;
    }).join("");

    const used = sys.ram_total - sys.ram_free;
    el.innerHTML = `
      <div class="rt-top"><b>${esc(live.system_name || "")}</b><span class="rt-dim">live from the QNX kernel · every 0.5 s · ${live.components.length} components</span></div>
      <div class="rt-layer"><div class="rt-lt">5 · Application</div><div class="rt-lc rt-apps">${app}</div></div>
      <div class="rt-layer"><div class="rt-lt">4 · Message passing</div><div class="rt-lc"><canvas id="rt-ipc"></canvas>
        <div class="legend"><span><i style="background:#58a6ff"></i>MsgSend</span><span><i style="background:#a371f7"></i>pulse</span><span><i style="background:#f85149"></i>sender blocked on it now</span><span>labels: messages/s · worst round trip</span></div></div></div>
      <div class="rt-layer"><div class="rt-lt">3 · Threads</div><div class="rt-lc"><table class="t rt-thr"><tr><th>component</th><th>tid</th><th>priority</th><th>policy</th><th>state</th><th>CPU</th><th>CPU use</th></tr>${thrRows}</table></div></div>
      <div class="rt-layer"><div class="rt-lt">2 · QNX OS</div><div class="rt-lc rt-os">
        <div class="rt-stat"><span>processes</span><b>${sys.procs}</b></div><div class="rt-stat"><span>threads</span><b>${sys.threads}</b></div>
        <div class="rt-stat"><span>uptime</span><b>${(sys.uptime_s / 60).toFixed(0)} min</b></div>
        <div class="rt-stat"><span>clock</span><b>${(sys.cycles_per_sec / 1e9).toFixed(2)} GHz</b></div>
        <div class="rt-stat"><span>kernel</span><b>procnto · QNX 8.0</b></div></div></div>
      <div class="rt-layer"><div class="rt-lt">1 · Hardware</div><div class="rt-lc">
        <div class="rt-cpus">${sys.cpu_busy.map((b, k) => `<div class="rt-cpu"><div class="rt-kv"><span>CPU${k}</span><b>${(b * 100).toFixed(0)}%</b></div><canvas id="rt-cpu${k}" class="rt-spark"></canvas></div>`).join("")}</div>
        <div class="rt-kv" style="margin-top:6px"><span>RAM</span><b>${fmtBytes(used)} used</b><span class="rt-dim">of ${fmtBytes(sys.ram_total)}</span></div>
        <div class="rt-bar"><i style="width:${(used / sys.ram_total) * 100}%"></i></div></div></div>`;

    sys.cpu_busy.forEach((_, k) => spark(document.getElementById("rt-cpu" + k), cpuHist.map(h => h[k])));
    drawIpc(document.getElementById("rt-ipc"), order, byName, byPid, lab, colorIdx, colorOf, fmtUs);
  }

  function spark(cv, vals) {
    const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = 36;
    cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + "px";
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#0f141a"; g.fillRect(0, 0, W, H);
    g.strokeStyle = "#21262d"; g.beginPath(); g.moveTo(0, H / 2); g.lineTo(W, H / 2); g.stroke();
    g.beginPath();
    vals.forEach((v, i) => { const x = W - (vals.length - 1 - i) * (W / HIST), y = H - 2 - v * (H - 4); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.lineTo(W, H); g.lineTo(W - (vals.length - 1) * (W / HIST), H); g.closePath();
    g.fillStyle = "#3fb95033"; g.fill();
    g.strokeStyle = "#3fb950"; g.lineWidth = 1.5; g.stroke();
  }

  function drawIpc(cv, order, byName, byPid, lab, colorIdx, colorOf, fmtUs) {
    const dpr = devicePixelRatio || 1, W = cv.clientWidth;
    // Rows by priority: highest at the top.
    const sorted = [...order].sort((a, b) => byName[b].prio - byName[a].prio);
    const perRow = Math.max(2, Math.min(4, Math.floor(W / 150)));
    const rows = Math.ceil(sorted.length / perRow);
    const H = Math.max(130, rows * 96 + 40);
    cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + "px";
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#0f141a"; g.fillRect(0, 0, W, H);
    const pos = {}, NW = 118, NH = 40;
    sorted.forEach((n, i) => {
      const r = Math.floor(i / perRow), k = i % perRow, inRow = Math.min(perRow, sorted.length - r * perRow);
      // stagger alternate rows so edges between rows don't line up with nodes
      const x = (W / inRow) * (k + 0.5) + (r % 2 ? W / inRow / 4 : 0);
      pos[n] = {x: Math.max(NW / 2 + 4, Math.min(W - NW / 2 - 4, x)), y: 46 + r * 96};
    });
    // Edges
    const t = performance.now() / 1000;
    for (const n of sorted) {
      const c = byName[n];
      const main = (c.threads || [])[0];
      for (const p of c.peers || []) {
        const a = pos[n], b = pos[p.to];
        if (!b) continue;
        const rate = ((rates[n] || {}).peers || {})[p.to + "|" + p.kind] || 0;
        const blocked = main && (main.state === "SEND" || main.state === "REPLY") && byPid[main.blocked_pid] && byPid[main.blocked_pid].name === p.to;
        const col = blocked ? "#f85149" : p.kind === "pulse" ? "#a371f7" : "#58a6ff";
        // A curve that bends to one side, so A->B and B->A separate and long
        // edges pass beside the nodes in between.
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len, ny = dx / len, bend = Math.min(60, 14 + len * 0.18);
        const cx = (a.x + b.x) / 2 + nx * bend, cy = (a.y + b.y) / 2 + ny * bend;
        const exit = (px, py, qx, qy) => {  // where the line from p towards q leaves p's box
          const vx = qx - px, vy = qy - py, k = 1 / Math.max(Math.abs(vx) / (NW / 2 + 3), Math.abs(vy) / (NH / 2 + 3), 1e-6);
          return [px + vx * k, py + vy * k];
        };
        const [x1, y1] = exit(a.x, a.y, cx, cy), [x2, y2] = exit(b.x, b.y, cx, cy);
        g.strokeStyle = col; g.lineWidth = Math.min(5, 1 + Math.log10(1 + rate)); g.setLineDash(p.kind === "pulse" ? [5, 4] : blocked ? [8, 5] : []);
        if (blocked) g.lineDashOffset = -t * 30;
        g.beginPath(); g.moveTo(x1, y1); g.quadraticCurveTo(cx, cy, x2, y2); g.stroke(); g.setLineDash([]);
        const ang = Math.atan2(y2 - cy, x2 - cx);
        g.fillStyle = col; g.beginPath(); g.moveTo(x2, y2); g.lineTo(x2 - 9 * Math.cos(ang - 0.4), y2 - 9 * Math.sin(ang - 0.4));
        g.lineTo(x2 - 9 * Math.cos(ang + 0.4), y2 - 9 * Math.sin(ang + 0.4)); g.fill();
        const label = `${fmtRate(rate)}/s${p.kind === "send" && p.lat_max_us ? " · " + fmtUs(p.lat_max_us) : ""}${blocked ? " · BLOCKED" : ""}`;
        g.font = "10px system-ui"; g.fillStyle = blocked ? "#f85149" : "#c9d1d9";
        const mx = 0.25 * x1 + 0.5 * cx + 0.25 * x2, my = 0.25 * y1 + 0.5 * cy + 0.25 * y2 + 4;
        const tw = g.measureText(label).width;
        g.fillStyle = "#0f141acc"; g.fillRect(mx - tw / 2 - 2, my - 9, tw + 4, 12);
        g.fillStyle = blocked ? "#f85149" : "#c9d1d9"; g.fillText(label, mx - tw / 2, my);
      }
    }
    // Nodes
    for (const n of sorted) {
      const c = byName[n], p = pos[n], main = (c.threads || [])[0];
      const st = c.alive ? (main ? main.state : "?") : "EXITED";
      g.fillStyle = "#161b22"; g.strokeStyle = colorOf(colorIdx[n]); g.lineWidth = 2;
      g.beginPath(); g.roundRect(p.x - NW / 2, p.y - NH / 2, NW, NH, 7); g.fill(); g.stroke();
      g.fillStyle = "#e6edf3"; g.font = "bold 11px system-ui";
      const name = lab(n).slice(0, 17);
      g.fillText(name, p.x - NW / 2 + 8, p.y - 4);
      g.font = "10px system-ui"; g.fillStyle = STATE_COLOR[st] || "#f85149";
      g.beginPath(); g.arc(p.x - NW / 2 + 11, p.y + 10, 4, 0, 7); g.fill();
      g.fillStyle = "#8b949e";
      const cpu = (c.threads || []).reduce((a, x) => a + x.cpu_pct, 0);
      g.fillText(`${st} · p${main ? main.prio : c.prio} · ${cpu.toFixed(0)}%`, p.x - NW / 2 + 19, p.y + 13);
    }
  }

  return {update, render};
})();
