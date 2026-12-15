# SPDX-License-Identifier: Apache-2.0
"""The Composer Studio system model: defaults and normalisation.

A model is plain JSON. Everything has a default, so a minimal component is
just {"name": "brake"}. normalize() fills in the rest and never raises; the
validator reports problems instead.

{
  "system": {"name": "demo", "description": "...", "cpus": 2, "image": "develop"},
  "components": [{
      "name": "brake",                    # code name: process, channel, file and type name
      "label": "Brake",                   # display name, free text (e.g. "Body Control")
      "description": "",
      "priority": 50,                     # 1..254
      "policy": "FIFO",                   # FIFO | RR | OTHER
      "cpus": [],                         # [] = any CPU, [0] = CPU0 only, ...
      "user": 0,                          # uid (and gid); 0 = pick 3xx automatically
      "security_type": "",                # "" = qcs_<name>_t
      "abilities": [],                    # extra policy abilities, e.g. ["mem_phys"]
      "timer":  {"period_us": 0, "work_us": 0, "deadline_us": 0,    # period 0 = no timer
                 "extra_us": 0},                                     # measured on QNX (Calibrate)
      "server": {"enabled": false, "reply_work_us": 0, "priority_inheritance": true, "extra_us": 0},
      "resmgr": {"path": "", "priority": 0},                         # "" = none
      "sends":  [{"to": "steering", "kind": "send", "every": 1, "payload": ""}],
      "load":   {"threads": 0, "priority": 10, "duty_pct": 100},
      "locks":  [{"mutex": "bus", "hold_us": 200}],                 # every period, after the work
      "program": {"path": "", "args": "", "upload": ""},            # an existing binary instead of
                                                                     # generated code (see below)
      "code":   {"includes": "", "globals": "", "init": "", "tick": "", "message": "",
                 "pulse": "", "write": ""}
  }],
  "mutexes": [{"name": "bus", "protocol": "inherit", "ceiling": 0}],   # inherit | ceiling | none
  "overrides": {"brake.cpp": "<file text edited by hand>"}
}
"""
import copy
import re

POLICIES = ("FIFO", "RR", "OTHER")
CODE_HOOKS = ("includes", "globals", "init", "tick", "message", "pulse", "write")

DEFAULT_COMPONENT = {
    "name": "",
    "label": "",
    "description": "",
    "priority": 10,
    "policy": "RR",
    "cpus": [],
    "user": 0,
    "security_type": "",
    "abilities": [],
    # extra_us: CPU time measured on QNX beyond the configured work (custom code, kernel
    # calls), filled in by "Calibrate from QNX". Counted by the simulator, the analysis
    # and the checks; the generated stand-in work (busy_us) doesn't burn it.
    "timer": {"period_us": 0, "work_us": 0, "deadline_us": 0, "extra_us": 0},
    # threads > 1: a pool of worker threads serves requests (the main thread keeps the timer)
    "server": {"enabled": False, "reply_work_us": 0, "priority_inheritance": True, "extra_us": 0, "threads": 1},
    "resmgr": {"path": "", "priority": 0},
    "sends": [],
    "locks": [],
    # An existing program instead of generated code: path on the target, or a host file
    # to upload ("upload"); started by start.sh with the component's priority, runmask,
    # user and security type. The model's timing describes it for the analysis.
    "program": {"path": "", "args": "", "upload": ""},
    # Requirement IDs for traceability (evidence report, qcs check): empty = TIM-<NAME>
    # for its deadline and ISO-<NAME> for its isolation.
    "requirements": {"timing": "", "isolation": ""},
    "language": "cpp",  # generated code: "cpp" (C++) or "c" (C, with runtime/qcs_c.h)
    "load": {"threads": 0, "priority": 10, "duty_pct": 100},
    "code": {k: "" for k in CODE_HOOKS},
}
DEFAULT_SEND = {"to": "", "kind": "send", "every": 1, "payload": ""}
DEFAULT_LOCK = {"mutex": "", "hold_us": 100}
DEFAULT_MUTEX = {"name": "", "protocol": "inherit", "ceiling": 0}
PROTOCOLS = ("inherit", "ceiling", "none")
DEFAULT_SYSTEM = {"name": "system", "description": "", "cpus": 2, "image": "develop",
                  "language": "cpp"}  # language of components that don't choose one: "c" or "cpp"


def _int(v, default, lo=None, hi=None):
    try:
        v = int(v)
    except (TypeError, ValueError):
        return default
    if lo is not None:
        v = max(lo, v)
    if hi is not None:
        v = min(hi, v)
    return v


def _merge(default, given):
    out = copy.deepcopy(default)
    if isinstance(given, dict):
        for k, v in given.items():
            if k in out and isinstance(out[k], dict) and isinstance(v, dict):
                out[k] = _merge(out[k], v)
            elif k in out:
                out[k] = v
    return out


def safe_name(s):
    """Lower-case identifier usable as a file, process, channel and type name."""
    s = re.sub(r"[^a-z0-9_]", "_", str(s).lower())
    return s[:24] or "component"


