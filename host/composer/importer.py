# SPDX-License-Identifier: Apache-2.0
"""Import from QNX: turn a running system into a Composer model.

Input: qcs_monitor's "scan" (every process: threads with priority, policy, runmask
and CPU share over 1 s, channels, timers, connections, the owner of each
/dev/name/local name) and, for processes that are Studio components, their live
statistics (exact CPU time per period and request, MsgSend vs pulse per peer).

What each model field comes from:
  name          the /dev/name/local name the process owns, else its program name
  priority      lowest priority its first thread showed in 5 samples (a thread in
                MsgReceive shows the priority of the last message it got)
  policy, cpus  that thread's scheduling policy and runmask
  user          the process's uid
  timer         a timer that delivers pulses: its interval is the period; work is the
                CPU time per period (measured by the Studio runtime, or the thread's
                CPU share over 1 s × the period)
  server        owns a name; priority inheritance unless the channel has
                _NTO_CHF_FIXED_PRIORITY
  sends         connections to another selected process's named channel
  load          other threads that use more than 5 % CPU
Every guess is listed in "notes", so the user can check it.
"""
from .model import safe_name

POLICY = {1: "FIFO", 2: "RR", 3: "OTHER"}
SIGEV_PULSE = 4
FIXED_PRIORITY = 0x1
# Services of a standard QNX image: not part of an application.
SYSTEM = {"procnto", "procnto-smp-instr", "devb-eide", "devb-sdmmc", "devb-ahci", "io-sock", "io-pkt", "sshd", "slogger2",
          "pipe", "random", "dhcpcd", "devc-pty", "devc-ser8250", "devc-con", "mqueue", "dumper", "pci-server",
          "fsevmgr", "qconn", "tracelogger", "ksh", "sh", "qcs_monitor", "io-usb-otg", "secpolgenerate", "devb-ram",
          "devc-virtio", "devf-ram", "io-hid", "pidin", "sleep", "on", "login", "inetd", "mount", "waitfor",
          "devb-virtio", "devnp-virtio", "io-audio", "screen", "syslogd"}


def _mask_cpus(mask, ncpu):
    allm = (1 << ncpu) - 1
    if not mask or mask & allm == allm:
        return []
    return [k for k in range(ncpu) if mask >> k & 1]


def _r10(x):
    return int(round(max(0.0, x) / 10.0)) * 10


def candidates(scan):
    """Every process, with what the picker shows and whether it is selected by default."""
    names = {v["pid"]: k for k, v in scan.get("names", {}).items()}
    out = []
    for p in scan["procs"]:
        if p["pid"] == scan.get("self"):
            continue
        cpu = sum(t["cpu"] for t in p["threads"] if t.get("prio"))  # not procnto's idle threads (priority 0)
        main = p["threads"][0] if p["threads"] else {}
        out.append({"pid": p["pid"], "name": p["name"], "registered": names.get(p["pid"], ""), "uid": p["uid"],
                    "threads": len(p["threads"]), "prio": main.get("low_prio", main.get("prio")),
                    "cpu_pct": round(cpu * 100, 1), "timers": len([t for t in p["timers"] if t["interval_us"]]),
                    "default": p["name"] not in SYSTEM and p["pid"] != 1 and p["uid"] != 0})
    return out


