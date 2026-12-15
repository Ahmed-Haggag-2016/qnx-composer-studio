# QNX Composer Studio

**Design a QNX 8.0 system in C or C++, see every setting's effect instantly, prove its deadlines, run it on real QNX with one click, and enforce its security policy, all from one desktop tool on your PC.**

![QNX Composer Studio: model, instant simulation with a guaranteed bound, and generated QNX code](docs/img/studio.png)

![The running system, live from the QNX kernel: application, message passing, threads, OS resources, hardware](docs/img/runtime.png)

- **Runs on:** any Linux PC with KVM; QNX SDP 8.0 (QNX Everywhere) for the QNX parts; QEMU x86_64 or a QNX board (Raspberry Pi 4 cross-build)
- **Try it without QNX:** `scripts/start.sh --no-vm` (Python 3 only) · **Desktop app:** `scripts/start.sh --app` · **Tutorial:** [docs/codelab.md](docs/codelab.md)
- **License:** Apache-2.0

---

## The big picture

Building a real-time system on QNX means getting a set of interacting decisions right: priorities (above and below 63), FIFO or round-robin, which CPUs each thread may use, which channels inherit their clients' priority, pulses or blocking `MsgSend`, mutex protocols, users and security types. Each decision is a few lines of C. **Their combined effect on timing and isolation is what's hard**, and today teams find out by building, flashing and measuring.

QNX Composer Studio turns that loop around. You describe the system once, and the tool takes it all the way:

```
 Configure ──► See it ──► Prove it ──► Fix it ──► Generate ──► Run on QNX ──► Measure ──► Tune live
     ▲          (instant     (guaranteed   (one       (readable    (one click,     (kernel      (no rebuild)
     │           simulation)  bound)        click)     QNX C++)     q++ + QEMU)     data)           │
     │                                                                                              ▼
     └──── Import a running system ◄──── Report (evidence) ◄──── Enforce + probe the policy ◄──── Calibrate
```

| Without it | With QNX Composer Studio |
|---|---|
| Write scheduling, channel and timer setup by hand, file by file | Fill in a form (or JSON); readable QNX C or C++, Makefile, start scripts, buildfile and security policy are generated, and stay editable by hand |
| Find out about a priority inversion on the bench, under load | The simulator shows it the moment you change the setting; the analysis says it can't be bounded; **Fix it for me** proposes the change |
| "It worked in the lab" | A response-time bound that holds for every timing, including measured QNX kernel costs |
| Hand-written security policy, tested by hoping | The policy is generated, built into an enforcing image, and **attacked by probes** as each component's user and type |
| Gather evidence for a review by hand | One click: requirements traced to bounds, measurements and probe results, every file hashed, every change logged in a hash chain |
| Learn each QNX API separately | See them interact, one setting at a time, in eight examples and a codelab |

## A concrete example

A control loop at priority 50 sends to a driver at priority 5 whose channel has priority inheritance **off** (`_NTO_CHF_FIXED_PRIORITY`). On the bench it works. Add a media load at priority 10 and the driver never runs while the controller waits: the controller never completes a period.

In Composer Studio, load **3 · Priority inversion**: the timeline shows the controller blocked in red, the checks name the cause, the guaranteed bound says *"no bound: priority inversion, driver serves at its own priority 5 and media·load can hold it off"*, and **🪄 Fix it for me** proposes one change: inheritance on. **▶ Run on QNX** confirms both versions on the real kernel (never finishes → 0.92 ms worst case). The same flow catches a mutex without a protocol (7.9 ms and misses with `PTHREAD_PRIO_NONE`, 2.0 ms with `PTHREAD_PRIO_INHERIT`, measured), a loop pinned to the busy CPU, or rate-monotonic priorities in the wrong order.

## Why QNX

The guarantees this tool gives only make sense on a foundation like QNX:

- **Fixed-priority preemptive scheduling with priorities that travel with messages.** A server receiving a `MsgSend` or a pulse runs at its client's priority (unless the channel is `_NTO_CHF_FIXED_PRIORITY`). That single rule is what makes a client's response time analysable through its servers, and it's what the analysis, the simulator and the generated policy model exactly.
- **A microkernel with every component in its own protected process.** A fault in infotainment can't corrupt the brake loop's memory, which is what lets the tool state *spatial* isolation per component.
- **A kernel-enforced security policy per type.** `secpol` lets each component's type connect only where the design says, use only the priorities it needs, and register only its own names, enforced by `procnto` and verified by the tool's probes.
- **Small, measurable kernel costs.** On QNX 8.0 in QEMU, `MsgSend` round trip ≈ 1.1 µs and pulse delivery with a context switch ≈ 0.5 µs (measured by `qcs_bench`). Small and bounded costs are what let a *guaranteed* bound include the kernel.
- **Observability without instrumentation.** `/proc` (`DCMD_PROC_TIDSTATUS`, `DCMD_PROC_CHANNELS`, `DCMD_PROC_TIMERS`), `ConnectServerInfo` and `tracelogger` show every thread, channel, timer, connection and scheduling decision of any process, which is how the tool measures, imports and traces systems it didn't build.

## What it does

### 1. Configure: everything QNX, without the boilerplate
- **Components** with priority, policy, CPUs (runmask), timer period, work and deadline, server channel and priority inheritance, sends (`MsgSend` or pulse, every N periods), resource manager path, CPU load, user, security type, abilities, and custom C++ for every event.
- **Mutexes** shared between components with `PTHREAD_PRIO_INHERIT`, `PTHREAD_PRIO_PROTECT` (ceiling) or `PTHREAD_PRIO_NONE`; **worker pools** for servers; **your own existing programs** as components.
- **C or C++:** **New** asks which; the system has a language for new components (switching it converts every component, custom code included), and each component can still choose its own.
  Per component: the generated code is C++ or C (`<name>.c`, built with `qcc`, using the runtime through `qcs_c.h`); the QNX calls are the same C APIs either way, the custom code is converted when you switch, and the live compile check uses the matching compiler. Mix both in one system.
- Drafts (nothing changes until **Save**), undo/redo and a history, a JSON editor, requirement IDs for traceability.
- **Generated code you can read and edit:** one C or C++ program per component with every QNX call written out, plus Makefile (`CPU=aarch64le` too), `start.sh`/`stop.sh` with `on -T type -u user`, `policy.pol` and a buildfile fragment. Edit any file by hand; custom code is **compiled live with `q++`** as you type, with errors shown under the box they came from.

### 2. See it: instant simulation and visualization
- The **simulator** replays 200 ms of QNX scheduling in 10–30 ms, on every change: who runs, who waits for a CPU, who is blocked in `MsgSend` or on a mutex, CPU load, worst response and misses.
- **📼 Trace on QNX** captures the real scheduling with `tracelogger` and draws it under the simulation at the same scale, so prediction and reality sit side by side.
- The **Runtime (live)** view reads the running system from the kernel every 0.5 s, from the hardware up: per-CPU load and RAM; every kernel resource per component (memory, channels with live queue depths, timers, connections, mutex waits); every thread's priority, inherited priority, state and CPU; a live message-passing graph; and each component's periods, worst response and misses.
- Every panel and layer can be resized, zoomed, collapsed or maximized.

### 3. Prove it, and fix it
- **Guaranteed ≤**: response-time analysis gives each component a bound that holds for every timing, covering preemption, multiple CPUs, runmasks, blocking on servers with and without inheritance, mutex protocols, pulses, CPU load, worker pools and **measured kernel costs**. Fuzz-tested against the simulator on more than 5,600 random variants: never below it.
- **⏱ Kernel costs**: `qcs_bench` measures MsgSend, pulse and context-switch cost and timer release jitter on the target, and the monitor's own load; the simulator and the bound include them.
- **🪄 Fix it for me**: protocol fixes, Audsley's optimal priority assignment and CPU placement until every deadline is proven, shown with the QNX call behind each change; one undo step.
- **Checks** in plain language with the QNX reason: inversion risks, deadlocks, rate-monotonic order, utilisation, ceilings below a user's priority, starving `io-sock` or sshd, priorities above 63 without the ability, and more.

### 4. Run it, measure it, tune it
- **▶ Run on QNX**: generate, build with `q++`, copy, start, in one click; the blue columns show what QNX measured next to the prediction and the bound.
- **⚡ Apply live**: change priority, policy, CPUs, period, work, deadline or load in the running processes, without a rebuild (or automatically on every save).
- **📏 Calibrate from QNX**: the runtime measures the CPU time each period and request really uses (99th percentile); the model learns what your code costs.
- **⇩ Import a running system**: turn any running QNX processes, including ones the Studio didn't build, into a model, with a list of everything it had to guess.

