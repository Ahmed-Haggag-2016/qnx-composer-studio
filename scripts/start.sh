#!/bin/bash
# QNX Composer Studio: one command.
#   scripts/start.sh            build the QNX image (first time), boot it, start the Studio in your browser
#   scripts/start.sh --app      the same as a desktop application: its own window (no address bar or tabs);
#                               QNX boots in the background; closing the window stops the Studio
#   scripts/start.sh --no-vm    only the Studio (simulator, analysis and code generation work without QNX)
# --app and --no-vm can be combined. scripts/install_desktop.sh adds it to your applications menu.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/scripts/vm_env.sh"
APP=0 VM=1
for a in "$@"; do
    case "$a" in
        --app) APP=1 ;;
        --no-vm) VM=0 ;;
        *) echo "usage: scripts/start.sh [--app] [--no-vm]"; exit 2 ;;
    esac
done
URL=http://127.0.0.1:8080
mkdir -p "$ROOT/work"

boot_vm() {
    if [ ! -f "$ROOT/vm/develop/output/disk-qemu" ]; then
        echo "==> Building the QNX 8.0 QEMU image (first run, about a minute)"
        "$ROOT/scripts/build_image.sh" develop > "$ROOT/vm/build.log" 2>&1 || { echo "image build failed: see vm/build.log"; return 1; }
    fi
    if ! vm_ssh -o ConnectTimeout=2 true </dev/null 2>/dev/null; then
        echo "==> Booting QNX in QEMU"
        : > "$ROOT/vm/develop/serial.log"
        # setsid: QEMU keeps running if this terminal (or the desktop session) closes
        setsid nohup "$ROOT/vm/run_vm.sh" develop > "$ROOT/vm/develop/run.log" 2>&1 < /dev/null &
        for _ in $(seq 1 60); do vm_ssh -o ConnectTimeout=2 true </dev/null 2>/dev/null && break; sleep 2; done
        vm_ssh true </dev/null || { echo "QNX did not come up: see vm/develop/serial.log"; return 1; }
    fi
    echo "==> QNX is up (ssh -p 2222 root@127.0.0.1 with keys/vm_ed25519)"
}

studio_up() { python3 -c "import urllib.request; urllib.request.urlopen('$URL/api/job', timeout=1)" 2>/dev/null; }

if [ "$APP" = 0 ]; then
    [ "$VM" = 1 ] && { boot_vm || exit 1; }
    echo "==> QNX Composer Studio: $URL   (Ctrl+C to stop)"
    ( sleep 1; xdg-open "$URL" >/dev/null 2>&1 || true ) &
    exec python3 "$ROOT/host/studio.py"
fi

# ---- desktop application -----------------------------------------------------------
# QNX boots in the background: the Studio works at once (simulator, analysis, code) and
# shows "QNX: not running" until the VM answers.
[ "$VM" = 1 ] && { boot_vm > "$ROOT/vm/boot.log" 2>&1 & }
SERVER=""
if ! studio_up; then
    python3 "$ROOT/host/studio.py" > "$ROOT/work/studio.log" 2>&1 &
    SERVER=$!
    for _ in $(seq 1 50); do studio_up && break; sleep 0.2; done
fi
BROWSER=""
for b in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge brave-browser; do
    command -v "$b" >/dev/null && { BROWSER="$b"; break; }
done
if [ -n "$BROWSER" ]; then
    # Its own profile, so this is a separate window process we can wait for.
    "$BROWSER" --app="$URL" --class=QNXComposerStudio --user-data-dir="$HOME/.config/qnx-composer-studio/window" \
        --window-size=1600,1000 --no-first-run --no-default-browser-check >/dev/null 2>&1 || true
else
    echo "No Chromium-based browser found: opening $URL in your default browser (Ctrl+C here to stop)."
    xdg-open "$URL" >/dev/null 2>&1 || true
    [ -n "$SERVER" ] && wait "$SERVER"
fi
# Window closed: stop the Studio we started (QNX keeps running, so it opens fast next time).
[ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null || true