def to_model(scan, pids, live=None, system_name="imported"):
    """A normalisable model from the selected processes, and notes on what was inferred."""
    ncpu = scan.get("cpus", 2)
    sel = [p for p in scan["procs"] if p["pid"] in set(pids)]
    owner = {v["pid"]: (k, v["chid"]) for k, v in scan.get("names", {}).items()}
    live_by = {c["name"]: c for c in (live or {}).get("components", []) if c.get("alive")}
    live_pid = {c["pid"]: c for c in live_by.values()}
    used, comp_name = set(), {}
    for p in sel:
        n = safe_name(owner[p["pid"]][0] if p["pid"] in owner else p["name"])
        base, k = n, 2
        while n in used:
            n, k = f"{base[:20]}_{k}", k + 1
        used.add(n)
        comp_name[p["pid"]] = n
    comps, notes = [], []
    for p in sel:
        n = comp_name[p["pid"]]
        th = p["threads"] or [{}]
        main = th[0]
        lv = live_pid.get(p["pid"])
        c = {"name": n, "label": n, "description": f"imported from {p['name']} (pid {p['pid']})",
             "priority": int(main.get("low_prio", main.get("prio", 10)) or 10),
             "policy": POLICY.get(main.get("policy"), "RR"),
             "cpus": _mask_cpus(main.get("runmask", 0), ncpu), "user": p["uid"], "sends": []}
        why = []
        if lv and lv.get("prio"):
            c["priority"] = int(lv["prio"])  # its own setting, from the Studio runtime
        elif p["pid"] in owner and not any(t["interval_us"] for t in p["timers"]):
            why.append(f"priority {c['priority']}: seen while serving (it runs at its clients' priority); its own may be lower")
        elif main.get("low_prio") is not None and main.get("low_prio") != main.get("prio"):
            why.append(f"priority {c['priority']}: the lowest seen (it also ran at {main.get('prio')})")
        # Timer: one that delivers pulses.
        pulse_timers = [t for t in p["timers"] if t["interval_us"] and t["notify"] == SIGEV_PULSE]
        if pulse_timers:
            t = pulse_timers[0]
            period = int(round(t["interval_us"]))
            if lv and lv.get("exec_avg_us"):
                work = _r10(lv.get("exec_p99_us") or lv["exec_avg_us"])
                why.append(f"work {work} µs: CPU per period measured by the Studio runtime (p99)")
            else:
                work = _r10(main.get("cpu", 0) * period)
                why.append(f"work {work} µs: CPU share {main.get('cpu', 0) * 100:.1f} % × period (estimate)")
            c["timer"] = {"period_us": period, "work_us": work, "deadline_us": 0}
            if len(pulse_timers) > 1:
                why.append(f"{len(pulse_timers)} timers: only the first is modelled")
        else:
            c["timer"] = {"period_us": 0, "work_us": 0, "deadline_us": 0}
        # Server: owns a name.
        if p["pid"] in owner:
            chid = owner[p["pid"]][1]
            ch = next((x for x in p["channels"] if x["chid"] == chid), {"flags": 0})
            reply = 50
            if lv and not lv.get("reqs") and lv.get("reply_work_us") is not None:
                reply = int(lv["reply_work_us"])  # no requests yet: its configured value
            elif lv and lv.get("req_avg_us"):
                reply = _r10(lv.get("req_p99_us") or lv["req_avg_us"])
                why.append(f"work per request {reply} µs: measured (p99)")
            elif not lv:
                why.append("work per request 50 µs: not measurable from outside, check it")
            c["server"] = {"enabled": True, "reply_work_us": reply,
                           "priority_inheritance": not (ch["flags"] & FIXED_PRIORITY)}
        extra_ch = [x for x in p["channels"] if p["pid"] not in owner or x["chid"] != owner[p["pid"]][1]]
        if p["pid"] in owner and extra_ch:
            why.append(f"{len(extra_ch)} more channel(s), e.g. a resource manager: not modelled")
        # Load: other busy threads.
        busy = [t for t in th[1:] if t.get("cpu", 0) > 0.05]
        if busy:
            c["load"] = {"threads": len(busy), "priority": int(min(t.get("low_prio", t["prio"]) for t in busy)),
                         "duty_pct": max(1, min(100, int(round(sum(t["cpu"] for t in busy) / len(busy) * 20)) * 5))}
            if lv and lv.get("load_duty_pct"):
                c["load"]["duty_pct"], c["load"]["priority"] = int(lv["load_duty_pct"]), int(lv["load_prio"])
                why.append(f"{len(busy)} busy thread(s) modelled as CPU load ({c['load']['duty_pct']} % duty, from the Studio runtime)")
            else:
                why.append(f"{len(busy)} busy thread(s) modelled as CPU load ({c['load']['duty_pct']} %: the CPU they got, "
                           "which is less than they want if they share a CPU)")
        # Sends: connections to another selected process's named channel.
        kinds = {x["to"]: x["kind"] for x in (lv or {}).get("peers", [])}
        # How often: messages per period, from the Studio runtime's counters.
        every = {x["to"]: max(1, int(round(lv["ticks"] / x["count"]))) for x in (lv or {}).get("peers", [])
                 if x.get("count") and lv.get("ticks")}
        others = set()
        for x in p["conns"]:
            q = x["pid"]
            if q == p["pid"]:
                continue
            if q in comp_name and q in owner and x["chid"] == owner[q][1]:
                to = comp_name[q]
                if not any(s["to"] == to for s in c["sends"]):
                    kind = kinds.get(to) or kinds.get(owner[q][0])
                    c["sends"].append({"to": to, "kind": kind or "send", "every": every.get(to, 1)})
                    if not kind:
                        why.append(f"connection to {to}: modelled as MsgSend every period (pulse or send can't be seen from outside)")
            elif q not in comp_name:
                nm = next((pp["name"] for pp in scan["procs"] if pp["pid"] == q), str(q))
                if nm != "procnto" and not nm.startswith("devb-"):  # everyone's kernel and file system
                    others.add(nm)
        if others:
            why.append("also connected to " + ", ".join(sorted(others)) + " (system services, not modelled)")
        comps.append(c)
        if why:
            notes.append({"component": n, "notes": why})
    model = {"system": {"name": safe_name(system_name), "cpus": ncpu,
                        "description": f"Imported from a running QNX system ({len(comps)} processes)."},
             "components": comps}
    return model, notes