### 5. Secure it
- The **security policy** is generated from the design: each component's type may connect only to the components it sends to, use only the priorities it needs (including its senders' through inheritance), and register only its own names.
- **🔒 Enforce policy on QNX** (about 25 s): takes the system policy `secpolgenerate` recorded on the develop image, replaces everything about the components with the generated rules, builds and boots a secure image, runs the system and **probes** it as each component's user and type. Vehicle ECU: **28 of 28** answers exactly as the policy says. It also warns about anything the components did that the generated rules would deny.

### 6. Prove it to others
- **🧾 Evidence report** (HTML, print to PDF): requirements traced to their evidence with a status, freedom from interference per component (who can preempt it, what it waits for, whether the bound covers it), timing, checks, QNX measurements, the enforced policy and probes, SHA-256 of every file and of the model, and the activity log.
- **Activity log**: every change made in the tool (the exact fields, old → new) and every action on QNX with its result, append-only and **SHA-256 hash-chained**, so a changed or deleted entry is detected; each entry carries the hash of the model at that moment.
- **Command line for CI**: `scripts/qcs check` runs the same checks and the same analysis (a Python port, identical to the Studio's on 300 recorded models), fails the build when a deadline is no longer proven, and writes JUnit; a GitHub workflow is included.

### 7. Flexible and adaptable
- **Any QNX target:** QEMU on your PC, or a board over SSH (`--target user@host --cpu aarch64le`).
- **Any starting point:** a blank system, one of eight examples, your existing binaries, or a system already running on QNX.
- **No lock-in:** models are plain JSON for git; generated files are ordinary C++, Makefile, shell and policy files that drop into your project; edit any of them by hand.
- **Light:** Python 3 standard library on the host, plain HTML/JS in the window; nothing to install beyond the QNX SDP.
- **Learn or ship:** the same tool teaches QNX one concept at a time and produces review evidence for a real system.

## What we learned about QNX (and the tool now handles)

Every one of these came from running on QNX 8.0, and each is now built into the generator, the monitor or the analysis:

1. A thread blocked in `MsgReceive` shows the priority of the **last message or pulse it received**, even a disconnect pulse from a tool that just looked at it. The monitor keeps its connections open, and the importer samples priorities five times and keeps the lowest.
2. QNX **doesn't queue a second timer pulse** while one is pending: after a stall, expiries are counted as overruns, not delivered. The benchmark assigns pulses to expiries by time.
3. Under an enforced policy, a **server needs the priority ability up to its senders' priority**, because inheritance raises it there.
4. The root shell needs **`gain_priv`** to start processes with abilities it doesn't hold, **`signal`** to stop them, and a **channel-connect rule** (not just an ability) to send them a pulse; sshd must be allowed to pass the wider range on.
5. Component types can't use **pipes** (`pipe_t`), so a program started with its output piped fails to load its libraries.
6. The tool's own live view (`qcs_monitor` at priority 60) was **platform load** that could push a 1 ms task at priority 60 past its deadline; the analysis now counts it, and the monitor was made four times cheaper.
7. Busy work measured in **wall time** does less work when preempted; the generated stand-in work now uses `CLOCK_THREAD_CPUTIME_ID`, as the analysis assumes.

## Who it's for

- **QNX teams in automotive, robotics, medical and industrial control**: design before writing, check an existing system by importing it, and produce the evidence a safety review asks for (ISO 26262 / IEC 61508 style: requirements → bounds, measurements, enforced isolation; a CI gate on every change).
- **Training and universities**: eight examples and a codelab teach scheduling, message passing, mutex protocols and security by changing one setting and watching the effect, then confirming it on the real kernel.
- **Anyone evaluating QNX**: try it in a minute with only Python, then run it on QNX 8.0 in QEMU or on a board.

## Proven on QNX: prediction, guarantee, measurement

Measured with `scripts/qnx_check.py` on QNX 8.0 in QEMU/KVM (2 vCPUs). The simulator ignores kernel overheads, caches and interrupts, so QNX is usually a little slower. The point is that the simulator gets the *shape* right instantly, and QNX confirms it in seconds.

| Example | What the simulator predicts | Guaranteed ≤ (analysis) | What QNX measured |
|---|---|---|---|
| 6 · Vehicle ECU, brake (1 ms, priority 90) | worst response 0.22 ms, 0 misses | 0.37 ms | 0.25 ms, 0 misses |
| 6 · Vehicle ECU, steering (2 ms, priority 80) | 0.60 ms, 0 misses | 1.85 ms | 0.53 ms, 0 misses |
| 6 · Vehicle ECU, ADAS (20 ms, priority 30) | 4.64 ms, 0 misses | 8.54 ms | 4.75–5.56 ms, 0 misses |
| 2 · Client/server, control loop (1 ms) | 0.26 ms | 0.37 ms | 0.32 ms |
| 3 · Priority inversion, inheritance OFF | controller never finishes a period | no bound (priority inversion) | controller never finishes a period |
| 3 · Priority inversion, inheritance ON | 0.83 ms | 0.84 ms | 0.92 ms |
| 4 · CPU partitioning, loop shares CPU1 with the batch load | 8.51 ms, 95 misses/s | no bound (overloaded) | 16.5 ms, 111 misses/s |
| 4 · CPU partitioning, loop moved to the free CPU | 0.51 ms | 0.51 ms | 2.55 ms (1.48 ms in other runs) |
| 5 · Rate-monotonic (wrong order), fast task | 6.64 ms, 200 misses/s | no bound (longer than its period) | 7.60 ms, 175 misses/s |
| 5 · Rate-monotonic, after 🪄 Fix (fast 30, slow 10) | 0.61 ms, 0 misses | 0.61 ms | 1.69 ms, 0 misses |
| 8 · Mutex `bus`, PRIO_NONE, control loop | 7.41 ms, 15 misses/s (waits 6.91 ms for the mutex) | no bound | 7.88 ms, 4.4 misses/s (waited 7.37 ms) |
| 8 · Mutex `bus`, PRIO_INHERIT | 1.62 ms, 0 misses | 2.53 ms | 1.97 ms, 0 misses (waited 1.46 ms) |
| 8 · Mutex `bus`, PRIO_PROTECT, ceiling 50 | 1.62 ms, 0 misses | 6.55 ms | 1.51 ms, 0 misses (never waited: 0.01 ms) |

Since the generated stand-in work burns CPU time (not wall time), a preempted period does all its work on QNX too, as in the simulator.

**Known difference:** for round-robin sharing at equal priority (example 4 before the fix), QNX is worse than the simulator (16.5 vs 8.5 ms): the simulator's round-robin bookkeeping is simpler than QNX's. Both agree the loop misses constantly; trust the QNX column for the numbers.

**About the bound:** it is proven for the model (the configured work per period, no kernel costs), so it is never below the simulator: a fuzz test of 7,400 random variants (with mutexes) of the examples found no case where the simulator exceeded it. On real QNX in a VM, kernel costs and VM stalls can add to it (examples 3, 4, 5 and 8 above), so leave margin, and use the measured column as the reference. It is a sufficient test: a red bound means "not proven", not "will miss".

## Try it in a minute (no QNX needed)

Only Python 3 and a browser:

```bash
git clone https://github.com/Ahmed-Haggag-2016/qnx-composer-studio.git && cd qnx-composer-studio
scripts/start.sh --no-vm            # http://127.0.0.1:8080: examples, simulator, analysis, Fix it for me, generated code
scripts/qcs check 05_rate_monotonic # the same analysis on the command line: FAIL, exit 1
```

Everything that runs on QNX (build, deploy, measure, live tuning, enforce, import) needs the QNX SDP, below.

## Quick start

You need QNX SDP 8.0 from QNX Everywhere at `~/qnx800` (set `QNX_ENV` otherwise), `qemu-system-x86_64`, Python 3 and a browser.

```bash
git clone https://github.com/Ahmed-Haggag-2016/qnx-composer-studio.git && cd qnx-composer-studio
scripts/install_desktop.sh   # once: adds "QNX Composer Studio" to your applications menu
scripts/start.sh --app       # the desktop application: its own window; QNX boots in the background
scripts/start.sh             # or the same in your browser: builds the QNX image the first time, boots it, opens http://127.0.0.1:8080
scripts/start.sh --no-vm     # simulator and code generation only, no QNX needed
scripts/qcs check 06_vehicle_ecu   # the same checks and bounds on the command line (CI)
```

Then:
1. Pick an example from **Examples…**, or **New**.
2. Change anything in **Configure** (or **JSON**) and watch the timeline and table update.
3. Read **Checks**.
4. Open **Generated code**, read it, edit it if you like.
5. Press **▶ Run on QNX** and compare the blue measured columns with the prediction. The **QNX (live)** tab shows the build log, `pidin` thread state and component logs.

Generated files are written to `work/<system>/`, ready to copy into your project.

## Run on a Raspberry Pi 4 (or another QNX board)

The same Studio can target a board instead of the QEMU VM. Put a QNX 8.0 image on the board (QNX Everywhere has one for the Raspberry Pi 4), enable SSH for root with your key, and make sure the PC can reach TCP port 8090 on it (for `qcs_monitor`). Then:

```bash
python3 host/studio.py --target root@192.168.1.50 --cpu aarch64le --key ~/.ssh/id_ed25519
```

Everything is cross-built with `q++ -Vgcc_ntoaarch64le_cxx` (components, `qcs_monitor`, `qcs_bench`, `qcs_probe`; checked to build, not yet run on a Pi: we didn't have one) and deployed to `/data/qcs/` on the board. Run, live view, live tuning, calibration, kernel costs and import work the same; 🔒 Enforce builds QEMU images, so on a board you merge `work/<system>/policy.pol` into your image's policy yourself. `--target root@127.0.0.1:2222 --cpu x86_64` treats the VM as a board, which is how the board path was tested.

## Build and run details

| | |
|---|---|
| QNX version | QNX SDP 8.0 (QNX Everywhere, non-commercial) |
| Target | QEMU x86_64 with KVM, 2 vCPUs, image built by `mkqnximage --type=qemu --secpol=develop` |
| Toolchain | `qcc -Vgcc_ntox86_64` (C) and `q++ -Vgcc_ntox86_64_cxx`, `-std=gnu++20` (C++), GCC 12.2 (the generated Makefile takes `CPU=aarch64le` for a Raspberry Pi) |
| Host | Python 3 standard library only; the interface is plain HTML/JS, shown in its own window (`--app`, any Chromium-based browser) or in your browser |

## Where QNX is used (evidence)

| File | QNX features |
|---|---|
| [`host/composer/codegen.py`](host/composer/codegen.py) | Generates QNX C++: `pthread_setschedparam(SCHED_FIFO/RR/OTHER)`, `ThreadCtl(_NTO_TCTL_RUNMASK)`, `ChannelCreate(_NTO_CHF_FIXED_PRIORITY …)`, `dispatch_create_channel` + `name_attach`, `name_open`, `timer_create` + `SIGEV_PULSE_INIT`, `MsgReceive`/`MsgReply`/`MsgError`, `MsgSend`, `MsgSendPulse`, `resmgr_attach` with `iofunc_read_verify`/`iofunc_write_verify`/`resmgr_msgget`; `on -T … -u …` start scripts; secpol rules (`type`, `allow_attach`, `self:ability`, `channel connect`, `priority:0-N`, `settypeid`); mkifs buildfile lines |
| [`host/composer/validate.py`](host/composer/validate.py) | QNX-specific checks: priority 63 limit and the `priority` ability, `io-sock` at 21, priority inheritance and `_NTO_CHF_FIXED_PRIORITY`, `MsgSend` blocking chains and deadlock cycles, runmask validity |
| [`runtime/qcs_runtime.h`](runtime/qcs_runtime.h) | Shared-memory statistics (`shm_open`, seqlock), `ClockCycles()` and `SYSPAGE_ENTRY(qtime)`, release times from `timer_gettime()` |
| [`runtime/qcs_monitor.cpp`](runtime/qcs_monitor.cpp) | Reads `/dev/shmem/qcs_*` objects; per-thread state with `devctl(DCMD_PROC_TIDSTATUS)` on `/proc/<pid>/as`; per-CPU load from procnto's idle threads; RAM from the system page `asinfo` and the size of `/proc`; process and thread counts with `DCMD_PROC_INFO`; serves it over TCP; stops components without SSH |
| [`host/static/runtime.js`](host/static/runtime.js) | The layered live view of the running system |
| [`host/static/sim.js`](host/static/sim.js) | Models QNX scheduling: fixed priorities on several CPUs, runmasks, FIFO and round-robin (4 ms slice), pulse priority, `MsgSend` with and without priority inheritance |
| [`scripts/build_image.sh`](scripts/build_image.sh), [`vm/run_vm.sh`](vm/run_vm.sh) | `mkqnximage` image and headless QEMU |
| [`scripts/qnx_check.py`](scripts/qnx_check.py) | Runs examples on QNX and prints the measured numbers above |
| [`runtime/qcs_bench.cpp`](runtime/qcs_bench.cpp) | Kernel costs on the target: `MsgSend` round trip, `MsgSendPulse` delivery with preemption, timer release jitter from `SIGEV_PULSE_INIT` timers, `ThreadCtl` runmask |
| [`runtime/qcs_probe.cpp`](runtime/qcs_probe.cpp) | Policy probes as a component's type and user: `name_open`, `pthread_setschedparam`, `name_attach` |
| [`host/composer/secpol.py`](host/composer/secpol.py) | Merges a `secpolgenerate` recording with the generated rules; compares what was used with what is granted |
| [`host/composer/importer.py`](host/composer/importer.py) | A model from `qcs_monitor scan`: `DCMD_PROC_TIDSTATUS`, `DCMD_PROC_THREADCTL` (`_NTO_TCTL_RUNMASK_GET_AND_SET`), `DCMD_PROC_CHANNELS`, `DCMD_PROC_TIMERS`, `ConnectServerInfo`, `/dev/name/local` |
| [`host/studio.py`](host/studio.py) | `mkqnximage --secpol=secure --policy`, `tracelogger` + `traceprinter`, `on -p … -R … -T … -u …` for existing programs |

## Repository layout

```
host/studio.py         Studio server (HTTP 8080): check, build, deploy, live data, tuning, enforce, scan, import
host/composer/         model.py (defaults), validate.py (checks), codegen.py (code, scripts, policy),
                       rta.py (analysis for the CLI), secpol.py (policy merge/compare), importer.py (scan → model)
host/static/           the page: app.js (editor, undo, views), sim.js (simulator), rta.js (response-time analysis),
                       fix.js (Fix it for me), report.js (evidence report), runtime.js (Runtime view), style.css
runtime/               target side: qcs_runtime.h (included by generated code), qcs_monitor.cpp, qcs_probe.cpp
templates/             the eight examples
scripts/               qcs (command line), start.sh (--app: desktop window), install_desktop.sh, build_image.sh, qnx_check.py, browser_check.py
tests/                 python3 -m unittest discover tests (no QNX needed)
vm/                    run_vm.sh; images are built into vm/develop and vm/secure (not committed)
docs/                  codelab, technical reference, screenshots
work/                  generated files per system (not committed)
```

## Limitations

- Measurements come from QNX in QEMU/KVM: when the host is busy (or its CPU governor is `powersave`), the VM can stall for 1–4 ms and QNX reports late periods that have nothing to do with the model. Close other heavy apps for clean numbers; on real hardware this goes away.
- The simulator is a model: it ignores kernel overhead, caches, interrupts and the exact QNX round-robin bookkeeping, and doesn't simulate resource-manager traffic; custom code counts only through its measured CPU time (📏 Calibrate). QNX is the reference; the Studio always shows both.
- 🔒 Enforce builds a secure image for **one** system at a time; the system part of its policy is what `secpolgenerate` recorded on this develop image, so services you add to the image must run on the develop image first. Day-to-day runs use the develop image, which records rather than enforces.
- The importer can't see resource-manager paths, mutexes or deadlines, and estimates the work of processes the Studio didn't build from their CPU share (it lists every guess).
- One thread per component, except worker pools for servers (and resource-manager and load threads). A pool server can't also send in this version; other multi-threaded designs are written by hand in the generated file, or run as an existing program.
- x86_64 builds by default; the Makefile also targets `aarch64le`, which we haven't tested on hardware.

## License

Apache-2.0. See [LICENSE](LICENSE).
