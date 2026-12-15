# QNX Composer Studio web demo: the server's /api/check and /api/activity, run in the browser by Pyodide.
# Same code paths as host/studio.py (check(), build_files(), class Activity), without QNX.
import hashlib
import json
import sys
import time

sys.path.insert(0, "/qcs")
from composer import codegen, model as M, validate as V  # noqa: E402

RUNTIME = open("/qcs/qcs_runtime.h").read()
ACT_PATH = "/qcs/activity.jsonl"


def check(arg):
    m = M.normalize(json.loads(arg) or {})
    findings = V.validate(m)
    gen = codegen.generate(m)
    files, edited = dict(gen), []
    for name, text in m["overrides"].items():
        if name in files and text != files[name]:
            files[name] = text
            edited.append(name)
    return json.dumps({"model": m, "findings": findings, "files": files, "generated": gen, "edited": edited,
                       "runtime": RUNTIME})


def _model_sha(raw):
    try:
        return hashlib.sha256(json.dumps(M.normalize(raw), indent=2, ensure_ascii=False).encode()).hexdigest()
    except Exception:  # noqa: BLE001 - a log must never fail the action it records
        return None


def _lines():
    try:
        return [l for l in open(ACT_PATH).read().splitlines() if l.strip()]
    except OSError:
        return []


def act_add(arg):
    b = json.loads(arg) or {}
    if not b.get("text"):
        return json.dumps({"error": "text missing"})
    lines = _lines()
    last = json.loads(lines[-1])["hash"] if lines else "0" * 64
    e = {"n": len(lines) + 1, "t": time.strftime("%Y-%m-%d %H:%M:%S"), "kind": str(b.get("kind", "edit"))[:20],
         "source": "page", "text": str(b["text"])[:300], "detail": [str(x)[:300] for x in (b.get("detail") or [])][:40],
         "model_sha": _model_sha(b["model"]) if b.get("model") is not None else None, "prev": last}
    e["hash"] = hashlib.sha256((last + json.dumps(e, sort_keys=True, ensure_ascii=False)).encode()).hexdigest()
    with open(ACT_PATH, "a") as f:
        f.write(json.dumps(e, ensure_ascii=False) + "\n")
    return json.dumps({"n": e["n"], "hash": e["hash"]})


def act_read(arg):
    limit = json.loads(arg) or 1000
    prev, ok, broken, entries = "0" * 64, True, None, []
    for i, line in enumerate(_lines()):
        try:
            e = json.loads(line)
            h = e.pop("hash")
            good = e.get("prev") == prev and hashlib.sha256(
                (prev + json.dumps(e, sort_keys=True, ensure_ascii=False)).encode()).hexdigest() == h
            e["hash"] = h
        except (ValueError, KeyError):
            e, good, h = {"n": i + 1, "text": "(unreadable line)", "kind": "error"}, False, ""
        if not good and ok:
            ok, broken = False, i + 1
        e["verified"] = good and ok
        entries.append(e)
        prev = h
    return json.dumps({"entries": entries[-limit:], "count": len(entries), "chain_ok": ok, "broken_at": broken,
                       "head": prev, "file": "browser localStorage (qcs.web.activity)"})
