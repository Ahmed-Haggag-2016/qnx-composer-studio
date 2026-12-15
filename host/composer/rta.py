# SPDX-License-Identifier: Apache-2.0
"""Response-time analysis: a line-by-line Python port of host/static/rta.js, for the
command line (scripts/qcs check). Same jobs, same fixed point, same reasons, so the
command line and the Studio give identical bounds (tests/test_rta_parity.py checks it).
See docs/technical_reference.md §4b for the method."""
import math

INF = math.inf
DT = 10


def _q(x):
    return math.ceil((x or 0) / DT) * DT


def _bits(m):
    n = 0
    while m:
        m &= m - 1
        n += 1
    return n


def analyse(model):
    ov = (model.get("system") or {}).get("overheads") or {}
    PULSE_US = ov.get("pulse_us", 5) if ov.get("pulse_us") is not None else 5
    SEND_US = ov.get("msg_us", 3) if ov.get("msg_us") is not None else 3
    J, SW = ov.get("jitter_us") or 0, ov.get("switch_us") or 0
    comps = model.get("components") or []
    ncpu = max(1, (model.get("system") or {}).get("cpus") or 2)
    allm = (1 << ncpu) - 1
    by = {c["name"]: c for c in comps}

    def mask(c):
        if c.get("cpus"):
            m = 0
            for x in c["cpus"]:
                m |= 1 << x
            return (m & allm) or allm
        return allm

    def serve_cost(sv):
        return _q((sv["server"].get("reply_work_us") or 0) + (sv["server"].get("extra_us") or 0) + SEND_US + 2 * SW) + DT

    def is_server(sv):
        return bool(sv and sv.get("server") and sv["server"].get("enabled"))

    def workers(sv):
        return sv["server"]["threads"] if is_server(sv) and (sv["server"].get("threads") or 1) > 1 else 0

    mx_by = {m["name"]: m for m in model.get("mutexes") or []}

    def holds(c):
        return sum(_q(l["hold_us"]) + DT for l in c.get("locks") or [] if l["mutex"] in mx_by)

    def own_c(c):
        t = c.get("timer") or {}
        return _q((t.get("work_us") or 0) + (t.get("extra_us") or 0) + 2 * SW) + DT + holds(c)

    jobs = []
    for c in comps:
        if c.get("policy") == "OTHER":
            continue
        t = c.get("timer") or {}
        if t.get("period_us"):
            jobs.append({"name": c["name"], "prio": c["priority"], "mask": mask(c), "T": t["period_us"], "C": own_c(c), "kind": "task", "J": J})
            for l in c.get("locks") or []:
                mx = mx_by.get(l["mutex"])
                if mx and mx["protocol"] == "ceiling" and mx["ceiling"] > c["priority"]:
                    jobs.append({"name": f"{c['name']} holding {mx['name']}", "prio": mx["ceiling"], "mask": mask(c),
                                 "T": t["period_us"], "C": _q(l["hold_us"]) + DT + 2 * SW, "kind": "ceiling", "lockOf": c["name"], "J": J})
        for _ in range((c.get("load") or {}).get("threads") or 0):
            jobs.append({"name": c["name"] + "·load", "prio": c["load"]["priority"], "mask": mask(c), "T": 10000,
                         "C": _q(c["load"]["duty_pct"] * 100) + DT + 2 * SW, "kind": "load", "J": 0})
    for b in (model.get("system") or {}).get("background") or []:
        bm = 0
        for x in b.get("cpus") or []:
            bm |= 1 << x
        jobs.append({"name": b["name"], "prio": b["priority"], "mask": (bm & allm) or allm, "T": b["period_us"],
                     "C": _q(b["work_us"]) + DT, "kind": "platform", "J": 0})
    for c in comps:
        t = c.get("timer") or {}
        if not t.get("period_us"):
            continue
        for s in c.get("sends") or []:
            sv = by.get(s["to"])
            if not sv:
                continue
            T = t["period_us"] * max(1, s.get("every") or 1)
            if s.get("kind") == "pulse":
                jobs.append({"name": f"{sv['name']}←{c['name']} pulse", "prio": c["priority"], "mask": mask(sv), "T": T,
                             "C": _q(PULSE_US + 2 * SW) + DT, "kind": "pulse", "owner": sv["name"], "J": J})
                continue
            if not is_server(sv):
                continue
            pi = sv["server"]["priority_inheritance"]
            jobs.append({"name": f"{sv['name']}←{c['name']}", "prio": c["priority"] if pi else sv["priority"], "mask": mask(sv),
                         "T": T, "C": serve_cost(sv), "kind": "serve", "client": c["name"], "owner": sv["name"], "J": J})

    # Blocking cycles (deadlock).
    in_cycle = set()
    graph = {c["name"]: [s["to"] for s in c.get("sends") or [] if s.get("kind") != "pulse" and s["to"] in by] for c in comps}
    for start in graph:
        stack, seen = [(start, [start])], set()
        while stack:
            v, path = stack.pop()
            for w in graph[v]:
                if w == start:
                    in_cycle.update(path)
                elif w not in seen:
                    seen.add(w)
                    stack.append((w, path + [w]))

    out = {}
    for c in comps:
        t = c.get("timer") or {}
        if not t.get("period_us") or c.get("policy") == "OTHER":
            out[c["name"]] = None
            continue
        D = t.get("deadline_us") or t["period_us"]
        mi = mask(c)
        m = _bits(mi)
        if c["name"] in in_cycle:
            out[c["name"]] = {"bound": INF, "reason": "deadlock: blocking sends form a cycle", "D": D}
            continue
        limit = 50 * D

        def solve(C0, B0, prio, msk, skip):
            hp = [j for j in jobs if not skip(j) and j["prio"] >= prio and (j["mask"] & msk)]
            r = C0 + B0
            it = 0
            while it < 2000 and r <= limit:
                I = 0
                for j in hp:
                    I += math.ceil((r + j["T"] - j["C"] + j["J"]) / j["T"]) * j["C"]
                nxt = C0 + B0 + math.floor(I / _bits(msk))
                if nxt == r:
                    return {"r": r, "hp": len(hp)}
                r = nxt
                it += 1
            top = sorted(hp, key=lambda a: -a["C"] / a["T"])[0] if hp else None
            return {"r": INF, "hp": len(hp),
                    "top": top and f"{top['name']} (priority {top['prio']}, {round(100 * top['C'] / top['T'])}% CPU)"}

        def same_client(x, j):
            return bool(j.get("client")) and (x["name"] == j["client"] or x.get("client") == j["client"] or x.get("lockOf") == j["client"])

        def mine(j, n=c["name"]):
            return j["name"] == n or j.get("client") == n or j.get("lockOf") == n

        B = 0
        for j in ([] if workers(c) else jobs):
            if j.get("owner") == c["name"] and j.get("client") != c["name"] and j["prio"] < c["priority"]:
                B = max(B, solve(j["C"], 0, j["prio"], mi, lambda x, j=j: mine(x) or x is j or same_client(x, j))["r"])
        own = solve(own_c(c), B, c["priority"], mi, mine)
        R = own["r"] + (DT if t["period_us"] % DT else 0) + J
        C = own_c(c)
        hpn = own["hp"]
        reason = "" if math.isfinite(R) else f"its CPUs are overloaded by work at its priority or above, e.g. {own.get('top')}"

        for l in c.get("locks") or []:
            mx = mx_by.get(l["mutex"])
            if reason or not mx:
                continue
            low, high = 0, []
            for u in comps:
                if u is c or not (u.get("timer") or {}).get("period_us"):
                    continue
                for ul in u.get("locks") or []:
                    if ul["mutex"] != mx["name"]:
                        continue
                    h = _q(ul["hold_us"]) + DT
                    if u["priority"] > c["priority"]:
                        high.append({"T": u["timer"]["period_us"], "C": h})
                        continue
                    p = c["priority"] if mx["protocol"] == "inherit" else max(u["priority"], mx["ceiling"]) if mx["protocol"] == "ceiling" else u["priority"]
                    r = solve(h, 0, p, mask(u), lambda j, u=u: mine(j) or j["name"] == u["name"] or j.get("lockOf") == u["name"])
                    if not math.isfinite(r["r"]):
                        reason = (f"mutex priority inversion: {u['name']} holds '{mx['name']}' at its own priority {u['priority']} (no protocol), and {r.get('top')} can run instead"
                                  if mx["protocol"] == "none" else
                                  f"'{mx['name']}' may never be released: {u['name']}'s CPUs are overloaded at priority {p}, e.g. by {r.get('top')}")
                        break
                    low = max(low, r["r"])
                if reason:
                    break
            if reason:
                break
            w = low
            it = 0
            while it < 1000 and w <= limit:
                nxt = low + sum(math.ceil((w + h["T"] - h["C"] + J) / h["T"]) * h["C"] for h in high)
                if nxt == w:
                    break
                w = nxt
                it += 1
            if w > limit:
                reason = f"'{mx['name']}' is held too often by higher-priority users"
                break
            B += w
            R += w

        for s in c.get("sends") or []:
            sv = by.get(s["to"])
            if reason or not sv or s.get("kind") == "pulse" or not is_server(sv):
                continue
            pi = sv["server"]["priority_inheritance"]
            p = c["priority"] if pi else sv["priority"]

            def skip_sv(x, sv=sv):
                return mine(x) or x["name"] == sv["name"] or x.get("lockOf") == sv["name"]

            nw = workers(sv)
            others = [j for j in jobs if j.get("owner") == sv["name"] and j.get("client") != c["name"]]
            busy = solve(own_c(sv), 0, sv["priority"], mask(sv), skip_sv)["r"] if not nw and (sv.get("timer") or {}).get("period_us") else 0
            for j in (others if (not nw or len(others) >= nw) else []):
                if j["prio"] < p:
                    busy = max(busy, solve(j["C"], 0, j["prio"], mask(sv), lambda x, j=j: skip_sv(x) or x is j or same_client(x, j))["r"])
            req = solve(serve_cost(sv) + DT, busy, p, mask(sv), mine)
            C += serve_cost(sv) + DT
            B += busy
            hpn += req["hp"]
            if not math.isfinite(req["r"]):
                reason = (f"priority inversion: {sv['name']} serves the request at its own priority {sv['priority']} (no inheritance), and {req.get('top')} can hold it off"
                          if not pi and sv["priority"] < c["priority"] else
                          f"{sv['name']} can't finish the request: its CPUs are overloaded at priority {p}, e.g. by {req.get('top')}")
            else:
                R += req["r"]
        if not reason and R > limit:
            reason = "the CPUs it may use are overloaded by work at its priority or above"
        if not reason and R > t["period_us"]:
            reason = (f"can't prove it finishes within its period: the bound ({R / 1000:.2f} ms) is longer than "
                      f"{t['period_us'] / 1000:.2f} ms, so releases can pile up")
        out[c["name"]] = ({"bound": INF, "reason": reason, "D": D, "C": C, "B": B} if reason else
                          {"bound": R, "D": D, "C": C, "B": B, "m": m, "hp": hpn})
    return out
