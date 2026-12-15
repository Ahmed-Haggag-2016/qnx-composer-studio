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
  POST /api/enforce {model}   one click: build an image that enforces the generated security
                              policy (system part recorded on the develop image), boot it,
                              run the system there and probe what the policy denies
  POST /api/vm      {mode}    switch the VM to the develop or secure image
  GET  /api/scan              every process on the QNX target (for Import from QNX)
  POST /api/import  {pids, name}  a model from the selected processes, with notes on
                              what was measured and what was guessed
  POST /api/bench             run qcs_bench on the target: MsgSend, pulse and context-switch
                              cost, timer release jitter (for the model's kernel costs)
  POST /api/trace             capture a kernel trace on the target (tracelogger, ~0.4 s, kernel
                              calls and interrupts filtered), decode it with traceprinter on the
                              host: per-component run/ready/blocked segments and per-CPU owners
  GET  /api/activity          the activity log (work/activity.jsonl): every change made in the
                              Studio and every action on QNX, SHA-256 hash-chained; chain check
  POST /api/activity {kind, text, detail, model}  append an entry (the page logs model edits)
  GET  /api/report-info       what the evidence report needs from the host: git commit,
                              compiler, QNX target, image mode, policy probes
  GET  /api/job               progress of the last run
  GET  /api/live              qcs_monitor snapshot from the VM
  GET  /api/threads           pidin thread state of the running components

Standard library only. SSH commands are fixed strings plus validated names.
"""
import argparse
import hashlib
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
from composer import codegen, importer, model as M, secpol, validate as V  # noqa: E402

STATIC = HOST / "static"
TEMPLATES = ROOT / "templates"
WORK = ROOT / "work"
RUNTIME = ROOT / "runtime"
QNX_ENV = os.environ.get("QNX_ENV", str(Path.home() / "qnx800/qnxsdp-env.sh"))
# Where systems run: the QEMU VM by default, or a board (--target, e.g. a Raspberry Pi 4).
TARGET = {"login": "root@127.0.0.1", "host": "127.0.0.1", "port": 2222, "key": str(ROOT / "keys" / "vm_ed25519"),
          "cpu": "x86_64", "vm": True}
SSH, SCP, TGT = [], [], ""


def configure_target(target=None, cpu=None, key=None):
    """target: user@host[:port] of a QNX board reachable over SSH (port 8090 for qcs_monitor)."""
    global SSH, SCP, TGT
    if target:
        login, _, port = target.partition(":") if target.count(":") == 1 else (target, "", "")
        TARGET.update(login=login if "@" in login else "root@" + login, host=login.split("@")[-1], port=int(port or 22),
                      vm=False, key=key or TARGET["key"])
    if cpu:
        TARGET["cpu"] = cpu
    if key:
        TARGET["key"] = key
    opts = ["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"]
    SSH = ["ssh", "-i", TARGET["key"], "-p", str(TARGET["port"])] + opts + ["-o", "ConnectTimeout=5", TARGET["login"]]
    SCP = ["scp", "-O", "-q", "-i", TARGET["key"], "-P", str(TARGET["port"])] + opts
    TGT = TARGET["login"]


def cxx():
    return f"-Vgcc_nto{TARGET['cpu']}_cxx"


configure_target()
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
    fname = f"{name}.c" if f"{name}.c" in files else f"{name}.cpp"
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
        cc = (["qcc", "-Vgcc_ntox86_64", "-std=gnu11"] if fname.endswith(".c") else
              ["q++", "-Vgcc_ntox86_64_cxx", "-std=gnu++20"])
        r = subprocess.run(cc + ["-c", "-O0", "-Wall", "-Wextra",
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
        self.mode, self.probes, self.policy_diff = None, [], []

    def snapshot(self):
        with self.lock:
            return {"state": self.state, "log": self.log[-200:], "system": self.system, "names": self.names,
                    "t": self.t, "mode": self.mode, "probes": self.probes, "policy_diff": self.policy_diff}

    def say(self, line):
        with self.lock:
            self.log.append(line)

    def start(self, raw, what="run"):
        with self.lock:
            if self.state == "running":
                return False
            self.state, self.log, self.t = "running", [], time.time()
        steps = {"run": self._steps, "enforce": self._enforce, "develop": self._to_develop}[what]
        title = {"run": "▶ Run on QNX", "enforce": "🔒 Enforce policy on QNX", "develop": "back to the develop image"}[what]
        sysn = (raw.get("system") or {}).get("name", "") if isinstance(raw, dict) else ""
        ACT.add("qnx", f"{title}{': ' + sysn if sysn else ''}: started", model=raw if what != "develop" else None)
        threading.Thread(target=self._run, args=(raw, steps, title), daemon=True).start()
        return True

    def _run(self, raw, steps, title=""):
        try:
            ok = steps(raw)
            with self.lock:
                self.state = "ok" if ok else "failed"
        except Exception as e:  # report anything unexpected to the page
            self.say(f"error: {e.__class__.__name__}: {e}")
            with self.lock:
                self.state = "failed"
        with self.lock:
            state, log = self.state, list(self.log)
        key = [x.strip() for x in log if x[:2] in ("1/", "2/", "3/", "4/", "5/", "6/") or x.lstrip().startswith(("✗", "⚠"))]
        ACT.add("qnx", f"{title}: {'done' if state == 'ok' else 'FAILED'}", key[-12:],
                model=raw if title != "back to the develop image" else None)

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
        if vm_mode() == "secure":
            enforced = POLICY_OF.read_text().strip() if POLICY_OF.exists() else "?"
            if enforced != sysn:
                self.say(f"✗ the secure image enforces the policy of '{enforced}', which doesn't know this system's "
                         f"types. Use 🔒 Enforce policy for '{sysn}', or go back to the develop image.")
                return False
        out = WORK / sysn
        out.mkdir(parents=True, exist_ok=True)
        for f in out.iterdir():
            if f.is_file() and f.name != "secure.pol":
                f.unlink()
        for name, text in c["files"].items():
            (out / name).write_text(text)
        (out / "qcs_runtime.h").write_text(c["runtime"])
        for f in ("qcs_c.h", "qcs_c.cpp"):  # the C interface, for components in C
            (out / f).write_text((RUNTIME / f).read_text())
        (out / "model.json").write_text(json.dumps(m, indent=2))
        self.say(f"1/4 generated {len(c['files'])} files in work/{sysn}/" +
                 (f" ({', '.join(c['edited'])} edited by hand)" if c["edited"] else ""))

        env = qnx_env()
        if not env:
            self.say(f"QNX environment not found ({QNX_ENV}). Set QNX_ENV.")
            return False
        t0 = time.time()
        r = subprocess.run(["make", "-C", str(out), f"CPU={TARGET['cpu']}", f"-j{os.cpu_count() or 4}"], env=env, capture_output=True,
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
        mon = ROOT / "build" / TARGET["cpu"] / "qcs_monitor"
        if not mon.exists() or mon.stat().st_mtime < (RUNTIME / "qcs_monitor.cpp").stat().st_mtime:
            mon.parent.mkdir(parents=True, exist_ok=True)
            r = subprocess.run(["q++", cxx(), "-std=gnu++20", "-O2", f"-I{RUNTIME}", "-o", str(mon),
                                str(RUNTIME / "qcs_monitor.cpp"), "-lsocket"], env=env, capture_output=True, text=True)
            if r.returncode != 0:
                self.say("✗ qcs_monitor build failed: " + r.stderr[-300:])
                return False
        stop_prev = f"[ -x /data/qcs/{prev}/stop.sh ] && /data/qcs/{prev}/stop.sh; " if prev and NAME_RE.match(prev) else ""
        rc, o = vm(f"{stop_prev}mkdir -p /data/qcs/{sysn}; rm -f /data/qcs/{sysn}/*", timeout=20)
        if rc != 0:
            self.say("✗ can't reach the QNX VM over SSH. Is it running? (vm/run_vm.sh develop)")
            return False
        ext = [x for x in m["components"] if codegen.external(x)]
        files = [str(out / x["name"]) for x in m["components"] if not codegen.external(x)]
        for x in ext:  # existing programs: upload the host file, or use the path already on the target
            if x["program"]["upload"]:
                up = Path(os.path.expanduser(x["program"]["upload"]))
                if not up.is_file():
                    self.say(f"✗ {x['name']}: {up} doesn't exist on this PC")
                    return False
                files.append(str(up))
        files += [str(out / "start.sh"), str(out / "stop.sh")]
        r = subprocess.run(SCP + files + [f"{TGT}:/data/qcs/{sysn}/"], stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=60)
        if r.returncode != 0:
            self.say("✗ copy failed: " + r.stderr[-300:])
            return False
        subprocess.run(SCP + [str(mon), f"{TGT}:/data/qcs/qcs_monitor.new"], stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=60)
        # Replace the monitor only when its binary changed.
        vm("cd /data/qcs; if ! cmp -s qcs_monitor.new qcs_monitor || ! pidin -F '%n' | grep -q qcs_monitor; then "
           "slay -Q qcs_monitor; sleep 1; mv -f qcs_monitor.new qcs_monitor; chmod +x qcs_monitor; "
           "./qcs_monitor </dev/null >/tmp/qcs_monitor.log 2>&1 & fi")
        self.say(f"3/4 copied to /data/qcs/{sysn}/ on the VM")
        rc, o = vm(f"cd /data/qcs/{sysn} && chmod +x * && ./start.sh", timeout=40)
        # Existing programs: the monitor reports them by program name.
        LIVE.call("watch " + ",".join(f"{x['name']}={codegen.program_name(x)}" for x in ext) if ext else "watch ")
        with self.lock:
            self.system, self.names = sysn, names
            self.model, self.edited = json.loads(json.dumps(m)), list(c["edited"])
        self.save()
        for line in o.splitlines():
            if line.strip():
                self.say("   " + re.sub(r"\s{2,}", "  ", line.strip()))
        self.mode = vm_mode()
        self.say("4/4 running. Live values appear in the simulator panel and the QNX tab." +
                 (" The security policy is ENFORCED on this image." if self.mode == "secure" else ""))
        return True

    # ---- enforced security policy -------------------------------------------------
    def _enforce(self, raw):
        if not TARGET["vm"]:
            self.say("✗ 🔒 Enforce builds and boots QEMU images; on a board, merge work/<system>/policy.pol into your "
                     "image's policy and build it with mkqnximage or mkifs (see the technical reference).")
            return False
        c = check(raw)
        m = c["model"]
        if V.has_errors(c["findings"]):
            self.say("Fix the errors in Checks first.")
            return False
        sysn = m["system"]["name"]
        if not NAME_RE.match(sysn):
            self.say("invalid name")
            return False
        mode = vm_mode()
        self.mode = mode
        # 1. The system part of the policy: what the image's own services do, recorded by
        #    secpolgenerate on the develop image (kept, so it also works from the secure one).
        REC.parent.mkdir(parents=True, exist_ok=True)
        if mode == "develop":
            rc, o = vm("cat /dev/secpolgenerate/policy", timeout=30)
            if rc == 0 and "type user_root_t;" in o:
                REC.write_text(o)
                self.say(f"1/6 recorded policy of the develop image: {len(o.splitlines())} lines (secpolgenerate)")
            elif not REC.exists():
                self.say("✗ couldn't read /dev/secpolgenerate/policy from the develop image")
                return False
        elif not REC.exists():
            self.say("✗ no recording yet: switch to the develop image, run a system, then try again")
            return False
        else:
            self.say("1/6 using the recording saved from the develop image")
        recorded = REC.read_text()
        # 2. Merge with the generated rules, compare with what really happened, compile.
        gen = c["files"]["policy.pol"]
        out = WORK / sysn
        out.mkdir(parents=True, exist_ok=True)
        full = secpol.merge(recorded, gen, sysn)
        (out / "secure.pol").write_text(full)
        diff = secpol.compare(recorded, gen)
        with self.lock:
            self.policy_diff = diff
        gaps = [d for d in diff if d["missing"]]
        self.say(f"2/6 policy for '{sysn}': system rules recorded, {len(m['components'])} component types generated "
                 f"→ work/{sysn}/secure.pol")
        for d in diff:
            if not d["recorded"]:
                self.say(f"   {d['type']}: not in the recording (run it on the develop image to compare)")
            for x in d["missing"]:
                self.say(f"   ⚠ {d['type']} used {x} on the develop image, but the generated policy doesn't allow it")
        if not gaps:
            self.say("   generated rules cover everything the components did on the develop image")
        env = qnx_env()
        if not env:
            self.say(f"QNX environment not found ({QNX_ENV}).")
            return False
        # 3. Build the secure image.
        t0 = time.time()
        r = subprocess.run([str(ROOT / "scripts" / "build_image.sh"), "secure", str(out / "secure.pol")], env=env,
                           capture_output=True, text=True, timeout=600)
        if r.returncode != 0:
            errs = [x for x in (r.stdout + r.stderr).splitlines() if not x.startswith("Generating")]
            self.say("✗ the secure image wasn't built:")
            for x in errs[-14:]:
                self.say("   " + x)
            return False
        self.say(f"3/6 built the secure image with mkqnximage --secpol=secure in {time.time() - t0:.0f} s")
        # 4. Boot it.
        self.system, self.names, self.model = None, [], None
        if not switch_vm("secure", self.say, force=True):
            return False
        POLICY_OF.write_text(sysn)  # which system's policy the secure image enforces
        self.mode = "secure"
        self.say("4/6 booted: procnto now enforces the policy")
        # 5. Build, deploy and run the system on it, as usual.
        self.say("5/6 running the system on the secure image:")
        if not self._steps(raw):
            return False
        # 6. Probe the policy.
        return self._probe(m)

    def _probe(self, m):
        env = qnx_env()
        probe = ROOT / "build" / TARGET["cpu"] / "qcs_probe"
        src = RUNTIME / "qcs_probe.cpp"
        if not probe.exists() or probe.stat().st_mtime < src.stat().st_mtime:
            probe.parent.mkdir(parents=True, exist_ok=True)
            r = subprocess.run(["q++", cxx(), "-std=gnu++20", "-O2", "-o", str(probe), str(src)],
                               env=env, capture_output=True, text=True)
            if r.returncode != 0:
                self.say("✗ qcs_probe build failed: " + r.stderr[-300:])
                return False
        subprocess.run(SCP + [str(probe), f"{TGT}:/data/qcs/qcs_probe"], stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=60)
        tests = probe_matrix(m)
        # Output goes to a file: the component types may not use pipes (pipe_t).
        cmd = "cd /data/qcs && chmod +x qcs_probe && " + "; ".join(
            f"on -T {t['type']} -u {t['uid']}:{t['uid']} ./qcs_probe {t['op']} {t['arg']} </dev/null >/tmp/qcs_p 2>&1;"
            f" echo \"#{i} $(cat /tmp/qcs_p)\"" for i, t in enumerate(tests))
        rc, o = vm(cmd, timeout=120)
        got = {}
        for line in o.splitlines():
            mm = re.match(r"#(\d+) (ALLOWED|DENIED)\s*(.*)", line.strip())
            if mm:
                got[int(mm.group(1))] = (mm.group(2), mm.group(3))
        ok = 0
        for i, t in enumerate(tests):
            res, why = got.get(i, ("?", "no answer"))
            t["result"], t["why"], t["ok"] = res, why, res == t["expect"]
            ok += t["ok"]
        with self.lock:
            self.probes = tests
        self.save()
        self.say(f"6/6 probed the policy: {ok} of {len(tests)} results as the policy says")
        for t in tests:
            mark = "✓" if t["ok"] else "✗"
            self.say(f"   {mark} {t['component']}: {t['what']} → {t['result']}{' (' + t['why'] + ')' if t['why'] else ''}"
                     f"{'' if t['ok'] else '  expected ' + t['expect']}")
        return ok == len(tests)

    def _to_develop(self, raw):
        if not TARGET["vm"]:
            self.say("✗ there is no VM to switch: the Studio runs against a board (--target)")
            return False
        self.system, self.names, self.model = None, [], None
        if not switch_vm("develop", self.say):
            return False
        self.mode = "develop"
        with self.lock:
            self.probes, self.policy_diff = [], []
        self.say("back on the develop image: the policy is recorded again, not enforced")
        self.save()
        return True

    # What runs survives a restart of the Studio (work/.running.json).
    def save(self):
        with self.lock:
            d = {"system": self.system, "names": self.names, "model": self.model, "edited": self.edited,
                 "mode": self.mode, "probes": self.probes, "policy_diff": self.policy_diff}
        try:
            WORK.mkdir(exist_ok=True)
            (WORK / ".running.json").write_text(json.dumps(d))
        except OSError:
            pass

    def restore(self):
        try:
            d = json.loads((WORK / ".running.json").read_text())
        except (OSError, ValueError):
            return
        live = live_view()
        alive = {c["name"] for c in live.get("components", []) if c.get("alive")}
        if d.get("names") and set(d["names"]) <= alive:
            self.system, self.names, self.model, self.edited = d["system"], d["names"], d["model"], d.get("edited", [])
            self.mode = vm_mode()
            if self.mode == d.get("mode"):
                self.probes, self.policy_diff = d.get("probes", []), d.get("policy_diff", [])
            self.state = "ok"
            self.log = [f"(Studio restarted: '{self.system}' is still running on QNX)"]

    def stop(self):
        sysn = self.system
        r = LIVE.call("stopall")
        if not r.startswith("ok") and sysn and NAME_RE.match(sysn):
            vm(f"/data/qcs/{sysn}/stop.sh", timeout=20)
        ACT.add("qnx", f"■ Stop: {sysn}")
        with self.lock:
            self.names, self.model = [], None
            self.log.append(f"stopped {sysn}")
        self.save()
        return {"reply": "stopped"}


# ---- activity log: append-only, hash-chained ------------------------------------------
class Activity:
    """work/activity.jsonl: one JSON object per line. Each entry's "hash" is SHA-256 over the
    previous entry's hash and this entry's content, so changing or deleting any line breaks
    the chain from there on (GET /api/activity reports where)."""

    def __init__(self):
        self.lock, self.path, self.last, self.n = threading.Lock(), WORK / "activity.jsonl", "0" * 64, 0
        try:
            for line in self.path.read_text().splitlines():
                e = json.loads(line)
                self.last, self.n = e["hash"], self.n + 1
        except (OSError, ValueError, KeyError):
            pass

    @staticmethod
    def model_sha(raw):
        try:
            return hashlib.sha256(json.dumps(M.normalize(raw), indent=2, ensure_ascii=False).encode()).hexdigest()
        except Exception:  # noqa: BLE001 - a log must never fail the action it records
            return None

    def add(self, kind, text, detail=None, model=None, source="studio"):
        with self.lock:
            e = {"n": self.n + 1, "t": time.strftime("%Y-%m-%d %H:%M:%S"), "kind": str(kind)[:20], "source": source,
                 "text": str(text)[:300], "detail": [str(x)[:300] for x in (detail or [])][:40],
                 "model_sha": self.model_sha(model) if model is not None else None, "prev": self.last}
            e["hash"] = hashlib.sha256((self.last + json.dumps(e, sort_keys=True, ensure_ascii=False)).encode()).hexdigest()
            try:
                WORK.mkdir(exist_ok=True)
                with self.path.open("a") as f:
                    f.write(json.dumps(e, ensure_ascii=False) + "\n")
                self.last, self.n = e["hash"], self.n + 1
            except OSError:
                pass
            return e

    def read(self, limit=1000):
        try:
            lines = self.path.read_text().splitlines()
        except OSError:
            return {"entries": [], "chain_ok": True, "count": 0, "head": self.last}
        prev, ok, broken = "0" * 64, True, None
        entries = []
        for i, line in enumerate(lines):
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
        return {"entries": entries[-limit:], "count": len(entries), "chain_ok": ok, "broken_at": broken,
                "head": prev, "file": str(self.path.relative_to(ROOT))}


ACT = Activity()

JOB = Job()
REC = ROOT / "vm" / "policy" / "recorded.pol"
POLICY_OF = ROOT / "vm" / "secure" / "policy_system"


def vm_mode():
    """'develop' or 'secure' (from the running image), None if unreachable."""
    try:
        rc, o = vm("test -e /dev/secpolgenerate/policy && echo develop || echo secure", timeout=10)
    except subprocess.SubprocessError:
        return None
    o = o.strip().splitlines()
    return o[-1] if rc == 0 and o and o[-1] in ("develop", "secure") else None


def switch_vm(mode, say, force=False):
    """Stop the VM that runs and boot vm/<mode> (same ports). True once SSH answers.
    force: reboot even if that image already runs (it was rebuilt)."""
    if not force and vm_mode() == mode:
        say(f"   the {mode} image is already running")
        return True
    if not (ROOT / "vm" / mode / "output" / "disk-qemu").exists():
        say(f"✗ no {mode} image: scripts/build_image.sh {mode}")
        return False
    for other in ("develop", "secure"):
        pidf = ROOT / "vm" / other / "qemu.pid"
        if pidf.exists():
            try:
                os.kill(int(pidf.read_text().strip()), 15)
            except (ValueError, ProcessLookupError, PermissionError):
                pass
    time.sleep(2)
    log = open(ROOT / "vm" / mode / "run.log", "w")
    subprocess.Popen([str(ROOT / "vm" / "run_vm.sh"), mode], stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                     start_new_session=True)
    say(f"   booting the {mode} image…")
    for _ in range(60):
        time.sleep(2)
        if vm_mode() == mode:
            return True
    say(f"✗ the {mode} image didn't answer on SSH within 2 minutes (see vm/{mode}/serial.log)")
    return False


def probe_matrix(m):
    """What qcs_probe tries for each component, and what the generated policy should answer."""
    comps = m["components"]
    servers = [c["name"] for c in comps if c["server"]["enabled"]]
    tests = []
    for c in comps:
        T, uid, n = M.sec_type(c), c["user"], c["name"]
        targets = {x["to"] for x in c["sends"]}
        for s in servers:
            if s == n:
                continue
            if s in targets:
                tests.append({"component": n, "type": T, "uid": uid, "op": "connect", "arg": s, "expect": "ALLOWED",
                              "what": f"connect to {s} (it sends to it)"})
        others = [s for s in servers if s != n and s not in targets]
        if others:
            tests.append({"component": n, "type": T, "uid": uid, "op": "connect", "arg": others[0], "expect": "DENIED",
                          "what": f"connect to {others[0]} (no send in the model)"})
        top = codegen.granted_priority(m, c)
        tests.append({"component": n, "type": T, "uid": uid, "op": "prio", "arg": str(top), "expect": "ALLOWED",
                      "what": f"priority {top} (granted)"})
        if top < 254:
            hi = max(top + 1, 64)
            tests.append({"component": n, "type": T, "uid": uid, "op": "prio", "arg": str(hi), "expect": "DENIED",
                          "what": f"priority {hi} (above what it's granted)"})
        tests.append({"component": n, "type": T, "uid": uid, "op": "attach", "arg": f"x_{n}"[:24], "expect": "DENIED",
                      "what": f"register the name x_{n} (not its own)"})
    return tests

# What live tuning can change in a running component (see apply_tune() in the
# generated code). Everything else needs Run on QNX (a rebuild).
TUNABLE = {("priority",), ("policy",), ("cpus",), ("timer", "period_us"), ("timer", "work_us"),
           ("timer", "deadline_us"), ("server", "reply_work_us"), ("load", "priority"), ("load", "duty_pct")}
IGNORED = {"label", "description"}  # comments only
MODEL_ONLY = {("timer", "extra_us"), ("server", "extra_us")}  # measured on QNX: nothing to change there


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
        diff = [k for k in set(a) | set(b) if a.get(k) != b.get(k) and k[0] not in IGNORED and k not in MODEL_ONLY]
        live = [k for k in diff if k in TUNABLE]
        # Turning the timer on or off changes the program's structure.
        if ("timer", "period_us") in live and (not a.get(("timer", "period_us")) or not b.get(("timer", "period_us"))):
            live.remove(("timer", "period_us"))  # stays in the rebuild list below
        other = sorted(".".join(k) for k in diff if k not in live)
        if other:
            rebuild.append({"component": n, "fields": other})
        if not live:
            continue
        if codegen.external(x):
            rebuild.append({"component": n, "fields": ["existing program: Run on QNX restarts it with the new settings"]})
            continue
        src = f"{n}.c" if x.get("language") == "c" else f"{n}.cpp"
        if src in edited and "apply_tune" not in m["overrides"].get(src, ""):
            rebuild.append({"component": n, "fields": [f"{src} is edited by hand without apply_tune()"]})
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
    if applied or rebuild:
        ACT.add("qnx", "⚡ Apply live" + (" (auto)" if quiet else ""),
                [f"{x['component']}: {', '.join(x['fields'])} → {'applied (tuning ' + str(x['gen']) + ')' if x['ok'] else x['reply']}" for x in applied] +
                [f"{x['component'] or 'system'}: {', '.join(x['fields'])} needs Run on QNX" for x in rebuild], model=raw)
    return {"ok": all(x["ok"] for x in applied), "applied": applied, "rebuild": rebuild}


class Live:
    """One persistent connection to qcs_monitor (TCP 8090, forwarded by QEMU)."""

    def __init__(self):
        self.lock, self.sock, self.file = threading.Lock(), None, None

    def call(self, cmd, timeout=3):
        with self.lock:
            try:
                s = socket.create_connection((TARGET["host"], 8090), timeout=timeout)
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
                        self.sock = socket.create_connection((TARGET["host"], 8090), timeout=2)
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


def live_view():
    """The monitor's snapshot, with existing programs shown as components (no tick
    statistics: they have no generated runtime, so CPU share and threads only)."""
    d = LIVE.get()
    for x in d.pop("external", []) if isinstance(d, dict) else []:
        th = x.get("threads") or []
        main = th[0] if th else {}
        d.setdefault("components", []).append({
            "name": x["name"], "external": True, "program": x["program"], "pid": x["pid"], "alive": x["alive"],
            "prio": main.get("real_prio", 0), "policy": main.get("policy", 0), "runmask": 0, "period_us": 0,
            "deadline_us": 0, "work_us": 0, "ticks": 0, "misses": 0, "msgs_out": 0, "msgs_in": 0, "pulses_out": 0,
            "pulses_in": 0, "send_errors": 0, "jit_us": 0, "jit_max_us": 0, "jit_win_us": 0, "resp_us": 0,
            "resp_max_us": 0, "lat_us": 0, "lat_max_us": 0, "state": 0, "value": 0, "value_label": "", "age_ms": 0,
            "peer": "", "peers": [], "locks": [], "events": [], "threads": th, "res": x.get("res"),
            "cpu_pct": sum(t.get("cpu_pct", 0) for t in th), "tune_gen": 0, "tune_err": "",
            "exec_us": 0, "exec_max_us": 0, "exec_avg_us": 0, "exec_p99_us": 0, "reqs": 0})
    return d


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


SCAN = {"data": None}


def scan():
    r = LIVE.call("scan", timeout=10)
    try:
        d = json.loads(r)
    except ValueError:
        return {"error": "qcs_monitor not reachable: run any system on QNX once, so the monitor is installed"}
    SCAN["data"] = d
    ACT.add("qnx", f"⇩ Scanned the QNX target: {len(d.get('procs', []))} processes")
    return {"candidates": importer.candidates(d), "cpus": d.get("cpus"), "window_s": d.get("window_s")}


def import_model(body):
    d = SCAN["data"]
    if not d:
        return {"error": "scan first"}
    pids = [int(x) for x in body.get("pids", []) if str(x).isdigit()]
    if not pids:
        return {"error": "select at least one process"}
    model, notes = importer.to_model(d, pids, LIVE.get(), body.get("name") or "imported")
    ACT.add("import", f"⇩ Imported {len(model['components'])} processes as model '{model['system']['name']}'",
            [f"{n['component']}: {'; '.join(n['notes'])}" for n in notes], model=model)
    return {"model": model, "notes": notes}


def bench():
    env = qnx_env()
    if not env:
        return {"error": f"QNX environment not found ({QNX_ENV})"}
    exe, src = ROOT / "build" / TARGET["cpu"] / "qcs_bench", RUNTIME / "qcs_bench.cpp"
    exe.parent.mkdir(parents=True, exist_ok=True)
    if not exe.exists() or exe.stat().st_mtime < src.stat().st_mtime:
        r = subprocess.run(["q++", cxx(), "-std=gnu++20", "-O2", "-o", str(exe), str(src)],
                           env=env, capture_output=True, text=True)
        if r.returncode != 0:
            return {"error": "qcs_bench build failed: " + r.stderr[-300:]}
    r = subprocess.run(SCP + [str(exe), f"{TGT}:/data/qcs/qcs_bench"], stdin=subprocess.DEVNULL,
                       capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        return {"error": "can't reach the QNX VM over SSH"}
    try:
        rc, o = vm("mkdir -p /data/qcs; chmod +x /data/qcs/qcs_bench; /data/qcs/qcs_bench 3000", timeout=60)
        d = json.loads(o.strip().splitlines()[-1])
    except (subprocess.SubprocessError, ValueError, IndexError):
        return {"error": "qcs_bench didn't answer"}
    try:
        rc, u = vm("uname -a", timeout=8)
        d["target"] = u.strip()
    except subprocess.SubprocessError:
        d["target"] = ""
    d["mode"] = vm_mode()
    d["monitor"] = LIVE.get().get("monitor")  # its own CPU per snapshot: platform load
    ACT.add("qnx", "⏱ Measured kernel costs (qcs_bench)",
            [f"{k}: p50 {d[k]['p50']:.2f} µs, p99 {d[k]['p99']:.2f} µs, max {d[k]['max']:.2f} µs" for k in ("msg", "pulse", "jitter")] +
            ([f"qcs_monitor per snapshot: max {d['monitor']['get_cpu_max_us']:.0f} µs"] if d.get("monitor") else []))
    return d


TRACE_RE = re.compile(r"t:0x([0-9a-f]+) CPU:(\d+) THREAD\s+:(TH\w+)\s+pid:(\d+) tid:(\d+)")
TRACE_STATE = {"THRUNNING": "run", "THREADY": "wait", "THSEND": "blocked", "THREPLY": "blocked", "THMUTEX": "blocked"}


def trace():
    env = qnx_env()
    if not env:
        return {"error": f"QNX environment not found ({QNX_ENV})"}
    live = live_view()
    pids = {c["pid"]: c["name"] for c in live.get("components", []) if c.get("alive")}
    if not pids:
        return {"error": "nothing is running: Run on QNX first"}
    try:
        # 20 buffers: about 0.4 s of scheduling events, a few hundred KB (bounded on purpose:
        # an unfiltered trace is tens of MB per second and can starve the target).
        rc, o = vm("rm -f /data/qcs/qcs.kev; tracelogger -n 20 -F 1 -F 2 -f /data/qcs/qcs.kev > /dev/null 2>&1; "
                   "ls /data/qcs/qcs.kev", timeout=30)
    except subprocess.SubprocessError:
        return {"error": "tracelogger didn't finish"}
    kev = WORK / ".trace.kev"
    WORK.mkdir(exist_ok=True)
    r = subprocess.run(SCP + [f"{TGT}:/data/qcs/qcs.kev", str(kev)], stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    if r.returncode != 0 or not kev.exists():
        return {"error": "couldn't copy the trace from the target"}
    r = subprocess.run(["traceprinter", "-f", str(kev)], env=env, capture_output=True, text=True, timeout=60)
    text = r.stdout
    m = re.search(r"TRACE_CYCLES_PER_SEC::\s*(\d+)", text)
    ncpu = int((re.search(r"TRACE_CPU_NUM::\s*(\d+)", text) or [0, 1])[1])
    if not m:
        return {"error": "traceprinter couldn't read the trace"}
    cps = int(m.group(1))
    ev = sorted((int(t, 16), int(cpu), st, int(pid), int(tid)) for t, cpu, st, pid, tid in TRACE_RE.findall(text))
    if not ev:
        return {"error": "no scheduling events in the trace"}
    t0, t1 = ev[0][0], ev[-1][0]
    us = lambda t: (t - t0) * 1e6 / cps
    lanes = {n: [] for n in pids.values()}
    state = {}  # (pid, tid) -> (state, since)
    cpus = [[] for _ in range(max(ncpu, 1))]
    on_cpu = [None] * len(cpus)  # (owner, since)

    def close(key, now):
        st = state.get(key)
        if st and key[0] in pids and key[1] == 1 and st[0] in ("run", "wait", "blocked"):
            lanes[pids[key[0]]].append([round(us(st[1]), 1), round(us(now), 1), st[0]])

    for t, cpu, st, pid, tid in ev:
        key = (pid, tid)
        close(key, t)
        state[key] = (TRACE_STATE.get(st, "idle"), t)
        if st == "THRUNNING" and cpu < len(cpus):
            prev = on_cpu[cpu]
            if prev:
                cpus[cpu].append([round(us(prev[1]), 1), round(us(t), 1), prev[0]])
            owner = pids.get(pid) or (("idle" if tid <= len(cpus) else "procnto") if pid == 1 else "other")
            on_cpu[cpu] = (owner, t)
    for key in list(state):
        close(key, t1)
    for k, prev in enumerate(on_cpu):
        if prev:
            cpus[k].append([round(us(prev[1]), 1), round(us(t1), 1), prev[0]])
    ACT.add("qnx", "📼 Trace on QNX (tracelogger)", [f"{round(us(t1) / 1000)} ms captured, {len(ev)} scheduling events, "
                                                      f"components: {', '.join(sorted(lanes))}"])
    return {"span_us": round(us(t1), 1), "events": len(ev), "lanes": lanes, "cpus": cpus,
            "captured": time.strftime("%H:%M:%S"), "target": TARGET["login"]}


def report_info():
    def run(cmd, **kw):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=10, **kw)
            return (r.stdout + r.stderr).strip()
        except (OSError, subprocess.SubprocessError):
            return ""
    commit = run(["git", "-C", str(ROOT), "rev-parse", "--short", "HEAD"])
    dirty = run(["git", "-C", str(ROOT), "status", "--porcelain"])
    env = qnx_env()
    cc = run(["q++", "-V"], env=env) if env else ""
    cc = next((x.strip().replace("\t", " ") for x in (cc or "").splitlines() if f"gcc_nto{TARGET['cpu']}_cxx" in x), "")
    target, mode = "", None
    if JOB.names:
        try:
            rc, o = vm("uname -a", timeout=8)
            target = o.strip() if rc == 0 else ""
        except subprocess.SubprocessError:
            pass
        mode = JOB.mode
    snap = JOB.snapshot()
    return {"commit": commit + (" (with uncommitted changes)" if dirty else ""), "compiler": cc,
            "host": run(["uname", "-sr"]), "target": target, "mode": mode, "running": snap["system"] if JOB.names else None,
            "probes": snap["probes"] if mode == "secure" else [], "policy_diff": snap["policy_diff"],
            "enforced_for": POLICY_OF.read_text().strip() if POLICY_OF.exists() else None,
            "activity": {k: v for k, v in ACT.read(40).items() if k != "file"}}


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
                  "/sim.js": ("sim.js", "text/javascript"), "/rta.js": ("rta.js", "text/javascript"), "/fix.js": ("fix.js", "text/javascript"), "/runtime.js": ("runtime.js", "text/javascript"),
                  "/report.js": ("report.js", "text/javascript"), "/style.css": ("style.css", "text/css"),
                  "/icon.svg": ("icon.svg", "image/svg+xml")}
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
        if path == "/api/scan":
            return self._send(200, scan())
        if path == "/api/activity":
            return self._send(200, ACT.read())
        if path == "/api/report-info":
            return self._send(200, report_info())
        if path == "/api/job":
            return self._send(200, JOB.snapshot())
        if path == "/api/live":
            return self._send(200, live_view())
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
        if self.path == "/api/activity":
            b = self._body()
            if not b.get("text"):
                return self._send(400, {"error": "text missing"})
            e = ACT.add(b.get("kind", "edit"), b["text"], b.get("detail") or [], b.get("model"), source="page")
            return self._send(200, {"n": e["n"], "hash": e["hash"]})
        if self.path == "/api/trace":
            return self._send(200, trace())
        if self.path == "/api/bench":
            return self._send(200, bench())
        if self.path == "/api/import":
            return self._send(200, import_model(self._body()))
        if self.path == "/api/enforce":
            ok = JOB.start(self._body().get("model") or {}, "enforce")
            return self._send(200, {"reply": "started" if ok else "busy"})
        if self.path == "/api/vm":
            mode = self._body().get("mode")
            if mode != "develop":
                return self._send(200, {"reply": "only 'develop' (use /api/enforce for secure)"})
            ok = JOB.start({}, "develop")
            return self._send(200, {"reply": "started" if ok else "busy"})
        if self.path == "/api/tune":
            b = self._body()
            return self._send(200, tune(b.get("model") or {}, quiet=bool(b.get("auto"))))
        if self.path == "/api/stop":
            return self._send(200, JOB.stop())
        self._send(404, {"error": "not found"})


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--target", help="a QNX board instead of the QEMU VM: user@host[:port] (SSH; qcs_monitor uses TCP 8090)")
    ap.add_argument("--cpu", choices=["x86_64", "aarch64le"], help="target CPU (default x86_64; aarch64le for a Raspberry Pi 4)")
    ap.add_argument("--key", help="SSH private key for --target (default keys/vm_ed25519)")
    a = ap.parse_args()
    configure_target(a.target, a.cpu or ("aarch64le" if a.target else None), a.key)
    if a.target:
        print(f"target: {TARGET['login']} port {TARGET['port']}, {TARGET['cpu']} (enforce and VM switching need the QEMU images)")
    JOB.restore()
    THREADS.start()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    print(f"QNX Composer Studio: http://127.0.0.1:{a.port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