def normalize(model):
    m = model if isinstance(model, dict) else {}
    out = {"system": _merge(DEFAULT_SYSTEM, m.get("system")), "components": [], "mutexes": [], "overrides": {}}
    for x in m.get("mutexes") or []:
        if not isinstance(x, dict):
            continue
        mx = _merge(DEFAULT_MUTEX, x)
        mx["name"] = safe_name(mx["name"] or f"m{len(out['mutexes'])}")
        mx["protocol"] = mx["protocol"] if mx["protocol"] in PROTOCOLS else "inherit"
        mx["ceiling"] = _int(mx["ceiling"], 0, 0, 255)
        out["mutexes"].append(mx)
    out["system"]["cpus"] = _int(out["system"]["cpus"], 2, 1, 32)
    out["system"]["language"] = "c" if str(out["system"].get("language", "cpp")).lower() == "c" else "cpp"
    # Kernel costs measured on the target (⏱ Measure kernel costs); absent = built-in defaults.
    ov = (m.get("system") or {}).get("overheads") if isinstance(m.get("system"), dict) else None
    if isinstance(ov, dict):
        clean = {}
        for k in ("msg_us", "pulse_us", "jitter_us", "switch_us"):
            try:
                if ov.get(k) is not None:
                    clean[k] = max(0.0, min(100000.0, float(ov[k])))
            except (TypeError, ValueError):
                pass
        if ov.get("source"):
            clean["source"] = str(ov["source"])[:200]
        if clean:
            out["system"]["overheads"] = clean
    # Platform load measured on the target (e.g. qcs_monitor): analysis only.
    bg = (m.get("system") or {}).get("background") if isinstance(m.get("system"), dict) else None
    if isinstance(bg, list):
        out["system"]["background"] = [
            {"name": str(b.get("name", "platform"))[:40], "priority": _int(b.get("priority"), 10, 1, 255),
             "period_us": _int(b.get("period_us"), 100000, 100), "work_us": _int(b.get("work_us"), 0, 0),
             "cpus": [_int(x, 0) for x in (b.get("cpus") or [])]} for b in bg if isinstance(b, dict)][:16]
    out["system"]["name"] = safe_name(out["system"]["name"])
    for i, c in enumerate(m.get("components") or []):
        n = _merge(DEFAULT_COMPONENT, c)
        n["label"] = str(n["label"] or "")
        n["name"] = str(n["name"] or (safe_name(n["label"]) if n["label"] else f"c{i}"))
        n["priority"] = _int(n["priority"], 10)
        n["policy"] = str(n["policy"]).upper()
        n["cpus"] = [_int(x, 0) for x in (n["cpus"] or []) if str(x).strip() != ""]
        n["user"] = _int(n["user"], 0, 0, 65535)
        for k in ("period_us", "work_us", "deadline_us", "extra_us"):
            n["timer"][k] = _int(n["timer"][k], 0, 0)
        n["server"]["enabled"] = bool(n["server"]["enabled"])
        n["server"]["priority_inheritance"] = bool(n["server"]["priority_inheritance"])
        n["server"]["reply_work_us"] = _int(n["server"]["reply_work_us"], 0, 0)
        n["server"]["extra_us"] = _int(n["server"]["extra_us"], 0, 0)
        n["server"]["threads"] = _int(n["server"].get("threads"), 1, 1, 16)
        n["resmgr"]["path"] = str(n["resmgr"]["path"] or "")
        n["resmgr"]["priority"] = _int(n["resmgr"]["priority"], 0, 0)
        n["load"]["threads"] = _int(n["load"]["threads"], 0, 0, 16)
        n["load"]["priority"] = _int(n["load"]["priority"], 10)
        n["load"]["duty_pct"] = _int(n["load"]["duty_pct"], 100, 1, 100)
        n["sends"] = [_merge(DEFAULT_SEND, s) for s in (n["sends"] or []) if isinstance(s, dict)]
        for s in n["sends"]:
            s["every"] = _int(s["every"], 1, 1)
            s["kind"] = "pulse" if s["kind"] == "pulse" else "send"
            s["to"] = str(s["to"])
            s["payload"] = str(s["payload"])[:200]
        n["locks"] = [_merge(DEFAULT_LOCK, x) for x in (n["locks"] or []) if isinstance(x, dict)][:4]
        for x in n["locks"]:
            x["mutex"] = str(x["mutex"])
            x["hold_us"] = _int(x["hold_us"], 0, 0)
        n["program"] = {k: str(n["program"].get(k, "") or "").strip() for k in ("path", "args", "upload")}
        n["requirements"] = {k: str(n["requirements"].get(k, "") or "").strip()[:40] for k in ("timing", "isolation")}
        lang = c.get("language") if isinstance(c, dict) and c.get("language") else out["system"]["language"]
        n["language"] = "c" if str(lang).lower() == "c" else "cpp"
        n["abilities"] = [str(a) for a in (n["abilities"] or [])]
        n["code"] = {k: str(n["code"].get(k, "") or "") for k in CODE_HOOKS}
        out["components"].append(n)
    # Auto users: 301, 302, ... for components that didn't pick one.
    for i, c in enumerate(out["components"]):
        if c["user"] == 0 and c.get("_root") is not True:
            c["user"] = 301 + i
    ov = m.get("overrides") or {}
    out["overrides"] = {str(k): str(v) for k, v in ov.items() if isinstance(v, str)}
    return out


def ident(name):
    """C identifier for a component name."""
    return re.sub(r"[^A-Za-z0-9_]", "_", name)


def sec_type(c):
    return c["security_type"] or f"qcs_{ident(c['name'])}_t"
