#!/bin/bash
# QNX Composer Studio: one command.
#   scripts/start.sh            build the QNX image (first time), boot it, start the Studio
#   scripts/start.sh --no-vm    only the Studio (simulator and code generation work without QNX)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/scripts/vm_env.sh"
if [ "${1:-}" != "--no-vm" ]; then
    if [ ! -f "$ROOT/vm/develop/output/disk-qemu" ]; then
        echo "==> Building the QNX 8.0 QEMU image (first run, about a minute)"
        "$ROOT/scripts/build_image.sh" develop > "$ROOT/vm/build.log" 2>&1 || { echo "image build failed: see vm/build.log"; exit 1; }
    fi
    if ! vm_ssh -o ConnectTimeout=2 true </dev/null 2>/dev/null; then
        echo "==> Booting QNX in QEMU"
        : > "$ROOT/vm/develop/serial.log"
        # setsid: QEMU keeps running if this terminal (or the desktop session) closes
        setsid nohup "$ROOT/vm/run_vm.sh" develop > "$ROOT/vm/develop/run.log" 2>&1 < /dev/null &
        for i in $(seq 1 60); do vm_ssh -o ConnectTimeout=2 true </dev/null 2>/dev/null && break; sleep 2; done
        vm_ssh true </dev/null || { echo "QNX did not come up: see vm/develop/serial.log"; exit 1; }
    fi
    echo "==> QNX is up (ssh -p 2222 root@127.0.0.1 with keys/vm_ed25519)"
fi
echo "==> QNX Composer Studio: http://127.0.0.1:8080   (Ctrl+C to stop)"
( sleep 1; xdg-open http://127.0.0.1:8080 >/dev/null 2>&1 || true ) &
exec python3 "$ROOT/host/studio.py"
