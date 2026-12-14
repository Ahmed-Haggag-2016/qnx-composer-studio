#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Drive the dashboard in headless Chrome (DevTools protocol, stdlib only).

    scripts/browser_check.py shot  <out.png> [tab]              screenshot (tab: demo | lab)
    scripts/browser_check.py run   <out.png> <exp> <option> ... run Lab options in real time, then screenshot
    scripts/browser_check.py eval  <javascript>                 print the result of an expression

Used to test the page and to make the screenshots in docs/img.
"""
import base64
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request

URL = "http://127.0.0.1:8080/"


class WS:
    """Minimal WebSocket client: enough for Chrome's DevTools protocol."""

    def __init__(self, url):
        host, rest = url[len("ws://"):].split("/", 1)
        h, p = host.split(":")
        self.s = socket.create_connection((h, int(p)), timeout=60)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall((f"GET /{rest} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.s.recv(4096)
        self.n = 0

    def _recv_exact(self, n):
        out = b""
        while len(out) < n:
            chunk = self.s.recv(n - len(out))
            if not chunk:
                raise ConnectionError("websocket closed")
            out += chunk
        return out

    def _recv(self):
        data = b""
        while True:
            b0, b1 = self._recv_exact(2)
            ln = b1 & 0x7F
            if ln == 126:
                ln = struct.unpack(">H", self._recv_exact(2))[0]
            elif ln == 127:
                ln = struct.unpack(">Q", self._recv_exact(8))[0]
            data += self._recv_exact(ln)
            if b0 & 0x80:
                return data

    def call(self, method, **params):
        self.n += 1
        msg = json.dumps({"id": self.n, "method": method, "params": params}).encode()
        mask = os.urandom(4)
        hdr = bytes([0x81]) + (bytes([0x80 | len(msg)]) if len(msg) < 126 else
                               bytes([0x80 | 126]) + struct.pack(">H", len(msg)) if len(msg) < 65536 else
                               bytes([0x80 | 127]) + struct.pack(">Q", len(msg)))
        self.s.sendall(hdr + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(msg)))
        while True:
            r = json.loads(self._recv())
            if r.get("id") == self.n:
                if "error" in r:
                    raise RuntimeError(r["error"])
                return r.get("result", {})


def start_chrome():
    profile = tempfile.mkdtemp(prefix="rg-chrome-")
    proc = subprocess.Popen(["google-chrome", "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
                             "--remote-debugging-port=9333", f"--user-data-dir={profile}", "--window-size=1600,1000",
                             "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        try:
            tabs = json.load(urllib.request.urlopen("http://127.0.0.1:9333/json", timeout=1))
            page = next(t for t in tabs if t["type"] == "page")
            return proc, WS(page["webSocketDebuggerUrl"])
        except (OSError, StopIteration, ValueError):
            time.sleep(0.2)
    proc.kill()
    raise SystemExit("chrome did not start")


def js(ws, expr):
    r = ws.call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
    return r.get("result", {}).get("value")


def shot(ws, path):
    data = ws.call("Page.captureScreenshot", format="png")["data"]
    with open(path, "wb") as f:
        f.write(base64.b64decode(data))
    print("wrote", path)


def main(argv):
    proc, ws = start_chrome()
    try:
        ws.call("Emulation.setDeviceMetricsOverride", width=1600, height=1000, deviceScaleFactor=1, mobile=False)
        ws.call("Page.navigate", url=URL)
        time.sleep(3)
        cmd = argv[1]
        if cmd == "eval":
            print(js(ws, argv[2]))
        elif cmd == "shot":
            if len(argv) > 3:
                js(ws, argv[3])  # JavaScript to run first, e.g. showTab('rtabs','qnx')
            time.sleep(3)
            shot(ws, argv[2])
        elif cmd == "run":
            js(ws, "showTab('lab')")
            time.sleep(2)
            for exp_id, opt in zip(argv[3::2], argv[4::2]):
                print("running", exp_id, opt)
                js(ws, f"""(async () => {{ const e = EXPERIMENTS.find(x => x.id === {json.dumps(exp_id)});
                    const card = [...document.querySelectorAll('.exp')][EXPERIMENTS.indexOf(e)];
                    card.scrollIntoView(); await runOption(e, {int(opt)}, card); }})()""")
                print("  ", js(ws, f"JSON.stringify(EXPERIMENTS.find(x => x.id === {json.dumps(exp_id)}).results)"))
            time.sleep(2)
            shot(ws, argv[2])
        else:
            print(__doc__)
    finally:
        proc.kill()


if __name__ == "__main__":
    main(sys.argv)
