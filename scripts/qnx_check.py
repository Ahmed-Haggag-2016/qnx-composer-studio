#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Run example models on the QNX VM through the Studio server and print what QNX measured.

    scripts/qnx_check.py [template[:edit] ...]

An edit is a dotted path and a value applied to the model first (several: separate with ;), e.g.
    03_priority_inversion:components.1.server.priority_inheritance=true
    05_rate_monotonic:components.0.priority=30;components.2.priority=10
Needs host/studio.py running and the VM up. Compare with the simulator panel.
"""
import json
import sys
import time
import urllib.request

B = "http://127.0.0.1:8080"


def api(path, body=None):
    req = urllib.request.Request(B + path, json.dumps(body).encode() if body is not None else None,
                                 {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=60))


def apply_edit(model, edit):
    path, _, val = edit.partition("=")
    keys = path.split(".")
    o = model
    for k in keys[:-1]:
        o = o[int(k)] if isinstance(o, list) else o[k]
    v = json.loads(val) if val in ("true", "false") or val.lstrip("-").isdigit() else val
    if keys[-1] == "cpus" and not isinstance(v, list):
        v = [v]
    o[keys[-1]] = v


def run(spec):
    name, _, edit = spec.partition(":")
    model = api(f"/api/template?name={name}")["model"]
    for e in filter(None, edit.split(";")):
        apply_edit(model, e)
    api("/api/run", {"model": model})
    while True:
        time.sleep(0.5)
        j = api("/api/job")
        if j["state"] != "running":
            break
    if j["state"] != "ok":
        print(f"{spec}: {j['state']}\n  " + "\n  ".join(j["log"][-5:]))
        return
    names = [c["name"] for c in model["components"]]
    time.sleep(1.5)
    a = {c["name"]: c for c in api("/api/live").get("components", []) if c["name"] in names}
    time.sleep(5)
    b = {c["name"]: c for c in api("/api/live").get("components", []) if c["name"] in names}
    print(f"\n## {spec}")
    for n in names:
        if n in b and b[n]["period_us"]:
            x, y = a.get(n, b[n]), b[n]
            print(f"  {n:12} worst response {y['resp_max_us'] / 1000:7.2f} ms   misses/s {(y['misses'] - x['misses']) / 5:5.1f}"
                  f"   periods/s {(y['ticks'] - x['ticks']) / 5:6.1f}   MsgSend max {y['lat_max_us'] / 1000:6.2f} ms")
            for lk in y.get("locks", []):
                print(f"  {'':12} mutex {lk['mutex']}: waited max {lk['wait_max_us'] / 1000:.2f} ms, held max "
                      f"{lk['hold_max_us'] / 1000:.2f} ms, {lk['contended']} of {lk['count']} locks found it taken")
        for e in (b.get(n) or {}).get("events", []):
            if e.get("lvl", 0) >= 2:
                print(f"  {n:12} error: {e.get('msg')}")


if __name__ == "__main__":
    for s in sys.argv[1:] or ["03_priority_inversion", "03_priority_inversion:components.1.server.priority_inheritance=true",
                              "04_cpu_partitioning", "04_cpu_partitioning:components.0.cpus=0", "05_rate_monotonic",
                              "06_vehicle_ecu", "08_mutex_inversion", "08_mutex_inversion:mutexes.0.protocol=inherit",
                              "08_mutex_inversion:mutexes.0.protocol=ceiling"]:
        run(s)
    api("/api/stop", {})
