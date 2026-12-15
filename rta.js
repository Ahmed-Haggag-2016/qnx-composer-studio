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
// Mutexes: a lock may find the mutex held by a lower-priority user, who finishes its
// critical section at our priority (inherit), the ceiling (ceiling) or its own (none)
// on its CPUs; higher-priority users may take it first each time they are released.
// Holding a ceiling mutex counts as work at the ceiling priority for everyone else.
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
    // Kernel costs: measured on the target with "⏱ Measure kernel costs" (qcs_bench), or
    // the built-in defaults. J: release jitter of every timer; SW: one context switch.
    const ov = (model.system && model.system.overheads) || {};
    const DT = 10, PULSE_US = ov.pulse_us ?? 5, SEND_US = ov.msg_us ?? 3, J = ov.jitter_us || 0, SW = ov.switch_us || 0;
    const q = x => Math.ceil((x || 0) / DT) * DT;         // rounded up to a step
    const serveCost = sv => q((sv.server.reply_work_us || 0) + (sv.server.extra_us || 0) + SEND_US + 2 * SW) + DT;
    const isServer = sv => sv && sv.server && sv.server.enabled;
    const workers = sv => (isServer(sv) && sv.server.threads > 1 ? sv.server.threads : 0);  // worker pool size
    const mxBy = Object.fromEntries((model.mutexes || []).map(m => [m.name, m]));
    const holds = c => (c.locks || []).filter(l => mxBy[l.mutex]).reduce((a, l) => a + q(l.hold_us) + DT, 0);
    const ownC = c => q(((c.timer || {}).work_us || 0) + ((c.timer || {}).extra_us || 0) + 2 * SW) + DT + holds(c);

    // Everything that competes for CPUs: periodic components (with their server-side
    // work charged to the client) and load threads (busy duty% of each 10 ms).
    const jobs = [];
    for (const c of comps) {
      if (c.policy === "OTHER") continue;
      const t = c.timer || {};
      if (t.period_us) {
        jobs.push({name: c.name, prio: c.priority, mask: mask(c), T: t.period_us, C: ownC(c), kind: "task", J});
        // Holding a ceiling mutex runs at the ceiling: higher-priority work for whoever is below it.
        for (const l of c.locks || []) {
          const mx = mxBy[l.mutex];
          if (mx && mx.protocol === "ceiling" && mx.ceiling > c.priority)
            jobs.push({name: `${c.name} holding ${mx.name}`, prio: mx.ceiling, mask: mask(c), T: t.period_us, C: q(l.hold_us) + DT + 2 * SW, kind: "ceiling", lockOf: c.name, J});
        }
      }
      for (let k = 0; k < ((c.load && c.load.threads) || 0); k++)
        jobs.push({name: c.name + "·load", prio: c.load.priority, mask: mask(c), T: 10000, C: q(c.load.duty_pct * 100) + DT + 2 * SW, kind: "load", J: 0});
    }
    // Platform load the model doesn't own (e.g. qcs_monitor), measured on the target:
    // a burst of `work_us` at `priority` every `period_us` on its CPUs.
    for (const b of (model.system && model.system.background) || [])
      jobs.push({name: b.name, prio: b.priority, mask: (b.cpus && b.cpus.length ? b.cpus.reduce((m, x) => m | (1 << x), 0) & all : all) || all,
                 T: b.period_us, C: q(b.work_us) + DT, kind: "platform", J: 0});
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
          jobs.push({name: `${sv.name}←${c.name} pulse`, prio: c.priority, mask: mask(sv), T, C: q(PULSE_US + 2 * SW) + DT, kind: "pulse", owner: sv.name, J});
          continue;
        }
        if (!isServer(sv)) continue;
        const pi = sv.server.priority_inheritance;
        jobs.push({name: `${sv.name}←${c.name}`, prio: pi ? c.priority : sv.priority, mask: mask(sv),
                   T, C: serveCost(sv), kind: "serve", client: c.name, owner: sv.name, J});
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
          for (const j of hp) I += Math.ceil((r + j.T - j.C + j.J) / j.T) * j.C;  // with carry-in (up to T - C) and release jitter
          const next = C0 + B0 + Math.floor(I / bits(msk));
          if (next === r) return {r, hp: hp.length};
          r = next;
        }
        // Name the biggest competitor, so the reason says who is in the way.
        const top = hp.slice().sort((a, b) => b.C / b.T - a.C / a.T)[0];
        return {r: Infinity, hp: hp.length, top: top && `${top.name} (priority ${top.prio}, ${Math.round(100 * top.C / top.T)}% CPU)`};
      };
      // Our own jobs never compete with us: our tick and the requests served for us.
      // A client is blocked while its request is served: its other work can't interfere.
      const sameClient = (x, j) => j.client && (x.name === j.client || x.client === j.client || x.lockOf === j.client);
      const mine = j => j.name === c.name || j.client === c.name || j.lockOf === c.name;

      // Own work. Our thread may be busy with a pulse or a request for someone else
      // when the tick is released; that job runs to completion first.
      let B = 0;
      // That job runs at its own (lower) priority, so others can preempt it meanwhile.
      // (Not with a worker pool: requests and pulses then run in the workers, not this thread.)
      if (!workers(c)) for (const j of jobs) if (j.owner === c.name && j.client !== c.name && j.prio < c.priority)
        B = Math.max(B, solve(j.C, 0, j.prio, mi, x => mine(x) || x === j || sameClient(x, j)).r);
      const own = solve(ownC(c), B, c.priority, mi, mine);
      // A period that isn't a whole number of 10 µs steps is released up to one step early.
      // Its own release can be up to J late (measured timer jitter).
      let R = own.r + (t.period_us % DT ? DT : 0) + J, C = ownC(c), hpN = own.hp;
      let reason = isFinite(R) ? "" : `its CPUs are overloaded by work at its priority or above, e.g. ${own.top}`;

      // Each mutex we lock: we may find it held by a lower (or equal) priority user, who
      // finishes its critical section at our priority (inherit), at the ceiling (ceiling),
      // or at its own priority (none), on its own CPUs. Higher-priority users can also take
      // it first, as often as they are released while we wait.
      for (const l of c.locks || []) {
        const mx = mxBy[l.mutex];
        if (reason || !mx) continue;
        let low = 0, lowWho = null;
        const high = [];
        for (const u of comps) {
          if (u === c || !(u.timer || {}).period_us) continue;
          for (const ul of u.locks || []) {
            if (ul.mutex !== mx.name) continue;
            const h = q(ul.hold_us) + DT;
            if (u.priority > c.priority) { high.push({T: u.timer.period_us, C: h}); continue; }
            const p = mx.protocol === "inherit" ? c.priority : mx.protocol === "ceiling" ? Math.max(u.priority, mx.ceiling) : u.priority;
            const r = solve(h, 0, p, mask(u), j => mine(j) || j.name === u.name || j.lockOf === u.name);
            if (!isFinite(r.r)) {
              reason = mx.protocol === "none"
                ? `mutex priority inversion: ${u.name} holds '${mx.name}' at its own priority ${u.priority} (no protocol), and ${r.top} can run instead`
                : `'${mx.name}' may never be released: ${u.name}'s CPUs are overloaded at priority ${p}, e.g. by ${r.top}`;
              break;
            }
            if (r.r > low) { low = r.r; lowWho = u.name; }
          }
          if (reason) break;
        }
        if (reason) break;
        let w = low;
        for (let it = 0; it < 1000 && w <= limit; it++) {
          let next = low;
          for (const h of high) next += Math.ceil((w + h.T - h.C + J) / h.T) * h.C;
          if (next === w) break;
          w = next;
        }
        if (w > limit) { reason = `'${mx.name}' is held too often by higher-priority users`; break; }
        B += w; R += w;
      }

      // Each request we wait for runs on the server's CPUs, at our priority (inheritance)
      // or the server's own (no inheritance), after whatever the server is busy with.
      for (const s of c.sends || []) {
        const sv = by[s.to];
        if (reason || !sv || s.kind === "pulse" || !isServer(sv)) continue;
        const pi = sv.server.priority_inheritance, p = pi ? c.priority : sv.priority;
        // ...each finishing at its own priority, preemptible by others meanwhile.
        const skipSv = x => mine(x) || x.name === sv.name || x.lockOf === sv.name;
        // A worker pool: the server's own tick runs in another thread, and a request waits
        // only if the other clients' work can occupy every worker.
        const nw = workers(sv), others = jobs.filter(j => j.owner === sv.name && j.client !== c.name);
        let busy = !nw && sv.timer && sv.timer.period_us ? solve(ownC(sv), 0, sv.priority, mask(sv), skipSv).r : 0;
        if (!nw || others.length >= nw) for (const j of others) if (j.prio < p)
          busy = Math.max(busy, solve(j.C, 0, j.prio, mask(sv), x => skipSv(x) || x === j || sameClient(x, j)).r);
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
