// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio: "Fix it for me". Searches for settings under which the
// response-time analysis (rta.js) proves every deadline, changing as little as possible:
//
//   1. protocols   priority inheritance on a server channel, PTHREAD_PRIO_INHERIT on a
//                  mutex, where the current setting lets a lower priority hold up a higher one
//   2. priorities  Audsley's optimal priority assignment: from the lowest level up, give
//                  the level to a component that meets its deadline there whatever the order
//                  of the ones above it. It only reuses the priority levels the periodic
//                  components already have, so no new (privileged) priorities appear.
//   3. CPUs        for a component that still fails, try "any CPU" and each single CPU
//                  (its load threads move with it), then assign priorities again.
//
// Every candidate is judged by RTA.analyse on the whole model: first by how many deadlines
// are proven, then by the total slack. The result is a list of changes; nothing is applied
// until the user says so.
"use strict";

const FIX = (() => {
  const clone = x => JSON.parse(JSON.stringify(x));
  const periodic = m => m.components.filter(c => c.timer && c.timer.period_us && c.policy !== "OTHER");

  function score(m) {
    const r = RTA.analyse(m);
    let ok = 0, n = 0, slack = 0;
    for (const c of periodic(m)) {
      n++;
      const b = r[c.name];
      if (b && isFinite(b.bound) && b.bound <= b.D) { ok++; slack += (b.D - b.bound) / b.D; }
    }
    return {ok, n, slack, r};
  }
  const better = (a, b) => a.ok > b.ok || (a.ok === b.ok && a.slack > b.slack + 1e-9);
  const meets = (m, name) => { const b = RTA.analyse(m)[name]; return b && isFinite(b.bound) && b.bound <= b.D; };

  // Distinct levels, from the priorities the periodic components have now.
  function levels(m) {
    const ps = periodic(m).map(c => c.priority).sort((a, b) => a - b);
    for (let i = 1; i < ps.length; i++) if (ps[i] <= ps[i - 1]) ps[i] = ps[i - 1] + 1;
    return ps.map(p => Math.min(254, p));
  }

  // Audsley's algorithm. Returns a model with the new priorities (or the best partial one).
  function opa(m0) {
    const m = clone(m0);
    const T = periodic(m), L = levels(m);
    const un = new Set(T.map(c => c.name));
    const byName = Object.fromEntries(T.map(c => [c.name, c]));
    for (let i = 0; i < L.length; i++) {
      // Try the components with the longest deadlines first (deadline-monotonic tie-break).
      const cand = [...un].sort((a, b) => (byName[b].timer.deadline_us || byName[b].timer.period_us) - (byName[a].timer.deadline_us || byName[a].timer.period_us));
      let chosen = null;
      for (const n of cand) {
        byName[n].priority = L[i];
        let k = i + 1;
        for (const o of cand) if (o !== n) byName[o].priority = L[k++];
        if (meets(m, n)) { chosen = n; break; }
      }
      if (!chosen) {
        // Nobody fits this level: fall back to deadline-monotonic order for the rest.
        cand.forEach((n, j) => { byName[n].priority = L[i + j]; });
        return m;
      }
      byName[chosen].priority = L[i];
      un.delete(chosen);
    }
    return m;
  }

  function solve(model0) {
    const before = score(model0);
    let m = clone(model0), best = before;
    const keepIf = cand => { const s = score(cand); if (!better(s, best)) return false; m = cand; best = s; return true; };

    // 1. Protocols, only where they help.
    for (const c of m.components) {
      if (!(c.server && c.server.enabled && !c.server.priority_inheritance)) continue;
      const cand = clone(m);
      cand.components.find(x => x.name === c.name).server.priority_inheritance = true;
      keepIf(cand);
    }
    for (const mx of m.mutexes || []) {
      if (mx.protocol !== "none") continue;
      const cand = clone(m);
      cand.mutexes.find(x => x.name === mx.name).protocol = "inherit";
      keepIf(cand);
    }
    // 2. Priorities.
    if (best.ok < best.n) keepIf(opa(m));
    // 3. CPUs, for whoever still fails (two passes: a move can make room for another).
    const ncpu = Math.max(1, (m.system && m.system.cpus) || 2);
    for (let pass = 0; pass < 2 && best.ok < best.n; pass++) {
      const failing = periodic(m).filter(c => { const b = best.r[c.name]; return !(b && isFinite(b.bound) && b.bound <= b.D); });
      const movable = m.components.filter(c => failing.some(f => f.name === c.name) || (c.load && c.load.threads));
      for (const c of movable) {
        const options = [[], ...Array.from({length: ncpu}, (_, k) => [k])];
        for (const cpus of options) {
          const cur = m.components.find(x => x.name === c.name).cpus || [];
          if (JSON.stringify(cur) === JSON.stringify(cpus)) continue;
          const cand = clone(m);
          cand.components.find(x => x.name === c.name).cpus = cpus;
          if (!keepIf(cand)) keepIf(opa(cand));
        }
      }
      if (best.ok < best.n) keepIf(opa(m));
    }
    return {model: m, before, after: best, changes: diff(model0, m)};
  }

  function diff(a, b) {
    const out = [];
    const by = Object.fromEntries(a.components.map(c => [c.name, c]));
    for (const c of b.components) {
      const o = by[c.name];
      if (!o) continue;
      if (o.priority !== c.priority) out.push({component: c.name, field: "priority", from: o.priority, to: c.priority});
      const oc = JSON.stringify(o.cpus || []), nc = JSON.stringify(c.cpus || []);
      if (oc !== nc) out.push({component: c.name, field: "cpus", from: o.cpus || [], to: c.cpus || []});
      if (o.server && c.server && o.server.priority_inheritance !== c.server.priority_inheritance)
        out.push({component: c.name, field: "server.priority_inheritance", from: o.server.priority_inheritance, to: c.server.priority_inheritance});
    }
    const mb = Object.fromEntries((a.mutexes || []).map(x => [x.name, x]));
    for (const x of b.mutexes || []) if (mb[x.name] && mb[x.name].protocol !== x.protocol)
      out.push({mutex: x.name, field: "protocol", from: mb[x.name].protocol, to: x.protocol});
    return out;
  }

  // Apply a change list to the (un-normalised) model the editor holds.
  function apply(model, changes) {
    for (const ch of changes) {
      if (ch.mutex) { const x = (model.mutexes || []).find(y => y.name === ch.mutex); if (x) x.protocol = ch.to; continue; }
      const c = model.components.find(y => y.name === ch.component);
      if (!c) continue;
      if (ch.field === "priority") c.priority = ch.to;
      else if (ch.field === "cpus") c.cpus = ch.to.slice();
      else if (ch.field === "server.priority_inheritance") (c.server = c.server || {}).priority_inheritance = ch.to;
    }
  }

  return {solve, apply, score};
})();
