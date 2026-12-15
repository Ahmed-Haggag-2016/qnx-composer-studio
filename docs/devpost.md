# Devpost submission text

**Name:** QNX Composer Studio
**Category:** Developer Tooling & Host Tools
**Tagline:** Design a QNX system, prove its deadlines, run it on QNX 8.0, and enforce its security policy, from one browser tab.

## Inspiration

QNX gives you everything hard real time needs: fixed-priority scheduling, runmasks, synchronous message passing with priority inheritance, mutex protocols, a security policy per process. Getting the combination right is still build, flash, measure, repeat, and the classic bugs (priority inversion, a server that doesn't inherit, a mutex without a protocol, a loop pinned to the busy CPU) show up late. We wanted a tool that shows the effect of a QNX setting the moment you change it, proves it, and then checks it on the real kernel.

## The problem, concretely

A control loop at priority 50 sends to a driver at priority 5 whose channel has priority inheritance off. On the bench it works; add a media load at priority 10 and the controller never completes a period. Teams find this kind of bug late, on hardware, because each QNX setting is simple but their combination isn't. Composer Studio shows it the moment the setting changes (the controller blocked in the timeline, "no bound: priority inversion" from the analysis), proposes the fix (inheritance on), and confirms both versions on QNX 8.0 (never finishes → 0.92 ms worst case). The same goes for mutex protocols (7.9 ms with misses under `PTHREAD_PRIO_NONE` → 2.0 ms with `PTHREAD_PRIO_INHERIT`, measured), CPU placement and priority order.

## Why QNX

The tool's guarantees rest on what QNX provides: fixed-priority preemptive scheduling where **priority travels with every message and pulse** (so a client's response time can be analysed through its servers); a **microkernel with each component in its own protected process** (spatial isolation per component); a **kernel-enforced security policy per type** (connections, priorities and names limited to the design, verified by probes); **small, measurable kernel costs** (`MsgSend` ≈ 1.1 µs, pulse + context switch ≈ 0.5 µs on QNX 8.0 in QEMU) that a guaranteed bound can include; and **observability without instrumentation** through `/proc`, `ConnectServerInfo` and `tracelogger`.

## Who it's for

- **QNX teams in automotive, robotics, medical and industrial control**, for designing a system before writing it, checking an existing one (import it from the target), and producing the evidence a safety review asks for (requirements traced to bounds, measurements and an enforced policy; a CI gate on every change).
- **Training and universities**: eight examples and a codelab that teach QNX scheduling, message passing, mutex protocols and security by changing one setting and watching the effect, then confirming it on the real kernel.
- **Anyone evaluating QNX**: try it in a minute with only Python (`scripts/start.sh --no-vm`), then run it on QNX 8.0 in QEMU or on a Raspberry Pi 4.

## What it does

