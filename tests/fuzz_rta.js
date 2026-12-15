// Run in the Studio page (scripts/browser_check.py eval "$(cat tests/fuzz_rta.js)"):
// random variants of the examples, with random kernel costs, checking that the
// analysis' bound is never below the simulated worst response.
(async () => {
  const names = ["01_hello_periodic", "02_client_server", "03_priority_inversion", "04_cpu_partitioning",
                 "05_rate_monotonic", "06_vehicle_ecu", "07_deadlock", "08_mutex_inversion"];
  const base = [];
  for (const n of names) {
    const t = await (await fetch("/api/template?name=" + n)).json();
    base.push((await (await fetch("/api/check", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({model: t.model})})).json()).model);
  }
  let seed = 11; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let n = 0, fin = 0; const bad = [];
  for (let k = 0; k < 3000; k++) {
    const m = JSON.parse(JSON.stringify(base[k % base.length]));
    for (const c of m.components) {
      if (rnd() < 0.5) c.priority = Math.max(1, Math.min(99, c.priority + Math.round((rnd() - 0.5) * 40)));
      if (c.timer.period_us && rnd() < 0.5) c.timer.work_us = Math.round(c.timer.work_us * (0.3 + rnd() * 1.5));
      if (c.timer.period_us && rnd() < 0.3) c.timer.period_us = Math.round(c.timer.period_us * (0.6 + rnd()));
      if (c.server && c.server.enabled && rnd() < 0.3) c.server.priority_inheritance = !c.server.priority_inheritance;
      if (c.server && c.server.enabled && rnd() < 0.4) c.server.threads = 1 + Math.floor(rnd() * 3);
      if (rnd() < 0.2) c.cpus = [Math.floor(rnd() * 2)];
      for (const l of c.locks || []) if (rnd() < 0.5) l.hold_us = Math.round(l.hold_us * (0.2 + rnd() * 1.5));
    }
    for (const mx of m.mutexes || []) { const r = rnd(); mx.protocol = r < 0.33 ? "none" : r < 0.66 ? "inherit" : "ceiling"; mx.ceiling = Math.max(...m.components.map(c => c.priority)); }
    if (k % 3) m.system.overheads = {msg_us: 1.2 + rnd() * 20, pulse_us: 0.5 + rnd() * 10, jitter_us: Math.round(rnd() * 300), switch_us: rnd() * 5};
    const r = RTA.analyse(m), s = SIM.simulate(m, 200);
    m.components.forEach((c, i) => {
      const v = r[c.name];
      if (!v) return;
      n++;
      if (!isFinite(v.bound)) return;
      fin++;
      if (s.stats[i].respMax > v.bound) bad.push(`${names[k % base.length]} #${k} ${c.name}: sim ${s.stats[i].respMax} > bound ${v.bound} ${JSON.stringify(m.system.overheads || {})}`);
    });
  }
  return `checked ${n}, finite ${fin}, bound below simulation: ${bad.length}\n` + bad.slice(0, 8).join("\n");
})()
