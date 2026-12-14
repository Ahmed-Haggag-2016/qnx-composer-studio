// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio: response-time analysis (a guaranteed upper bound).
//
// For each periodic component, the time to get C of CPU at priority p on a set of CPUs
// is the smallest r with
//
//     r = C + B + floor( sum_j ceil((r + T_j) / T_j) * C_j  /  m )
//
//   B    blocking: a job already running on the same thread (one thread per component)
//   j    every other periodic task, load thread, pulse or request served at priority >= p
//        on those CPUs; ceil((r + T_j) / T_j) also counts work carried in from before
//   m    the number of CPUs (runmask)
//
// The response bound is that for the component's own work, plus, for every blocking
// MsgSend, the same calculation for the request on the server's CPUs, at the client's
// priority (inheritance on) or the server's own (off), blocked by whatever the server
// is already busy with. A task is only delayed while all its CPUs are busy, so delay is
// at most the interfering work divided by m: a standard sufficient bound for global
// fixed-priority scheduling, classic response-time analysis on one CPU. If the bound
// meets the deadline, the deadline is proven; if not, nothing is proven either way.
// It assumes each period finishes before the next release, so a bound longer than the
// period is reported as "no bound".
//
// Timing granularity: every piece of work is rounded up to the 10 µs step the simulator
// and the generated code's busy loop use, and each hand-off (release, send, reply) costs
// one step. Pulse handling (5 µs) runs at the sender's priority on the receiver's CPUs.
//
// Not covered: kernel overheads, interrupts, custom code (uses the configured work).
"use strict";

