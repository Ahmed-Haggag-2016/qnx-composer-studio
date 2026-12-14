# Sourced by host scripts: how to reach the QNX VM.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VM_KEY="$ROOT/keys/vm_ed25519"
VM_SSH_OPTS=(-i "$VM_KEY" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
vm_ssh() { ssh "${VM_SSH_OPTS[@]}" -p 2222 root@127.0.0.1 "$@"; }
vm_scp() { scp -O "${VM_SSH_OPTS[@]}" -P 2222 "$@"; }
