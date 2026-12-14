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
  GET  /api/job               progress of the last run
  GET  /api/live              qcs_monitor snapshot from the VM
  GET  /api/threads           pidin thread state of the running components

Standard library only. SSH commands are fixed strings plus validated names.
"""
import argparse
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


class Job:
    def __init__(self):
        self.lock = threading.Lock()
        self.state, self.log, self.system, self.names, self.t = "idle", [], None, [], 0.0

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
            self.names = []
            self.log.append(f"stopped {sysn}")
        return {"reply": "stopped"}


JOB = Job()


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
                  "/sim.js": ("sim.js", "text/javascript"), "/runtime.js": ("runtime.js", "text/javascript"),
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