- **Configure** a system as components (priority, policy, CPUs, period, work, deadline, channel, inheritance, sends, mutexes, resource manager, CPU load, user, security type, custom C++), with drafts and undo.
- **Simulate** it instantly in the browser with QNX's scheduling rules, and **prove** it: response-time analysis gives a bound that holds for every timing (fuzz-tested against the simulator on 7,400 variants).
- **🪄 Fix it for me:** Audsley's optimal priority assignment, CPU placement and inheritance settings until every deadline is proven.
- **Generate** readable QNX C or C++, per component (every call written out), Makefile, start scripts with `on -T type -u user`, security policy, buildfile; edit any file by hand, compiled live with `q++`.
- **▶ Run on QNX 8.0** with one click and compare measured with predicted; a live view reads the kernel directly (CPU per core, threads, channels with queue depths, timers, connections, mutex waits).
- **⚡ Apply live:** change priority, CPUs, period, work or load in the running processes without a rebuild.
- **📏 Calibrate:** the runtime measures CPU time per period (`CLOCK_THREAD_CPUTIME_ID`, 99th percentile) and the model learns what your code really costs.
- **🔒 Enforce policy:** builds an image whose kernel enforces the generated policy (system rules recorded by `secpolgenerate`), boots it, runs the system and probes it as each component's type and user: 28 of 28 results as the policy says on the vehicle ECU.
- **📼 Trace on QNX**: a tracelogger capture, decoded with traceprinter, drawn under the simulated timeline at the same scale.
- **Worker pools** for servers, generated, simulated, analysed and run on QNX.
- **Existing programs** become components: your binary is started with the component's priority, runmask, user and security type, watched and calibrated like the rest.
- **⏱ Kernel costs**: `qcs_bench` measures MsgSend, pulse and context-switch cost and timer release jitter on the target (and the monitor's own load); the simulator and the bound include them.
- **Requirements traceability**: each component's timing and isolation requirement (your IDs) is traced to its evidence with a status, plus a freedom-from-interference table.
- **⇩ Import** any running QNX processes into a model (68 of 72 fields identical on a round trip).
- **🧾 Evidence report** (HTML/PDF) and a **command line for CI** (`qcs check` fails the build when a deadline isn't proven; JUnit output).
- **A desktop tool:** `scripts/start.sh --app` (or the applications-menu entry) opens it in its own window while QNX boots in the background.
- **Learn:** eight examples, each one QNX lesson, plus a codelab.

- **Activity log:** every change made in the tool (exact fields, old → new) and every QNX action with its result, append-only and SHA-256 hash-chained, shown in its own tab and in the report.

## How we built it

Everything on one PC: QNX SDP 8.0 (QNX Everywhere), an x86_64 image from `mkqnximage` in QEMU/KVM, Python 3 standard library for the host server, plain HTML/JS for the page. The target side is a small runtime header used by the generated code and `qcs_monitor`, which reads `/proc` (`DCMD_PROC_TIDSTATUS`, `DCMD_PROC_CHANNELS`, `DCMD_PROC_TIMERS`, `DCMD_PROC_THREADCTL`, `ConnectServerInfo`) and writes live tuning into each component's shared memory. The analysis exists twice, in JavaScript for the page and in Python for the CLI, and a test checks they agree on 300 recorded models.

## Challenges

- Measuring release times on QNX without drift: two approaches failed after a VM stall before re-anchoring on `timer_gettime` worked.
- The security policy: a recording approves mistakes too, so the component rules are replaced by generated ones, and enforcing them taught us six rules the generator was missing (servers need their senders' priority, the root shell needs `gain_priv`, `signal`, a channel-connect rule…). Each one is now explained in the docs.
- A blocked QNX thread shows the priority of the last message it received, even a disconnect pulse; the monitor and the importer handle that.
- Making the bound safe: fuzzing against the simulator found blocking cases we had missed (a server preempted while serving another client, mutex holders on other CPUs).

## Accomplishments

Every number in the README is measured on QNX 8.0 next to the prediction and the bound. One click goes from a model to an enforced, probed system in about 25 seconds.

## What we learned

Things QNX 8.0 taught us, each now handled by the tool: a thread blocked in `MsgReceive` shows the priority of the last message or pulse it got (even a disconnect pulse); QNX doesn't queue a second timer pulse while one is pending; under an enforced policy a server needs its senders' priority; the root shell needs `gain_priv`, `signal` and a channel-connect rule to manage typed components; component types can't use pipes; our own live monitor at priority 60 was platform load the analysis must count; and stand-in work must burn CPU time, not wall time, to match the analysis.

## What's next

Running the board path on a real Raspberry Pi 4 (it cross-builds today), pools for servers that also send, more trace views (message flows, per-thread), adaptive partitioning when available, and resource-manager paths and mutexes in the importer.

## Built with

QNX SDP 8.0 · QNX Neutrino 8.0 · q++ (GCC 12) · mkqnximage · secpolgenerate · QEMU/KVM · Python 3 · JavaScript · HTML/CSS