const RTA = (() => {
  function analyse(model) {
    const comps = model.components || [];
    const ncpu = Math.max(1, (model.system && model.system.cpus) || 2);
    const all = (1 << ncpu) - 1;
    const by = Object.fromEntries(comps.map(c => [c.name, c]));
    const mask = c => (c.cpus && c.cpus.length ? c.cpus.reduce((m, x) => m | (1 << x), 0) & all : all) || all;
    const bits = m => { let n = 0; for (; m; m &= m - 1) n++; return n; };
    const DT = 10, PULSE_US = 5, SEND_US = 3;
    const q = x => Math.ceil((x || 0) / DT) * DT;         // rounded up to a step
    const serveCost = sv => q((sv.server.reply_work_us || 0) + SEND_US) + DT;
    const isServer = sv => sv && sv.server && sv.server.enabled;

    // Everything that competes for CPUs: periodic components (with their server-side
    // work charged to the client) and load threads (busy duty% of each 10 ms).
    const jobs = [];
    for (const c of comps) {
      if (c.policy === "OTHER") continue;
      const t = c.timer || {};
      if (t.period_us) jobs.push({name: c.name, prio: c.priority, mask: mask(c), T: t.period_us, C: q(t.work_us) + DT, kind: "task"});
      for (let k = 0; k < ((c.load && c.load.threads) || 0); k++)
        jobs.push({name: c.name + "·load", prio: c.load.priority, mask: mask(c), T: 10000, C: q(c.load.duty_pct * 100) + DT, kind: "load"});
    }
    // Requests served for others run at the client's priority (inheritance on) or the
    // server's (off): model them as part of the client's demand, at that priority.
    for (const c of comps) {
      const t = c.timer || {};
      if (!t.period_us) continue;
      for (const s of c.sends || []) {
        const sv = by[s.to];
        if (!sv) continue;
        const T = t.period_us * Math.max(1, s.every);
        if (s.kind === "pulse") {
          jobs.push({name: `${sv.name}←${c.name} pulse`, prio: c.priority, mask: mask(sv), T, C: q(PULSE_US) + DT, kind: "pulse", owner: sv.name});
          continue;
        }
        if (!isServer(sv)) continue;
        const pi = sv.server.priority_inheritance;
        jobs.push({name: `${sv.name}←${c.name}`, prio: pi ? c.priority : sv.priority, mask: mask(sv),
                   T, C: serveCost(sv), kind: "serve", client: c.name, owner: sv.name});
      }
    }

    // Blocking cycles (deadlock): no bound at all.
    const inCycle = new Set();
    const graph = Object.fromEntries(comps.map(c => [c.name, (c.sends || []).filter(s => s.kind !== "pulse" && by[s.to]).map(s => s.to)]));
    for (const start of Object.keys(graph)) {
      const stack = [[start, [start]]], seen = new Set();
      while (stack.length) {
        const [v, path] = stack.pop();
        for (const w of graph[v]) {
          if (w === start) path.forEach(p => inCycle.add(p));
          else if (!seen.has(w)) { seen.add(w); stack.push([w, path.concat(w)]); }
        }
      }
    }

    const out = {};
    for (const c of comps) {
      const t = c.timer || {};
      if (!t.period_us || c.policy === "OTHER") { out[c.name] = null; continue; }
      const D = t.deadline_us || t.period_us, mi = mask(c), m = bits(mi);
      if (inCycle.has(c.name)) { out[c.name] = {bound: Infinity, reason: "deadlock: blocking sends form a cycle", D}; continue; }

      // Smallest r with r = C0 + B0 + floor(sum of interference / CPUs): the time to get
      // C0 of CPU at priority `prio` on CPUs `msk`, Infinity if it doesn't converge.
      const limit = 50 * D;
      const solve = (C0, B0, prio, msk, skip) => {
        const hp = jobs.filter(j => !skip(j) && j.prio >= prio && (j.mask & msk));
        let r = C0 + B0;
        for (let it = 0; it < 2000 && r <= limit; it++) {
          let I = 0;
          for (const j of hp) I += Math.ceil((r + j.T) / j.T) * j.C;  // with carry-in
          const next = C0 + B0 + Math.floor(I / bits(msk));
          if (next === r) return {r, hp: hp.length};
          r = next;
        }
        // Name the biggest competitor, so the reason says who is in the way.
        const top = hp.slice().sort((a, b) => b.C / b.T - a.C / a.T)[0];
        return {r: Infinity, hp: hp.length, top: top && `${top.name} (priority ${top.prio}, ${Math.round(100 * top.C / top.T)}% CPU)`};
      };
      // Our own jobs never compete with us: our tick and the requests served for us.
      const mine = j => j.name === c.name || j.client === c.name;

      // Own work. Our thread may be busy with a pulse or a request for someone else
      // when the tick is released; that job runs to completion first.
      let B = 0;
      for (const j of jobs) if (j.owner === c.name && j.client !== c.name) B = Math.max(B, j.C);
      const own = solve(q(t.work_us) + DT, B, c.priority, mi, mine);
      let R = own.r, C = q(t.work_us) + DT, hpN = own.hp;
      let reason = isFinite(R) ? "" : `its CPUs are overloaded by work at its priority or above, e.g. ${own.top}`;

      // Each request we wait for runs on the server's CPUs, at our priority (inheritance)
      // or the server's own (no inheritance), after whatever the server is busy with.
      for (const s of c.sends || []) {
        const sv = by[s.to];
        if (reason || !sv || s.kind === "pulse" || !isServer(sv)) continue;
        const pi = sv.server.priority_inheritance, p = pi ? c.priority : sv.priority;
        let busy = sv.timer && sv.timer.period_us ? q(sv.timer.work_us) + DT : 0;
        for (const j of jobs) if (j.owner === sv.name && j.client !== c.name && j.prio < p) busy = Math.max(busy, j.C);
        const req = solve(serveCost(sv) + DT, busy, p, mask(sv), mine);
        C += serveCost(sv) + DT; B += busy; hpN += req.hp;
        if (!isFinite(req.r)) {
          reason = !pi && sv.priority < c.priority
            ? `priority inversion: ${sv.name} serves the request at its own priority ${sv.priority} (no inheritance), and ${req.top} can hold it off`
            : `${sv.name} can't finish the request: its CPUs are overloaded at priority ${p}, e.g. by ${req.top}`;
        } else R += req.r;
      }
      if (!reason && R > limit) reason = "the CPUs it may use are overloaded by work at its priority or above";
      // The analysis assumes each period finishes before the next release. If not,
      // releases pile up and this method can't give a bound.
      if (!reason && R > t.period_us) reason = `can't prove it finishes within its period: the bound (${(R / 1000).toFixed(2)} ms) is longer than ${(t.period_us / 1000).toFixed(2)} ms, so releases can pile up`;
      out[c.name] = reason ? {bound: Infinity, reason, D, C, B} : {bound: R, D, C, B, m, hp: hpN};
    }
    return out;
  }
  return {analyse};
})();
