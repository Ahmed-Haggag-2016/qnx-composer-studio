# SPDX-License-Identifier: Apache-2.0
"""Checks a normalised model and explains each problem in plain language.

Every finding: {"level": "error"|"warning"|"info", "component": name or "",
                "rule": short id, "message": what, "why": the QNX reason}
Errors block a build. Warnings and info don't.
"""
import re

IO_SOCK_PRIO = 21      # QNX's network stack (io-sock) threads
NONROOT_MAX_PRIO = 63  # highest priority a process may use without the "priority" ability


def _f(level, comp, rule, message, why):
    return {"level": level, "component": comp, "rule": rule, "message": message, "why": why}


def _rm_bound(n):
    return n * (2 ** (1 / n) - 1) if n else 1.0


def validate(model):
    out = []
    comps = model["components"]
    by_name = {c["name"]: c for c in comps}
    cpus = model["system"]["cpus"]

    if not comps:
        out.append(_f("error", "", "empty", "The system has no components.", "Add at least one component."))

    seen, paths = set(), {}
    for c in comps:
        n = c["name"]
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,23}", n):
            out.append(_f("error", n, "name", f"Name '{n}' is not allowed.",
                          "Use 1-24 lower-case letters, digits or '_', starting with a letter. The name becomes "
                          "the process name, the channel name (/dev/name/local/<name>) and the file name."))
        if n in seen:
            out.append(_f("error", n, "duplicate", f"Two components are called '{n}'.",
                          "name_attach() would fail for the second one: a name can be registered only once."))
        seen.add(n)

        prog = c.get("program") or {}
        if prog.get("path") or prog.get("upload"):
            for k, rx in (("path", r"[A-Za-z0-9_./+-]*"), ("upload", r"[A-Za-z0-9_./+~-]*"), ("args", r"[A-Za-z0-9_./=:,+@ -]*")):
                if not re.fullmatch(rx, prog.get(k, "")):
                    out.append(_f("error", n, "program", f"Program {k} '{prog.get(k)}' has characters the start script can't use safely.",
                                  "Use letters, digits and . / _ - + (and = : , @ spaces in arguments): the value goes into a shell script."))
            if prog.get("path") and not prog["path"].startswith("/"):
                out.append(_f("error", n, "program", "The program path on the target must be absolute (e.g. /usr/bin/myapp).",
                              "start.sh runs from the system's folder; give the full path, or use 'upload' for a file on this PC."))
            out.append(_f("info", n, "program", "An existing program: start.sh runs it with this component's priority, "
                          "runmask, user and security type (on -p … -R … -T … -u …).",
                          "Its timing in the model (period, work, sends) describes it for the simulator and the analysis; "
                          "the program itself decides what it does. Calibrate from QNX measures its CPU share."))
            if any(c["code"].get(k) for k in c["code"]) or c.get("locks"):
                out.append(_f("warning", n, "program", "Custom code and mutex locks aren't used for an existing program.",
                              "Nothing is generated for it; model its timing instead."))

        if c["server"]["enabled"] and c["server"].get("threads", 1) > 1 and c["sends"]:
            out.append(_f("error", n, "pool-sends", "A server with a worker pool can't also send in this version.",
                          "Its statistics are shared by the workers and the main thread; a send would publish them "
                          "while blocked. Use one thread, or move the sends to another component."))
        p, pol = c["priority"], c["policy"]
        if pol not in ("FIFO", "RR", "OTHER"):
            out.append(_f("error", n, "policy", f"Unknown policy '{pol}'.", "Use FIFO, RR or OTHER."))
        if not 1 <= p <= 254:
            out.append(_f("error", n, "priority", f"Priority {p} is out of range.",
                          "QNX application threads use 1-254 (255 is reserved, 0 is the idle thread)."))
        if p > NONROOT_MAX_PRIO:
            out.append(_f("info", n, "priority-ability", f"Priority {p} is above {NONROOT_MAX_PRIO}.",
                          "A non-root process needs the 'priority' ability for this. The generated policy grants "
                          f"priority:0-{p} to this component's type, and no other type can reach it."))

        t = c["timer"]
        if t["period_us"]:
            if t["period_us"] < 100:
                out.append(_f("warning", n, "period", f"Period {t['period_us']} µs is very short.",
                              "Timer resolution and scheduling overhead make periods below about 100 µs unreliable "
                              "in a VM."))
            work = t["work_us"] + t.get("extra_us", 0) + sum(x["hold_us"] for x in c.get("locks", []))
            if work >= t["period_us"]:
                out.append(_f("error", n, "overload", f"Work per period ({work} µs, with mutex hold times) is not less than the "
                              f"period ({t['period_us']} µs).", "The component can never finish one period before "
                              "the next one starts, so every period is late."))
            dl = t["deadline_us"] or t["period_us"]
            if work > dl:
                out.append(_f("error", n, "deadline", "Work per period is longer than the deadline.",
                              "The deadline can't be met even with the CPU to itself."))
            if p <= NONROOT_MAX_PRIO and t["deadline_us"]:
                out.append(_f("warning", n, "outrankable", f"A component with a deadline runs at priority {p}.",
                              f"Any non-root process may use priorities up to {NONROOT_MAX_PRIO} without "
                              "permission, so a misbehaving process could outrank it. Above 63, only types "
                              "the policy grants 'priority' can."))
        elif t["work_us"]:
            out.append(_f("info", n, "no-timer", "Work per period is set but there is no timer period.",
                          "The work runs only when a period is set."))

        if c["cpus"]:
            bad = [x for x in c["cpus"] if not 0 <= x < cpus]
            if bad:
                out.append(_f("error", n, "runmask", f"CPU {bad} doesn't exist (the system has {cpus}).",
                              "ThreadCtl(_NTO_TCTL_RUNMASK) with no existing CPU in the mask fails."))

        ld = c["load"]
        if ld["threads"]:
            if ld["priority"] >= IO_SOCK_PRIO:
                out.append(_f("warning", n, "starve-network", f"CPU load at priority {ld['priority']} "
                              f"(≥ io-sock's {IO_SOCK_PRIO}).", "QNX's network stack runs at 21. Busy threads "
                              "at or above it can stop networking, including SSH and the Studio's live view."))
            if ld["threads"] >= cpus and ld["duty_pct"] == 100 and ld["priority"] >= 10:
                out.append(_f("info", n, "starve-ssh", f"{ld['threads']} busy threads fill all {cpus} CPUs.",
                              "sshd runs at 10, so the thread table (read over SSH) updates slowly while this "
                              "load runs. The live view itself uses qcs_monitor at priority 60."))

        rp = c["resmgr"]["path"]
        if rp:
            if not rp.startswith("/dev/"):
                out.append(_f("warning", n, "resmgr-path", f"Resource manager path '{rp}' is outside /dev.",
                              "Any path works with resmgr_attach(), but device-like paths normally live under /dev."))
            if rp in paths:
                out.append(_f("error", n, "resmgr-dup", f"'{rp}' is also attached by {paths[rp]}.",
                              "Two resource managers on the same path would hide each other."))
            paths[rp] = n

        if c["user"] == 0:
            out.append(_f("warning", n, "root", "Runs as root.",
                          "Root bypasses file permissions. Give each component its own user."))
        if any(v.strip() for v in c["code"].values()):
            out.append(_f("info", n, "custom-code", "Has custom code.",
                          "Custom code is compiled as written. The checks above can't see what it does."))

    # Links between components.
    for c in comps:
        for s in c["sends"]:
            tgt = by_name.get(s["to"])
            if not tgt:
                out.append(_f("error", c["name"], "unknown-target", f"Sends to '{s['to']}', which doesn't exist.",
                              "name_open() would never find it."))
                continue
            if not tgt["server"]["enabled"]:
                out.append(_f("error", c["name"], "no-channel", f"Sends to '{tgt['name']}', which has no channel.",
                              f"Turn on 'server' for {tgt['name']} so it calls name_attach(); otherwise name_open() "
                              "has nothing to connect to."))
            if not c["timer"]["period_us"]:
                out.append(_f("warning", c["name"], "send-no-timer", f"Send to '{s['to']}' never happens.",
                              "Sends run once every N timer periods, and this component has no timer."))
            if s["kind"] == "send":
                if c["timer"]["deadline_us"] and tgt["priority"] < c["priority"] and tgt["timer"]["work_us"]:
                    out.append(_f("warning", c["name"], "blocking-dependency",
                                  f"Waits with MsgSend for '{tgt['name']}' (priority {tgt['priority']}), which has "
                                  f"{tgt['timer']['work_us']} µs of its own work.",
                                  "MsgSend blocks until the server replies. If the server is busy with its own period "
                                  "when the request arrives, the sender waits for it at the server's lower priority. "
                                  "Use a pulse or shared memory if you must not wait."))
                if not tgt["server"]["priority_inheritance"] and tgt["priority"] < c["priority"]:
                    out.append(_f("warning", c["name"], "inversion",
                                  f"Priority inheritance is off on '{tgt['name']}', which runs below its client.",
                                  "With _NTO_CHF_FIXED_PRIORITY the server keeps its own priority while serving. "
                                  "Any thread between the two priorities can then delay the client: priority "
                                  "inversion."))
                if c["timer"]["period_us"] and tgt["server"]["reply_work_us"] * 1 > c["timer"]["period_us"]:
                    out.append(_f("warning", c["name"], "slow-reply", f"'{tgt['name']}' replies after "
                                  f"{tgt['server']['reply_work_us']} µs, longer than this period.",
                                  "Each period waits for the reply, so the period can't be kept."))

    # Mutexes (pthread_mutex_t shared between processes).
    mx_by = {}
    for mx in model.get("mutexes", []):
        if mx["name"] in mx_by:
            out.append(_f("error", "", "mutex-dup", f"Two mutexes are called '{mx['name']}'.",
                          "Each mutex is a shared-memory object /dev/shmem/qcsmx_<name>: names must be unique."))
        mx_by[mx["name"]] = mx
    users = {}
    for c in comps:
        if c.get("locks") and not c["timer"]["period_us"]:
            out.append(_f("warning", c["name"], "lock-no-timer", "This component locks a mutex but has no timer.",
                          "Locks are taken once per timer period, so without a timer they never run."))
        for x in c.get("locks", []):
            if x["mutex"] not in mx_by:
                out.append(_f("error", c["name"], "mutex-unknown", f"Locks '{x['mutex']}', which isn't a mutex in "
                              "this system.", "Add it under Mutexes, or pick an existing one."))
                continue
            users.setdefault(x["mutex"], []).append((c, x))
    for name, us in users.items():
        mx = mx_by[name]
        top = max(c["priority"] for c, _ in us)
        if mx["protocol"] == "ceiling" and mx["ceiling"] < top:
            out.append(_f("error", "", "ceiling", f"Mutex '{name}' has priority ceiling {mx['ceiling']}, below its "
                          f"highest user ({top}).", "With PTHREAD_PRIO_PROTECT, pthread_mutex_lock() fails with "
                          "EINVAL for a thread whose priority is above the ceiling. Set the ceiling to at least "
                          f"{top}."))
        if mx["protocol"] == "none" and len(us) > 1:
            lo = min(us, key=lambda u: u[0]["priority"])[0]
            hi = max(us, key=lambda u: u[0]["priority"])[0]
            mid = [c for c in comps if lo["priority"] < max(c["priority"], c["load"]["priority"] if c["load"]["threads"]
                                                             else 0) < hi["priority"] and c not in (lo, hi)]
            if hi["priority"] > lo["priority"]:
                out.append(_f("warning", hi["name"], "mutex-inversion",
                              f"Mutex '{name}' has no priority protocol, and '{lo['name']}' (priority "
                              f"{lo['priority']}) also locks it" + (f"; '{mid[0]['name']}' runs in between." if mid else "."),
                              "With PTHREAD_PRIO_NONE the owner keeps its own priority, so anything between the two "
                              "priorities can run instead of it while the higher one waits: unbounded priority "
                              "inversion. QNX's default, PTHREAD_PRIO_INHERIT, avoids this."))
        for c, x in us:
            if c["timer"]["period_us"]:
                others = [u for u in us if u[0] is not c and u[0]["priority"] < c["priority"]]
                worst = max((u[1]["hold_us"] for u in others), default=0)
                dl = c["timer"]["deadline_us"] or c["timer"]["period_us"]
                if worst and worst > dl:
                    out.append(_f("warning", c["name"], "long-hold", f"'{name}' can be held for {worst} µs by a lower "
                                  f"priority component, longer than this deadline ({dl} µs).",
                                  "Even with inheritance, a higher-priority thread waits until the owner unlocks."))

    # Deadlocks: a cycle of blocking sends.
    graph = {c["name"]: [s["to"] for s in c["sends"] if s["kind"] == "send" and s["to"] in by_name] for c in comps}
    state = {}

    def dfs(v, stack):
        state[v] = 1
        for w in graph.get(v, []):
            if state.get(w) == 1:
                cyc = stack[stack.index(w):] + [w]
                out.append(_f("error", v, "deadlock", "Blocking sends form a cycle: " + " → ".join(cyc) + ".",
                              "Each component waits in MsgSend for the next one, which is itself waiting. When they "
                              "send at the same time, none of them can reply."))
            elif not state.get(w):
                dfs(w, stack + [w])
        state[v] = 2
    for v in graph:
        if not state.get(v):
            dfs(v, [v])

    # Rate-monotonic order and CPU load.
    timed = [c for c in comps if c["timer"]["period_us"] and c["policy"] != "OTHER"]
    for a in timed:
        for b in timed:
            if a["timer"]["period_us"] < b["timer"]["period_us"] and a["priority"] < b["priority"]:
                out.append(_f("warning", a["name"], "rate-monotonic",
                              f"Shorter period than '{b['name']}' ({a['timer']['period_us']} vs "
                              f"{b['timer']['period_us']} µs) but lower priority ({a['priority']} vs {b['priority']}).",
                              "Rate-monotonic scheduling gives shorter periods higher priorities. It's the optimal "
                              "fixed-priority order for periodic tasks."))
    util = sum((c["timer"]["work_us"] + c["timer"].get("extra_us", 0) + sum(x["hold_us"] for x in c.get("locks", []))) / c["timer"]["period_us"]
               for c in timed if c["timer"]["period_us"])
    load = sum(c["load"]["threads"] * c["load"]["duty_pct"] / 100 for c in comps)
    if timed:
        bound = _rm_bound(len(timed)) * cpus
        if util > cpus:
            out.append(_f("error", "", "utilization", f"Periodic work needs {util:.0%} of one CPU, more than the "
                          f"{cpus} CPUs available.", "The system can't keep up, whatever the priorities."))
        elif util > bound:
            out.append(_f("warning", "", "utilization", f"Periodic work uses {util:.0%} of one CPU, above the "
                          f"rate-monotonic bound of {bound:.0%} for {len(timed)} tasks on {cpus} CPUs.",
                          "Above this bound, deadlines may still be met, but it is no longer guaranteed."))
        else:
            out.append(_f("info", "", "utilization", f"Periodic work uses {util:.0%} of one CPU "
                          f"(rate-monotonic bound {bound:.0%}).", "Below the bound, rate-monotonic priorities "
                          "guarantee every deadline on a single CPU."))
    if load:
        out.append(_f("info", "", "load", f"CPU load threads use about {load:.1f} CPUs.",
                      "Anything below their priority on the same CPUs gets little or no time."))
    return out


def has_errors(findings):
    return any(f["level"] == "error" for f in findings)
