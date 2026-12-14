#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""QNX Composer Studio server: http://127.0.0.1:8080

    python3 host/studio.py [--port 8080]

Endpoints
  GET  /                      the Studio page
  GET  /api/templates         list of example models
  GET  /api/template?name=x   one example model
  POST /api/check   {model}   normalised model + findings + generated files (no build)
  POST /api/run     {model}   validate, generate, build with q++, deploy and start on the VM
  POST /api/stop              stop the running system
  POST /api/compile {model, component}
                              compile one component with q++ -fsyntax-only and map each
                              diagnostic to the custom-code box it came from
  POST /api/tune    {model}   apply the live-tunable settings (priority, policy, runmask,
                              period, work, deadline, reply work, load) to the running
                              system without a rebuild; lists what still needs one
  GET  /api/job               progress of the last run
  GET  /api/live              qcs_monitor snapshot from the VM
  GET  /api/threads           pidin thread state of the running components

Standard library only. SSH commands are fixed strings plus validated names.
"""
import argparse
import tempfile
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = Path(__file__).resolve().parent
ROOT = HOST.parent
sys.path.insert(0, str(HOST))
from composer import codegen, model as M, validate as V  # noqa: E402

STATIC = HOST / "static"
TEMPLATES = ROOT / "templates"
WORK = ROOT / "work"
RUNTIME = ROOT / "runtime"
QNX_ENV = os.environ.get("QNX_ENV", str(Path.home() / "qnx800/qnxsdp-env.sh"))
SSH = ["ssh", "-i", str(ROOT / "keys" / "vm_ed25519"), "-p", "2222", "-o", "StrictHostKeyChecking=no",
       "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=5", "root@127.0.0.1"]
SCP = ["scp", "-O", "-q", "-i", str(ROOT / "keys" / "vm_ed25519"), "-P", "2222", "-o", "StrictHostKeyChecking=no",
       "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"]
NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,23}$")


def qnx_env():
    """Environment after sourcing qnxsdp-env.sh (cached)."""
    if not hasattr(qnx_env, "env"):
        out = subprocess.run(["bash", "-c", f"source {QNX_ENV} >/dev/null 2>&1 && env -0"],
                             capture_output=True, timeout=30).stdout
        env = dict(item.split("=", 1) for item in out.decode().split("\0") if "=" in item)
        qnx_env.env = env if "QNX_HOST" in env else None
    return qnx_env.env


def vm(cmd, timeout=20):
    r = subprocess.run(SSH + [cmd], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    return r.returncode, r.stdout + r.stderr


def build_files(m):
    """Generated files with hand edits applied. Returns (files, generated, edited_names)."""
    gen = codegen.generate(m)
    files, edited = dict(gen), []
    for name, text in m["overrides"].items():
        if name in files and text != files[name]:
            files[name] = text
            edited.append(name)
    return files, gen, edited


def check(raw):
    m = M.normalize(raw)
    findings = V.validate(m)
    files, gen, edited = build_files(m)
    return {"model": m, "findings": findings, "files": files, "generated": gen, "edited": edited,
            "runtime": (RUNTIME / "qcs_runtime.h").read_text()}


DIAG_RE = re.compile(r"^(?P<file>[^:\n]+):(?P<line>\d+):(?P<col>\d+): (?P<kind>error|warning|note): (?P<msg>.*)$")
COMPILE_LOCK = threading.Lock()


def bracket_problem(code):
    """First unbalanced (, [ or { in a piece of C++ (skipping strings and comments),
    as (line, message), or None."""
    pairs, opens, stack = {")": "(", "]": "[", "}": "{"}, "([{", []
    i, line, n = 0, 1, len(code)
    while i < n:
        ch = code[i]
        if ch == "\n":
            line += 1
        elif code.startswith("//", i):
            j = code.find("\n", i)
            i = n if j < 0 else j
            continue
        elif code.startswith("/*", i):
            j = code.find("*/", i + 2)
            line += code.count("\n", i, n if j < 0 else j)
            i = n if j < 0 else j + 2
            continue
        elif ch in "\"'":
            j = i + 1
            while j < n and code[j] != ch and code[j] != "\n":
                j += 2 if code[j] == "\\" else 1
            i = j + 1
            continue
        elif ch in opens:
            stack.append((ch, line))
        elif ch in pairs:
            if not stack or stack[-1][0] != pairs[ch]:
                return line, f"'{ch}' without a matching '{pairs[ch]}'"
            stack.pop()
        i += 1
    if stack:
        ch, ln = stack[-1]
        return ln, f"'{ch}' is never closed"
    return None


def compile_component(raw, name):
    """Syntax-check one component's generated file. Diagnostics inside custom code
    carry the hook name and the line number inside that hook."""
    m = M.normalize(raw)
    files, _, edited = build_files(m)
    fname = f"{name}.cpp"
    if fname not in files:
        return {"ok": False, "error": f"no component '{name}'"}
    env = qnx_env()
    if not env:
        return {"ok": False, "error": f"QNX environment not found ({QNX_ENV})"}
    text = files[fname]
    lines = text.splitlines()
    # Where is each hook? (line numbers are 1-based, like the compiler's)
    hooks = []
    for i, ln in enumerate(lines, 1):
        st = ln.strip()
        if st.startswith(codegen.MARK_BEGIN):
            hooks.append({"key": st[len(codegen.MARK_BEGIN):], "begin": i, "indent": len(ln) - len(ln.lstrip())})
        elif st.startswith(codegen.MARK_END) and hooks and "end" not in hooks[-1]:
            hooks[-1]["end"] = i
    t0 = time.time()
    with COMPILE_LOCK, tempfile.TemporaryDirectory(prefix="qcs-") as d:
        src = Path(d) / fname
        src.write_text(text)
        # q++ ignores -fsyntax-only and links anyway, so compile to an object file.
        r = subprocess.run(["q++", "-Vgcc_ntox86_64_cxx", "-std=gnu++20", "-c", "-O0", "-Wall", "-Wextra",
                            "-Wno-unused-function", "-Wno-unused-parameter", f"-I{RUNTIME}", str(src),
                            "-o", str(Path(d) / "out.o")],
                           env=env, capture_output=True, text=True, timeout=30)
    diags = []
    for ln in (r.stdout + r.stderr).splitlines():
        mt = DIAG_RE.match(ln.strip())
        if not mt or not mt["file"].endswith(fname):
            continue
        line, col = int(mt["line"]), int(mt["col"])
        d = {"kind": mt["kind"], "msg": mt["msg"].replace("qcs::", ""), "file_line": line, "hook": None}
        for h in hooks:
            end = h.get("end", 10 ** 9)
            if h["begin"] < line < end:
                d.update(hook=h["key"], line=line - h["begin"], col=max(1, col - h["indent"]))
                break
            # "expected ';' before '}'" is reported on the line after the code: blame its last line.
            if end <= line <= end + 1 and d["kind"] == "error" and "before" in d["msg"]:
                d.update(hook=h["key"], line=end - h["begin"] - 1, col=1, msg=d["msg"] + " (at the end of this code)")
                break
        if d["kind"] != "note" or d["hook"]:
            diags.append(d)
    # An unbalanced bracket in one box makes the compiler complain far away, in
    # generated code. Report it on the box and drop those follow-on errors.
    comp = next((c for c in m["components"] if c["name"] == name), None)
    bad = {k: bracket_problem(v) for k, v in (comp["code"] if comp else {}).items() if v.strip()}
    bad = {k: v for k, v in bad.items() if v}
    if bad and fname not in edited:
        diags = [x for x in diags if x["hook"] in bad and x["kind"] != "error"]
        for k, (ln, msg) in bad.items():
            diags.insert(0, {"kind": "error", "msg": msg, "hook": k, "line": ln, "col": 1, "file_line": 0})
    if r.returncode != 0 and not any(x["kind"] == "error" for x in diags):
        diags.append({"kind": "error", "msg": (r.stdout + r.stderr).strip()[-300:], "file_line": 0, "hook": None})
    return {"ok": r.returncode == 0, "component": name, "diagnostics": diags[:40], "seconds": round(time.time() - t0, 2),
            "edited_by_hand": fname in edited}


class Job:
    def __init__(self):
        self.lock = threading.Lock()
        self.state, self.log, self.system, self.names, self.t = "idle", [], None, [], 0.0
        self.model, self.edited = None, []  # what is running: base for live tuning

    def snapshot(self):
        with self.lock:
            return {"state": self.state, "log": self.log[-200:], "system": self.system, "names": self.names,
                    "t": self.t}

    def say(self, line):
        with self.lock:
            self.log.append(line)

    def start(self, raw):
        with self.lock:
            if self.state == "running":
                return False
            self.state, self.log, self.t = "running", [], time.time()
        threading.Thread(target=self._run, args=(raw,), daemon=True).start()
        return True

    def _run(self, raw):
        try:
            ok = self._steps(raw)
            with self.lock:
                self.state = "ok" if ok else "failed"
        except Exception as e:  # report anything unexpected to the page
            self.say(f"error: {e.__class__.__name__}: {e}")
            with self.lock:
                self.state = "failed"

    def _steps(self, raw):
        c = check(raw)
        m = c["model"]
        if V.has_errors(c["findings"]):
            for f in c["findings"]:
                if f["level"] == "error":
                    self.say(f"✗ {f['component'] or 'system'}: {f['message']}")
            self.say("Fix the errors above first.")
            return False
        names = [x["name"] for x in m["components"]]
        sysn = m["system"]["name"]
        if not all(NAME_RE.match(n) for n in names + [sysn]):
            self.say("invalid name")
            return False
        out = WORK / sysn
        out.mkdir(parents=True, exist_ok=True)
        for f in out.iterdir():
            if f.is_file():
                f.unlink()
        for name, text in c["files"].items():
            (out / name).write_text(text)
        (out / "qcs_runtime.h").write_text(c["runtime"])
        (out / "model.json").write_text(json.dumps(m, indent=2))
        self.say(f"1/4 generated {len(c['files'])} files in work/{sysn}/" +
                 (f" ({', '.join(c['edited'])} edited by hand)" if c["edited"] else ""))

        env = qnx_env()
        if not env:
            self.say(f"QNX environment not found ({QNX_ENV}). Set QNX_ENV.")
            return False
        t0 = time.time()
        r = subprocess.run(["make", "-C", str(out), f"-j{os.cpu_count() or 4}"], env=env, capture_output=True,
                           text=True, timeout=180)
        for line in (r.stdout + r.stderr).splitlines():
            if "error" in line or "warning" in line:
                self.say("   " + line.replace(str(out) + "/", ""))
        if r.returncode != 0:
            self.say("✗ build failed (see the compiler messages above)")
            return False
        self.say(f"2/4 built {len(names)} programs with q++ in {time.time() - t0:.1f} s")

        prev = self.system
        r = LIVE.call("stopall")  # works even when CPU load starves sshd
        if r.startswith("ok"):
            self.say(f"   stopped the previous system through qcs_monitor ({r[3:]} processes)")
            time.sleep(0.3)
        mon = ROOT / "build" / "qcs_monitor"
        if not mon.exists() or mon.stat().st_mtime < (RUNTIME / "qcs_monitor.cpp").stat().st_mtime:
            mon.parent.mkdir(exist_ok=True)
            r = subprocess.run(["q++", "-Vgcc_ntox86_64_cxx", "-std=gnu++20", "-O2", f"-I{RUNTIME}", "-o", str(mon),
                                str(RUNTIME / "qcs_monitor.cpp"), "-lsocket"], env=env, capture_output=True, text=True)
            if r.returncode != 0:
                self.say("✗ qcs_monitor build failed: " + r.stderr[-300:])
                return False
        stop_prev = f"[ -x /data/qcs/{prev}/stop.sh ] && /data/qcs/{prev}/stop.sh; " if prev and NAME_RE.match(prev) else ""
        rc, o = vm(f"{stop_prev}mkdir -p /data/qcs/{sysn}; rm -f /data/qcs/{sysn}/*", timeout=20)
        if rc != 0:
            self.say("✗ can't reach the QNX VM over SSH. Is it running? (vm/run_vm.sh develop)")
            return False
        files = [str(out / n) for n in names] + [str(out / "start.sh"), str(out / "stop.sh")]
        r = subprocess.run(SCP + files + [f"root@127.0.0.1:/data/qcs/{sysn}/"], stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=60)
        if r.returncode != 0:
            self.say("✗ copy failed: " + r.stderr[-300:])
            return False
        subprocess.run(SCP + [str(mon), "root@127.0.0.1:/data/qcs/qcs_monitor.new"], stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=60)
        # Replace the monitor only when its binary changed.
        vm("cd /data/qcs; if ! cmp -s qcs_monitor.new qcs_monitor || ! pidin -F '%n' | grep -q qcs_monitor; then "
           "slay -Q qcs_monitor; sleep 1; mv -f qcs_monitor.new qcs_monitor; chmod +x qcs_monitor; "
           "./qcs_monitor </dev/null >/tmp/qcs_monitor.log 2>&1 & fi")
        self.say(f"3/4 copied to /data/qcs/{sysn}/ on the VM")
        rc, o = vm(f"cd /data/qcs/{sysn} && chmod +x * && ./start.sh", timeout=40)
        with self.lock:
            self.system, self.names = sysn, names
            self.model, self.edited = json.loads(json.dumps(m)), list(c["edited"])
        for line in o.splitlines():
            if line.strip():
                self.say("   " + re.sub(r"\s{2,}", "  ", line.strip()))
        self.say("4/4 running. Live values appear in the simulator panel and the QNX tab.")
        return True

    def stop(self):
        sysn = self.system
        r = LIVE.call("stopall")
        if not r.startswith("ok") and sysn and NAME_RE.match(sysn):
            vm(f"/data/qcs/{sysn}/stop.sh", timeout=20)
        with self.lock:
            self.names, self.model = [], None
            self.log.append(f"stopped {sysn}")
        return {"reply": "stopped"}


JOB = Job()

# What live tuning can change in a running component (see apply_tune() in the
# generated code). Everything else needs Run on QNX (a rebuild).
TUNABLE = {("priority",), ("policy",), ("cpus",), ("timer", "period_us"), ("timer", "work_us"),
           ("timer", "deadline_us"), ("server", "reply_work_us"), ("load", "priority"), ("load", "duty_pct")}
IGNORED = {"label", "description"}  # comments only


def _flat(d, prefix=()):
    for k, v in d.items():
        if isinstance(v, dict) and k != "overrides":
            yield from _flat(v, prefix + (k,))
        else:
            yield prefix + (k,), v


def tune(raw, quiet=False):
    """Apply live-tunable changes to the running system. Returns what was applied and what wasn't."""
    with JOB.lock:
        base, edited, names = JOB.model, JOB.edited, list(JOB.names)
    def fail(msg):
        JOB.say("✗ live tuning: " + msg)
        return {"ok": False, "error": msg}

    if not base or not names:
        return fail("no system is running: use Run on QNX first")
    c = check(raw)
    m = c["model"]
    if V.has_errors(c["findings"]):
        return fail("fix the errors in Checks first")
    if m["system"]["name"] != base["system"]["name"]:
        return fail(f"the running system is '{base['system']['name']}': use Run on QNX for this one")
    old = {x["name"]: x for x in base["components"]}
    new = {x["name"]: x for x in m["components"]}
    rebuild, applied = [], []
    for n in sorted(set(old) ^ set(new)):
        rebuild.append({"component": n, "fields": ["added" if n in new else "removed"]})
    if m["overrides"] != base["overrides"]:
        rebuild.append({"component": None, "fields": ["hand-edited files"]})
    for n, x in new.items():
        if n not in old:
            continue
        a, b = dict(_flat(old[n])), dict(_flat(x))
        diff = [k for k in set(a) | set(b) if a.get(k) != b.get(k) and k[0] not in IGNORED]
        live = [k for k in diff if k in TUNABLE]
        # Turning the timer on or off changes the program's structure.
        if ("timer", "period_us") in live and (not a.get(("timer", "period_us")) or not b.get(("timer", "period_us"))):
            live.remove(("timer", "period_us"))  # stays in the rebuild list below
        other = sorted(".".join(k) for k in diff if k not in live)
        if other:
            rebuild.append({"component": n, "fields": other})
        if not live:
            continue
        if f"{n}.cpp" in edited and "apply_tune" not in m["overrides"].get(f"{n}.cpp", ""):
            rebuild.append({"component": n, "fields": [f"{n}.cpp is edited by hand without apply_tune()"]})
            continue
        t, srv, ld = x["timer"], x["server"], x["load"]
        period = t["period_us"] if old[n]["timer"]["period_us"] and t["period_us"] else old[n]["timer"]["period_us"]
        args = [x["priority"], codegen.POLICY_N.get(x["policy"], 2), codegen._mask(x["cpus"]), period, t["work_us"],
                t["deadline_us"], srv["reply_work_us"], ld["priority"], ld["duty_pct"]]
        cmd = f"tune {n} " + " ".join(str(int(v)) for v in args)
        r = LIVE.call(cmd)
        ok = r.startswith("ok")
        applied.append({"component": n, "fields": sorted(".".join(k) for k in live), "ok": ok,
                        "gen": int(r.split()[1]) if ok else None, "reply": r or "qcs_monitor not reachable"})
        if ok:
            # The running system now has these values: later diffs start from here.
            for k in live:
                d = old[n]
                for part in k[:-1]:
                    d = d[part]
                d[k[-1]] = b[k]
    for x in applied:
        JOB.say(f"⚡ {x['component']}: {', '.join(x['fields'])} applied live (tuning {x['gen']})" if x["ok"]
                else f"✗ {x['component']}: live tuning failed: {x['reply']}")
    for x in rebuild:
        JOB.say(f"… {x['component'] or 'system'}: {', '.join(x['fields'])}: needs Run on QNX (rebuild)")
    if not applied and not rebuild and not quiet:
        JOB.say("⚡ nothing to change: QNX already runs these settings")
    return {"ok": all(x["ok"] for x in applied), "applied": applied, "rebuild": rebuild}


class Live:
    """One persistent connection to qcs_monitor (TCP 8090, forwarded by QEMU)."""

    def __init__(self):
        self.lock, self.sock, self.file = threading.Lock(), None, None

    def call(self, cmd):
        with self.lock:
            try:
                s = socket.create_connection(("127.0.0.1", 8090), timeout=3)
                s.sendall(cmd.encode() + b"\n")
                r = s.makefile("r").readline().strip()
                s.close()
                return r
            except OSError:
                return ""

    def get(self):
        with self.lock:
            for attempt in range(2):
                try:
                    if not self.sock:
                        self.sock = socket.create_connection(("127.0.0.1", 8090), timeout=2)
                        self.file = self.sock.makefile("r")
                    self.sock.sendall(b"get\n")
                    line = self.file.readline()
                    if not line:
                        raise ConnectionError
                    return json.loads(line)
                except (OSError, ValueError):
                    self.sock = None
            return {"error": "qcs_monitor not reachable (run a system first)"}


LIVE = Live()


class Threads(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.rows, self.t, self.error = [], 0.0, ""

    def run(self):
        while True:
            names = [n for n in JOB.names if NAME_RE.match(n)]
            if names:
                cmd = "; ".join(f'echo "## {n}"; pidin -p {n} -F "%a %b %p %J %l %i"' for n in names)
                try:
                    rc, o = vm(cmd, timeout=8)
                    rows, proc = [], None
                    for line in o.splitlines():
                        if line.startswith("## "):
                            proc = line[3:].strip()
                            continue
                        p = line.split()
                        if proc and len(p) >= 5 and p[0].isdigit() and p[1].isdigit():
                            pr = p[2]
                            rows.append({"proc": proc, "pid": int(p[0]), "tid": int(p[1]),
                                         "prio": int(pr[:-1]) if pr[:-1].isdigit() else pr, "policy": pr[-1:],
                                         "state": p[3], "cpu": p[4], "runmask": ""})
                        elif rows and line.strip().startswith("Runmask"):
                            rows[-1]["runmask"] = line.split(":")[-1].strip()
                    if rows:
                        self.rows, self.t, self.error = rows, time.time(), ""
                except (subprocess.SubprocessError, OSError) as e:
                    self.error = f"pidin over SSH timed out ({e.__class__.__name__})"
            else:
                self.rows = []
            time.sleep(1.5)


THREADS = Threads()


def templates():
    out = []
    for f in sorted(TEMPLATES.glob("*.json")):
        try:
            d = json.loads(f.read_text())
            out.append({"id": f.stem, "title": d.get("title", f.stem), "summary": d.get("summary", "")})
        except ValueError:
            pass
    return out


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = min(int(self.headers.get("Content-Length", 0)), 2_000_000)
        try:
            b = json.loads(self.rfile.read(n) or b"{}")
            return b if isinstance(b, dict) else {}
        except ValueError:
            return {}

    def do_GET(self):
        path, _, query = self.path.partition("?")
        static = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
                  "/sim.js": ("sim.js", "text/javascript"), "/rta.js": ("rta.js", "text/javascript"), "/runtime.js": ("runtime.js", "text/javascript"),
                  "/style.css": ("style.css", "text/css")}
        if path in static:
            f, t = static[path]
            return self._send(200, (STATIC / f).read_bytes(), t + "; charset=utf-8")
        if path == "/api/templates":
            return self._send(200, templates())
        if path == "/api/template":
            name = query.partition("=")[2]
            f = TEMPLATES / f"{name}.json"
            if re.fullmatch(r"[a-z0-9_-]+", name) and f.exists():
                return self._send(200, json.loads(f.read_text()))
            return self._send(404, {"error": "no such template"})
        if path == "/api/job":
            return self._send(200, JOB.snapshot())
        if path == "/api/live":
            return self._send(200, LIVE.get())
        if path == "/api/threads":
            return self._send(200, {"rows": THREADS.rows, "error": THREADS.error,
                                    "age_s": round(time.time() - THREADS.t, 1) if THREADS.t else None})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/api/check":
            return self._send(200, check(self._body().get("model") or {}))
        if self.path == "/api/run":
            ok = JOB.start(self._body().get("model") or {})
            return self._send(200, {"reply": "started" if ok else "busy"})
        if self.path == "/api/compile":
            b = self._body()
            name = str(b.get("component", ""))
            if not NAME_RE.match(name):
                return self._send(200, {"ok": False, "error": "invalid component name"})
            return self._send(200, compile_component(b.get("model") or {}, name))
        if self.path == "/api/tune":
            b = self._body()
            return self._send(200, tune(b.get("model") or {}, quiet=bool(b.get("auto"))))
        if self.path == "/api/stop":
            return self._send(200, JOB.stop())
        self._send(404, {"error": "not found"})


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8080)
    a = ap.parse_args()
    THREADS.start()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    print(f"QNX Composer Studio: http://127.0.0.1:{a.port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
