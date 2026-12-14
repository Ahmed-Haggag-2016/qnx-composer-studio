#!/bin/bash
# Build the QNX 8.0 x86_64 QEMU image used by QNX Composer Studio.
#   scripts/build_image.sh            develop image (security policy recorded, not enforced)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "${QNX_ENV:-$HOME/qnx800/qnxsdp-env.sh}" >/dev/null
MODE=${1:-develop}
mkdir -p "$ROOT/keys" "$ROOT/vm/$MODE"
[ -f "$ROOT/keys/vm_ed25519" ] || ssh-keygen -t ed25519 -N "" -f "$ROOT/keys/vm_ed25519" -C qcs-vm >/dev/null
cd "$ROOT/vm/$MODE"
mkqnximage --type=qemu --arch=x86_64 --hostname=qcs \
  --ssh-ident="$ROOT/keys/vm_ed25519.pub" --sys-size=512 --data-size=256 \
  --secpol="$MODE" --force --build
