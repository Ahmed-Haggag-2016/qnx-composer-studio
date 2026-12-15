// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio: instant scheduling simulator.
//
// Simulates a (normalised) model in 10 µs steps, using the QNX rules that
// decide timing: fixed-priority preemptive scheduling on several CPUs, runmasks,
// FIFO vs round-robin (4 ms time slice), one thread per component that handles
// its timer pulses and incoming messages, blocking MsgSend with or without
// priority inheritance, pulses, CPU-load threads, and mutexes shared between
// components (PTHREAD_PRIO_INHERIT, PTHREAD_PRIO_PROTECT ceiling, or none).
//
// It's a model, not QNX: kernel overheads, caches and interrupts are ignored.
// "Run on QNX" measures the real thing so you can compare.
"use strict";

const SIM = (() => {
  const DT = 10;          // µs per step
  const RR_SLICE = 4000;  // µs, QNX default round-robin time slice
  // Kernel costs (model.system.overheads, measured by qcs_bench) or these defaults.

  function simulate(model, horizonMs = 200) {
    const ov = (model.system && model.system.overheads) || {};
    const PULSE_US = ov.pulse_us ?? 5;       // handling a pulse
    const STEP_SEND_US = ov.msg_us ?? 3;     // a send/reply pair
    const SW = ov.switch_us || 0;            // one context switch (two per job)
    const J = ov.jitter_us || 0;             // timer release jitter
    // Each release lands up to J late, the same pseudo-random way every run.
    const late = (ci, k) => { if (!J) return 0; const x = Math.sin(ci * 12.9898 + k * 78.233) * 43758.5453; return Math.floor((x - Math.floor(x)) * J / DT) * DT; };
    const comps = model.components || [];
    const ncpu = Math.max(1, (model.system && model.system.cpus) || 2);
    const all = (1 << ncpu) - 1;
    const byName = {};
    const threads = [];
    let seqCounter = 0;

    // One "main" thread per component, plus its load threads.
    comps.forEach((c, ci) => {
      const mask = c.cpus && c.cpus.length ? c.cpus.reduce((m, x) => m | (1 << x), 0) & all : all;
      const t = {id: threads.length, comp: ci, name: c.name, kind: "main", base: c.priority, policy: c.policy,
                 mask: mask || all, jobs: [], job: null, state: "idle", seq: 0, slice: RR_SLICE, cpu: -1,
                 blockedOn: null, prio: c.priority, held: []};
      byName[c.name] = t;
      threads.push(t);
      // A server with a worker pool: requests and pulses go to its workers.
      if (c.server && c.server.enabled && (c.server.threads || 1) > 1) {
        t.workers = [];
        for (let w = 0; w < c.server.threads; w++) {
          const wt = {id: threads.length, comp: ci, name: c.name + "·w" + w, kind: "worker", base: c.priority, policy: c.policy,
                      mask: mask || all, jobs: [], job: null, state: "idle", seq: 0, slice: RR_SLICE, cpu: -1, blockedOn: null,
                      prio: c.priority, held: []};
          t.workers.push(wt);
          threads.push(wt);
        }
      }
      for (let i = 0; i < (c.load ? c.load.threads : 0); i++) {
        threads.push({id: threads.length, comp: ci, name: c.name + "·load", kind: "load", base: c.load.priority,
                      policy: "RR", mask: mask || all, duty: c.load.duty_pct, state: "ready", seq: seqCounter++,
                      slice: RR_SLICE, cpu: -1, prio: c.load.priority, phase: (i * 1373) % 10000});
      }
    });

    // Mutexes: owner, waiters (in arrival order; the highest priority gets it next).
    const mutexes = {};
    for (const m of model.mutexes || []) mutexes[m.name] = {name: m.name, protocol: m.protocol, ceiling: m.ceiling, owner: null, waiters: []};
    function release(mx, now) {
      const o = mx.owner;
      if (o) o.held = o.held.filter(x => x !== mx);
      mx.owner = null;
      if (!mx.waiters.length) return;
      let bi = 0;
      for (let i = 1; i < mx.waiters.length; i++) if (mx.waiters[i].prio > mx.waiters[bi].prio) bi = i;
      const w = mx.waiters.splice(bi, 1)[0];
      mx.owner = w;
      w.held.push(mx);
      const bs = stats[w.comp];
      bs.blockedMax = Math.max(bs.blockedMax, now + DT - w.blockStart);
      bs.lockWaitMax = Math.max(bs.lockWaitMax, now + DT - w.blockStart);
      w.blockedOn = null;
      ready(w);
    }

    const stats = comps.map(c => ({name: c.name, lockWaitMax: 0, releases: 0, done: 0, misses: 0, respMax: 0, respSum: 0,
                                   lateMax: 0, blockedMax: 0, blocked: 0, run: 0, waitCpu: 0, overruns: 0}));
    const cpuBusy = new Array(ncpu).fill(0);
    // Timeline: per component lane and per CPU, run-length segments.
    const lanes = comps.map(() => []);
    const cpuLanes = Array.from({length: ncpu}, () => []);
    const push = (arr, t, v) => {
      const last = arr[arr.length - 1];
      if (last && last.v === v && last.end === t) last.end = t + DT;
      else arr.push({start: t, end: t + DT, v});
    };

    // Becoming ready after blocking: back of its priority's queue, with a fresh time slice.
    const ready = t => { t.state = "ready"; t.seq = seqCounter++; t.slice = RR_SLICE; };
    const deadline = c => (c.timer.deadline_us || c.timer.period_us);

    // Pick the next job for a main thread: highest priority first (QNX queues
    // pulses and messages by priority), then arrival order.
    function nextJob(t) {
      if (!t.jobs.length) return null;
      let bi = 0;
      for (let i = 1; i < t.jobs.length; i++) {
        const a = t.jobs[i], b = t.jobs[bi];
        if (a.prio > b.prio || (a.prio === b.prio && a.arrive < b.arrive)) bi = i;
      }
      return t.jobs.splice(bi, 1)[0];
    }

    function effPrio(t) {
      if (t.kind === "load") return t.base;
      const c = comps[t.comp];
      let p = t.job ? t.job.runPrio : t.base;
      // Mutexes it holds: inheritance raises it to its highest waiter, a ceiling to the ceiling.
      for (const mx of t.held) {
        if (mx.protocol === "ceiling") p = Math.max(p, mx.ceiling);
        else if (mx.protocol === "inherit") for (const w of mx.waiters) p = Math.max(p, w.prio);
      }
      // Priority inheritance: a busy server also runs at the priority of the
      // highest client waiting on it.
      if (c.server.enabled && c.server.priority_inheritance) {
        for (const j of t.jobs) if (j.type === "req") p = Math.max(p, j.prio);
      }
      return p;
    }

    function startJob(t, now) {
      const wasRunning = t.state === "running";
      t.job = nextJob(t);
      if (!t.job) { t.state = "idle"; return; }
      t.job.started = t.job.started ?? now;
      // A queued pulse or message is returned by MsgReceive() without blocking,
      // so a running thread just carries on.
      if (!wasRunning) ready(t);
    }

    // To a component: its main thread, or for requests and pulses its least busy worker.
    function deliverTo(target, job, now) {
      if (target.workers && job.type !== "tick") {
        let best = target.workers[0];
        for (const w of target.workers) {
          const load = x => (x.job ? 1 : 0) + x.jobs.length;
          if (load(w) < load(best)) best = w;
        }
        target = best;
      }
      deliver(target, job, now);
    }
    function deliver(target, job, now) {
      job.arrive = now;
      target.jobs.push(job);
      if (target.state === "idle") startJob(target, now);
    }

    // Advance a main thread's job by one step of CPU time.
    function advance(t, now) {
      const j = t.job;
      if (j.left > 0) { j.left -= DT; if (j.left > 0) return; }
      // Step finished: move to the next one.
      while (j.steps.length) {
        const s = j.steps.shift();
        if (s.work) { j.left = s.work; return; }
        if (s.lock) {
          const mx = mutexes[s.lock];
          if (!mx) continue;
          j.steps.unshift({unlock: s.lock});
          j.left = s.hold;
          if (!mx.owner) { mx.owner = t; t.held.push(mx); return; }
          mx.waiters.push(t);
          t.state = "blocked";
          t.blockedOn = "mutex " + mx.name;
          t.blockStart = now;
          return;
        }
        if (s.unlock) { if (mutexes[s.unlock]) release(mutexes[s.unlock], now); continue; }
        if (s.pulse) {
          const tgt = byName[s.pulse];
          if (tgt) deliverTo(tgt, {type: "pulse", prio: t.prio, runPrio: t.prio, left: PULSE_US + 2 * SW, steps: []}, now);
          continue;
        }
        if (s.send) {
          const tgt = byName[s.send];
          if (!tgt || !comps[tgt.comp].server.enabled) continue;
          const sc = comps[tgt.comp];
          const pi = sc.server.priority_inheritance;
          deliverTo(tgt, {type: "req", client: t, prio: t.prio, runPrio: pi ? t.prio : sc.priority,
                        left: (sc.server.reply_work_us || 0) + (sc.server.extra_us || 0) + STEP_SEND_US + 2 * SW, steps: []}, now);
          t.state = "blocked";
          t.blockedOn = tgt.name;
          t.blockStart = now;
          return;
        }
      }
      finishJob(t, now);
    }

    function finishJob(t, now) {
      const j = t.job, c = comps[t.comp], st = stats[t.comp];
      if (j.type === "tick") {
        const resp = now + DT - j.release;
        st.done++;
        st.respMax = Math.max(st.respMax, resp);
        st.respSum += resp;
        st.lateMax = Math.max(st.lateMax, j.started - j.release);
        if (resp > deadline(c) && !j.missed) st.misses++;
      } else if (j.type === "req") {
        const cl = j.client;
        const bs = stats[cl.comp];
        const waited = now + DT - cl.blockStart;
        bs.blockedMax = Math.max(bs.blockedMax, waited);
        cl.blockedOn = null;
        cl.state = "ready";
        cl.seq = seqCounter++;
      }
      t.job = null;
      startJob(t, now + DT);
    }

    // A period that is still unfinished after its deadline is a miss, even if it never completes.
    function checkLate(ci, now) {
      const t = byName[comps[ci].name], dl = deadline(comps[ci]);
      for (const j of [t.job, ...t.jobs]) {
        if (j && j.type === "tick" && !j.missed && now - j.release > dl) {
          j.missed = true;
          stats[ci].misses++;
          stats[ci].respMax = Math.max(stats[ci].respMax, now - j.release);
        }
      }
    }

    const horizon = horizonMs * 1000;
    const nextRelease = comps.map(c => (c.timer.period_us ? 0 : Infinity));
    for (let now = 0; now < horizon; now += DT) {
      // 1. Timer releases.
      comps.forEach((c, ci) => {
        while (now >= nextRelease[ci] + late(ci, stats[ci].releases)) {
          const t = byName[c.name];
          const steps = [{work: c.timer.work_us + (c.timer.extra_us || 0) + 2 * SW}];
          for (const l of c.locks || []) steps.push({lock: l.mutex, hold: l.hold_us});
          for (const s of c.sends) {
            const n = stats[ci].releases;
            if (n % Math.max(1, s.every) === 0) steps.push(s.kind === "pulse" ? {pulse: s.to} : {send: s.to});
          }
          if (t.job && t.job.type === "tick") stats[ci].overruns++;
          checkLate(ci, now);
          deliver(t, {type: "tick", release: nextRelease[ci], prio: c.priority, runPrio: c.priority, left: 0, steps}, now);
          stats[ci].releases++;
          nextRelease[ci] += c.timer.period_us;
        }
      });
      // 2. Load threads follow their duty cycle (busy duty% of each 10 ms).
      for (const t of threads) {
        if (t.kind !== "load") continue;
        const busy = ((now + t.phase) % 10000) < t.duty * 100;
        if (busy && t.state === "sleep") ready(t);
        if (!busy && t.state !== "sleep") { t.state = "sleep"; t.cpu = -1; }
      }
      // 3. Effective priorities, then schedule: highest priority first; within a
      //    priority, the thread that has waited longest (queue order).
      const cand = threads.filter(t => t.state === "ready" || t.state === "running");
      for (const t of cand) t.prio = effPrio(t);
      cand.sort((a, b) => b.prio - a.prio || a.seq - b.seq);
      const cpuTaken = new Array(ncpu).fill(null);
      const chosen = new Set();
      for (const t of cand) {
        let cpu = -1;
        if (t.cpu >= 0 && (t.mask >> t.cpu) & 1 && !cpuTaken[t.cpu]) cpu = t.cpu;   // stay put if possible
        else for (let k = 0; k < ncpu; k++) if ((t.mask >> k) & 1 && !cpuTaken[k]) { cpu = k; break; }
        if (cpu < 0) continue;
        cpuTaken[cpu] = t;
        chosen.add(t);
        t.cpu = cpu;
      }
      for (const t of cand) {
        if (chosen.has(t)) {
          t.state = "running";
        } else if (t.state === "running") {
          // Preempted: QNX puts it at the head of its priority's ready queue.
          t.state = "ready";
          t.seq = -1e9 + t.seq;
          t.cpu = -1;
        }
      }
      // 4. Record and run one step.
      comps.forEach((c, ci) => {
        const t = byName[c.name];
        const all = [t, ...(t.workers || [])];
        const v = all.some(x => x.state === "running") ? "run" : all.some(x => x.state === "ready") ? "wait" : t.state === "blocked" ? "blocked" : null;
        if (v) push(lanes[ci], now, v);
        if (v === "run") stats[ci].run += DT;
        if (v === "wait") stats[ci].waitCpu += DT;
      });
      for (let k = 0; k < ncpu; k++) {
        const t = cpuTaken[k];
        if (t) { cpuBusy[k] += DT; push(cpuLanes[k], now, t.kind === "load" ? `${t.comp}L` : `${t.comp}`); }
      }
      for (const t of chosen) {
        if (t.kind === "main" || t.kind === "worker") advance(t, now);
        if (t.policy === "RR") {
          t.slice -= DT;
          if (t.slice <= 0 && t.state === "running") {  // time slice used up: back of the queue
            t.slice = RR_SLICE;
            t.state = "ready";
            t.seq = seqCounter++;
          }
        }
      }
      for (const t of threads) if (t.state === "blocked" && t.kind === "main") stats[t.comp].blocked += DT;
    }

    comps.forEach((c, ci) => { if (c.timer.period_us) checkLate(ci, horizon); });
    for (const t of threads) {
      if (t.state === "blocked" && t.kind === "main")
        stats[t.comp].blockedMax = Math.max(stats[t.comp].blockedMax, horizon - t.blockStart);
    }
    const secs = horizon / 1e6;
    return {
      horizon, ncpu, lanes, cpuLanes,
      cpuLoad: cpuBusy.map(b => b / horizon),
      stats: stats.map((s, i) => ({
        ...s,
        respAvg: s.done ? s.respSum / s.done : 0,
        missRate: s.misses / secs,
        cpuShare: s.run / horizon,
        periodic: !!comps[i].timer.period_us,
        deadline: deadline(comps[i]),
      })),
    };
  }
  return {simulate, DT};
})();
