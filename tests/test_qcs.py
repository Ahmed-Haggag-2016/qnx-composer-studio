# SPDX-License-Identifier: Apache-2.0
"""Tests that need neither QNX nor a browser: python3 -m unittest discover tests"""
import json
import math
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "host"))
from composer import codegen, importer, model as M, rta, secpol, validate as V  # noqa: E402

TEMPLATES = sorted((ROOT / "templates").glob("*.json"))


def tpl(name):
    return M.normalize(json.loads((ROOT / "templates" / f"{name}.json").read_text())["model"])


class RtaParity(unittest.TestCase):
    def test_python_matches_the_studio(self):
        """rta.py gives the same bound as rta.js on 300 models (fixture recorded from the browser)."""
        cases = json.loads((ROOT / "tests" / "rta_cases.json").read_text())
        for i, case in enumerate(cases):
            got = rta.analyse(case["model"])
            for name, want in case["expect"].items():
                v = got[name]
                g = None if v is None else ("INF" if math.isinf(v["bound"]) else v["bound"])
                self.assertEqual(g, want, f"case {i}, {name}")


class Examples(unittest.TestCase):
    def test_lessons(self):
        """Each example shows its lesson: the broken ones aren't proven, the fixed ones are."""
        def proven(m):
            r = rta.analyse(m)
            return {n: math.isfinite(b["bound"]) and b["bound"] <= b["D"] for n, b in r.items() if b}
        self.assertTrue(all(proven(tpl("06_vehicle_ecu")).values()))
        self.assertFalse(proven(tpl("03_priority_inversion"))["controller"])
        m = tpl("03_priority_inversion")
        m["components"][1]["server"]["priority_inheritance"] = True
        self.assertTrue(proven(m)["controller"])
        m = tpl("08_mutex_inversion")
        self.assertFalse(proven(m)["control"])
        m["mutexes"][0]["protocol"] = "inherit"
        self.assertTrue(proven(m)["control"])
        self.assertTrue(any(f["rule"] == "deadlock" for f in V.validate(tpl("07_deadlock"))))

    def test_every_example_generates(self):
        for p in TEMPLATES:
            m = M.normalize(json.loads(p.read_text())["model"])
            files = codegen.generate(m)
            for c in m["components"]:
                self.assertIn(f"{c['name']}.cpp", files)
                self.assertIn("apply_tune", files[f"{c['name']}.cpp"])
            self.assertIn("allow user_root_t", files["policy.pol"])


class ExistingProgram(unittest.TestCase):
    def test_start_line_and_no_generated_code(self):
        m = tpl("06_vehicle_ecu")
        raw = json.loads((ROOT / "templates" / "06_vehicle_ecu.json").read_text())["model"]
        raw["components"].append({"name": "camera", "priority": 25, "policy": "RR", "cpus": [1],
                                  "timer": {"period_us": 10000, "work_us": 1000}, "program": {"path": "/usr/bin/camera", "args": "-r 30"}})
        m = M.normalize(raw)
        files = codegen.generate(m)
        self.assertNotIn("camera.cpp", files)
        self.assertNotIn("camera", files["Makefile"].split("BINS")[1].splitlines()[0])
        self.assertIn("on -p 25r -R 0x2 -T qcs_camera_t -u 307:307 /usr/bin/camera -r 30", files["start.sh"])
        self.assertIn("camera", files["stop.sh"])
        self.assertIn("type qcs_camera_t;", files["policy.pol"])
        self.assertTrue(rta.analyse(m)["camera"])  # in the analysis like any component
        bad = json.loads(json.dumps(raw))
        bad["components"][-1]["program"]["args"] = "; rm -rf /"
        self.assertTrue(any(f["rule"] == "program" and f["level"] == "error" for f in V.validate(M.normalize(bad))))


class WorkerPool(unittest.TestCase):
    def test_pool_code_and_analysis(self):
        raw = json.loads((ROOT / "templates" / "02_client_server.json").read_text())["model"]
        raw["components"][1]["server"]["threads"] = 3
        m = M.normalize(raw)
        cpp = codegen.generate(m)["filter.cpp"]
        self.assertIn("static void *worker(void *)", cpp)
        self.assertIn("for (int i = 0; i < 3; ++i)", cpp)
        self.assertIn("MsgReceive(tchid", cpp)
        one = rta.analyse(tpl("02_client_server"))["control"]["bound"]
        pool = rta.analyse(m)["control"]["bound"]
        self.assertLessEqual(pool, one)  # with workers, control never waits behind display's request
        raw["components"][1]["sends"] = [{"to": "display", "kind": "pulse"}]
        self.assertTrue(any(f["rule"] == "pool-sends" for f in V.validate(M.normalize(raw))))


