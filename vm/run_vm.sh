#!/bin/bash
# Boot a QNX Composer Studio image headless in QEMU/KVM.
#   vm/run_vm.sh [develop|secure]
# SSH: localhost:2222   qcs_monitor: localhost:8090   serial log: vm/<mode>/serial.log
MODE=${1:-develop}
cd "$(dirname "$0")/$MODE" || exit 1
exec qemu-system-x86_64 -smp 2 -m 1G -enable-kvm -cpu host \
  -drive file=output/disk-qemu,format=raw,if=ide \
  -netdev user,id=n0,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:8090-:8090 \
  -device virtio-net-pci,netdev=n0 \
  -display none -serial file:serial.log -pidfile qemu.pid