class CLanguage(unittest.TestCase):
    def test_every_example_generates_c(self):
        for p in TEMPLATES:
            raw = json.loads(p.read_text())["model"]
            for c in raw["components"]:
                c["language"] = "c"
                c["code"] = {}
            m = M.normalize(raw)
            files = codegen.generate(m)
            for c in m["components"]:
                if codegen.external(c):
                    continue
                src = files[f"{c['name']}.c"]
                self.assertNotIn(f"{c['name']}.cpp", files)
                self.assertIn('#include "qcs_c.h"', src)
                self.assertIn("qcs_init(QCS_NAME);", src)
                for cxx in ("qcs::", "nullptr", "reinterpret_cast", "static_cast", "std::", "comp.", "{};"):
                    self.assertNotIn(cxx, src, f"{p.name} {c['name']}.c still has {cxx}")
            mk = files["Makefile"]
            self.assertIn("qcc -Vgcc_nto$(CPU)", mk)
            self.assertIn("qcs_c.o", mk)


class Policy(unittest.TestCase):
    def test_merge_removes_recorded_component_rules(self):
        rec = ("type default_rules;\ntype user_root_t;\ntype qcs_brake_t;\n\n# === Rules for type qcs_brake_t ============\n"
               "allow qcs_brake_t self:ability {\n    nonroot\n    mem_phys\n};\n\n# === Rules for type user_root_t ============\n"
               "allow user_root_t self:ability {\n    settypeid:qcs_brake_t\n    fork\n};\n")
        gen = codegen.generate(tpl("06_vehicle_ecu"))["policy.pol"]
        full = secpol.merge(rec, gen, "ecu")
        self.assertNotIn("mem_phys", full)          # the recording's (possibly wrong) rule is gone
        self.assertIn("fork", full)                  # the system's own rules stay
        self.assertEqual(full.count("type qcs_brake_t;"), 1)
        diff = {d["type"]: d for d in secpol.compare(rec, gen)}
        self.assertIn("ability mem_phys", diff["qcs_brake_t"]["missing"])

    def test_servers_get_their_senders_priority(self):
        m = tpl("06_vehicle_ecu")
        top = {c["name"]: codegen.granted_priority(m, c) for c in m["components"]}
        self.assertEqual(top["actuator"], 90)  # brake (90) sends to it
        self.assertEqual(top["adas"], 30)


class Import(unittest.TestCase):
    def test_scan_to_model(self):
        scan = {"cpus": 2, "self": 99, "names": {"srv": {"pid": 2, "chid": 1}}, "procs": [
            {"pid": 1, "name": "procnto", "uid": 0, "mem": 0, "threads": [{"tid": 1, "prio": 0, "low_prio": 0, "policy": 1, "cpu": 0.9, "runmask": 3}],
             "channels": [], "timers": [], "conns": []},
            {"pid": 2, "name": "srv", "uid": 302, "mem": 0, "threads": [{"tid": 1, "prio": 40, "low_prio": 20, "policy": 2, "cpu": 0.01, "runmask": 3}],
             "channels": [{"chid": 1, "flags": 1}], "timers": [], "conns": []},
            {"pid": 3, "name": "ctl", "uid": 301, "mem": 0, "threads": [{"tid": 1, "prio": 50, "low_prio": 50, "policy": 1, "cpu": 0.2, "runmask": 1}],
             "channels": [{"chid": 1, "flags": 10}], "timers": [{"interval_us": 1000.0, "prio": 50, "notify": 4}],
             "conns": [{"pid": 2, "chid": 1, "side": True}, {"pid": 1, "chid": 1, "side": False}]}]}
        cands = {c["name"]: c for c in importer.candidates(scan)}
        self.assertFalse(cands["procnto"]["default"])
        m, notes = importer.to_model(scan, [2, 3])
        by = {c["name"]: c for c in m["components"]}
        self.assertEqual(by["ctl"]["timer"]["period_us"], 1000)
        self.assertEqual(by["ctl"]["timer"]["work_us"], 200)
        self.assertEqual(by["ctl"]["cpus"], [0])
        self.assertEqual(by["ctl"]["policy"], "FIFO")
        self.assertEqual(by["ctl"]["sends"], [{"to": "srv", "kind": "send", "every": 1}])
        self.assertFalse(by["srv"]["server"]["priority_inheritance"])  # _NTO_CHF_FIXED_PRIORITY
        self.assertEqual(by["srv"]["priority"], 20)


class Cli(unittest.TestCase):
    def run_qcs(self, *args):
        return subprocess.run([sys.executable, str(ROOT / "scripts" / "qcs"), *args], capture_output=True, text=True)

    def test_exit_codes(self):
        self.assertEqual(self.run_qcs("check", "06_vehicle_ecu", "--quiet").returncode, 0)
        self.assertEqual(self.run_qcs("check", "05_rate_monotonic", "--quiet").returncode, 1)
        self.assertEqual(self.run_qcs("check", "05_rate_monotonic", "--quiet", "--allow-unproven").returncode, 0)
        self.assertEqual(self.run_qcs("check", "07_deadlock", "--quiet", "--allow-unproven").returncode, 1)
        self.assertEqual(self.run_qcs("check", "no_such_model").returncode, 2)


if __name__ == "__main__":
    unittest.main()
