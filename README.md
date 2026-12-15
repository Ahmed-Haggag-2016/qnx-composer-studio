# QNX Composer Studio

**Configure a QNX 8.0 system in a browser, see what every setting does in an instant simulator, get readable QNX C++ and configuration files you can edit by hand, and run them on a real QNX 8.0 target with one click.**

![QNX Composer Studio](docs/img/studio.png)

![Runtime view: application, message passing, threads, OS and hardware, live from QNX](docs/img/runtime.png)

- **Category:** Developer Tooling & Host Tools
- **Runs on:** QNX SDP 8.0 (QNX Everywhere), QEMU x86_64 target, any Linux PC with KVM
- **Hands-on tutorial:** [docs/codelab.md](docs/codelab.md) (about 45 minutes)

---

## The problem

QNX's power is in its configuration: priorities above and below 63, FIFO vs round-robin, CPU runmasks, channels and priority inheritance, pulses vs blocking `MsgSend`, timers that deliver pulses, resource managers, user IDs and security types. Each one is a few lines of C, but their combined effect on timing is hard to predict, and a wrong combination (a priority inversion, a blocking dependency on a low-priority server, a load that starves the network stack) usually shows up late, on hardware.

Teams today write these settings by hand, then build, flash and measure to find out what they did. People learning QNX read about each API separately and rarely see two of them interact.

## What Composer Studio does

| Step | What you get |
|---|---|
| **Configure** | Edits are held in a draft until you press **Save** (or **Add to system** for a new component), so the system doesn't change while you type; **Preview** simulates a draft without saving it, **Cancel** drops it. Components have a free-text name ("Body Control") and a derived code name (`body_control`) for the process, channel and files. A form for each component: priority, policy, runmask, timer period, work per period, deadline, server channel, priority inheritance, sends (MsgSend or pulse), resource manager path, CPU load threads, user, security type, abilities and custom C++ for each event. Or edit the whole model as JSON by hand. |
| **See it at once** | An in-browser scheduling simulator reruns on every change (about 20 ms for 200 ms of system time). It draws a timeline of when each component runs, waits for a CPU or is blocked in `MsgSend`, the load on each CPU, and predicted worst-case response times and deadline misses. |
| **Guaranteed bound** | Next to the simulated worst case, a **guaranteed ≤** column from response-time analysis: an upper bound on each component's response that holds for *every* timing, not just the 200 ms simulated, covering preemption, multiple CPUs and runmasks, blocking on servers, priority inheritance on or off, pulses and load threads. Green means the deadline is proven; red **no bound** explains why on hover ("priority inversion: driver serves the request at its own priority 5 (no inheritance), and media·load (priority 10, 100% CPU) can hold it off"). |
| **Live compile check** | Custom C++ in the form, and hand edits in the Generated code panel, are compiled with the real QNX compiler (`q++` for x86_64) about 0.7 s after you stop typing, without saving or building. Errors and warnings appear under the box they came from, with the line and column *inside that box* (the generator marks each box's code with `// >>> custom code: <box>` comments). Unbalanced brackets are reported on the box instead of as confusing errors further down. |
| **Checks** | Plain-language findings with the QNX reason: priority inversion risk, blocking on a lower-priority server, cycles of `MsgSend` (deadlock), rate-monotonic order, CPU utilisation against the rate-monotonic bound, load at or above `io-sock`'s priority (21), safety components at or below 63, root components, missing channels. |
| **Generated code** | One commented C++ program per component with every QNX call written out (`pthread_setschedparam`, `ThreadCtl(_NTO_TCTL_RUNMASK)`, `ChannelCreate`/`name_attach`, `timer_create` + `SIGEV_PULSE_INIT`, `MsgSend`/`MsgReply`/`MsgSendPulse`, `resmgr_attach` + `iofunc_*`), plus a Makefile, start/stop scripts (`on -T <type> -u <uid>`), security-policy rules and a buildfile fragment. **Every file is editable in the Studio**; the build then uses your version. |
| **Run on QNX** | Generates, builds with `q++`, copies to the QNX VM and starts the system. A small monitor on the target reports real response times, deadline misses and `MsgSend` round trips, shown next to the simulator's prediction, plus the live `pidin` thread state and each component's log. |
| **📏 Calibrate from QNX** | The runtime measures the CPU time each period and each request really uses (`CLOCK_THREAD_CPUTIME_ID`, with a 99th percentile from a histogram so a rare VM stall doesn't dominate). While a system runs, the Studio warns "⚠ QNX uses more CPU than modelled" and **Calibrate** sets each component's *measured extra* (custom code, kernel calls: measured − configured work − mutex holds), shown with the guaranteed bound before and after; one undo step. The simulator, analysis and checks count it, the generated stand-in work doesn't, so calibrating again gives the same result. Example: 300 µs of real control code in `on_tick` → measured 468 µs per period → extra 320 µs. |
| **🪄 Fix it for me** | When the analysis can't prove every deadline, one button searches for settings that make it provable, least invasive first: priority inheritance on a server or `PTHREAD_PRIO_INHERIT` on a mutex where that helps, then **Audsley's optimal priority assignment** (reusing the system's existing priority levels, so no new privileged priorities appear), then CPU placement. It shows each change with the QNX call behind it and the bounds before and after; **Preview** simulates it, **Apply** is one undo step. On the examples (about 1 ms each): rate-monotonic 1 → 3 of 3 proven (swap fast/slow), priority inversion 0 → 1 (inheritance on), CPU partitioning 0 → 1 (loop to CPU0), mutex 0 → 2 (PRIO_INHERIT, logger to CPU1); a deadlock is reported as not fixable by settings. QNX confirmed the fixed systems: 0 misses. |
| **Apply live** | While a system runs, **⚡ Apply live** (or **auto**, on every save) changes priority, policy, CPUs, period, work, deadline, work per request and CPU load in the running QNX processes, without a rebuild: `qcs_monitor` writes the settings into the component's shared memory and pulses its channel, and the component's generated `apply_tune()` calls `pthread_setschedparam`, `ThreadCtl(_NTO_TCTL_RUNMASK)` and re-creates its timer. Structural changes are listed as needing **Run on QNX**. Example: brake moved under the infotainment load went from 0 to about 80 misses/s and back, live. |
| **🔒 Enforce policy** | One click in the QNX tab (about 25 s): takes the image's own system policy as recorded by `secpolgenerate` on the develop image, removes everything it recorded about the components (a recording approves mistakes too), adds the policy generated from the model, builds an image with `mkqnximage --secpol=secure`, boots it, runs the system there and then **proves the policy** with `qcs_probe`, run as each component's type and user: connect to the servers it sends to (allowed) and one it doesn't (denied), its granted priority (allowed) and one above (denied), registering a name that isn't its own (denied). Vehicle ECU: 28 of 28 results as the policy says, with the system, the live view and live tuning still working. Before building, it compares the recording with the generated rules and warns about anything the components did that the rules would deny. **Back to develop image** returns to recording mode. |
| **📼 Trace on QNX** | One button captures about 0.4 s of real scheduling with QNX's own `tracelogger` (kernel calls and interrupts filtered, bounded to 20 buffers so it can't flood the target), decodes it with the SDP's `traceprinter` on the host and draws it under the simulated timeline at the same scale and zoom, aligned on the first period: each component's main thread running, ready or blocked, and who ran on each CPU (kernel work in grey). Differences jump out, e.g. the ECU's ADAS task migrating to CPU0 and queueing behind brake and steering on QNX. |
| **Worker pools** | A server can have several worker threads (`server.threads`): the generated code starts them on the named channel (each request then runs in a worker at its client's priority) and keeps the main thread's timer on a private channel; the simulator spreads requests over the workers, and the analysis lets a client skip the wait when a worker is free. On QNX: filter with 3 workers served 10,578 requests from three clients (p99 316 µs), workers seen at 55/60/55 by inheritance, 0 misses. |
| **Existing programs** | A component can be *your* binary instead of generated code: a path on the target or a file on this PC to upload. `start.sh` runs it with the component's priority, policy, runmask, user and security type (`on -p 25r -R 0x2 -T qcs_camera_t -u 307:307 ./camera`); the monitor finds it by name, so it appears in the live view and the kernel-resources table; 📏 Calibrate sets its work from the CPU share it really uses (a test program burning 1 ms every 10 ms: measured 10.0 %, calibrated 100 → 1000 µs). It is in the simulation, the analysis, Fix it for me, the policy and its probes like any other component. |
| **⏱ Kernel costs** | `qcs_bench` measures on the target, above every application priority, what the model would otherwise assume: the MsgSend round trip (about 1.1 µs here), pulse delivery with preemption and context switch (about 0.5 µs), and timer release jitter (fitted against a straight line, so clock drift doesn't count: tens of µs typical, hundreds in a busy VM). It also reports `qcs_monitor`'s own CPU per snapshot (0.3–0.5 ms at priority 60), which the model then includes as *platform load*. With these in the model (p99 or worst case), the simulator and the bound include the platform: in our runs every finite bound held on QNX except once, when a VM stall exceeded the measured p99, and the analysis correctly reported "no bound" where the monitor's priority-60 bursts really can push a 1 ms task at priority 60 past its deadline. |
| **⇩ Import from QNX** | Turns a *running* system into a model, including processes the Studio didn't build. `qcs_monitor scan` reads every process from the kernel (threads with priority sampled 5 times, policy, runmask via `DCMD_PROC_THREADCTL`, CPU share over 1 s, channels and their flags, timers with interval and pulse priority, connections via `ConnectServerInfo`, and who owns each `/dev/name/local` name). You tick the processes; the Studio infers each component (period from its pulse timer, work from CPU per period, server and inheritance from its named channel and `_NTO_CHF_FIXED_PRIORITY`, sends from connections, CPU load from busy threads) and lists everything it had to guess. Round trip on the Vehicle ECU: 68 of 72 fields identical, the rest are measured work times (160 vs 150 µs: real overhead). Then simulate it, check it, prove it, fix it, enforce its policy. |
| **🧾 Evidence report** | One self-contained HTML file per system (print it to PDF): a verdict summary (deadlines proven, check results, misses measured on QNX, policy probes), the timing table (simulated, guaranteed with its breakdown, measured, CPU per period), what the analysis assumes and doesn't cover, the simulated timeline, the model, every check with its reason, the QNX measurements with kernel resources, the enforced policy with the probe results and the recorded-vs-generated comparison, and the SHA-256 of every generated file and of the model, tied to the git commit, compiler and QNX target. Every component carries a **timing and an isolation requirement** (your IDs, e.g. `REQ-BRAKE-01`, or `TIM-`/`ISO-<name>`), and the report traces each one to its evidence with a status (verified, proven but not measured, not verified), plus a **freedom-from-interference** table: spatial (process, user, type), temporal (exactly who can preempt it on its CPUs), blocking (servers and mutexes it waits for), and whether the bound covers all of it. That is the structure ISO 26262 and IEC 61508 reviews ask for; `qcs check` names its JUnit tests by the same IDs. |
| **Command line and CI** | `scripts/qcs check model.json` runs the checks and the response-time analysis without a browser or QNX (Python port of the analysis, identical to the Studio's on 300 recorded models), exits non-zero when an error appears or a deadline isn't proven, and writes a JUnit report (`--junit`). `scripts/qcs generate` and `scripts/qcs policy` write the code and the policy. `.github/workflows/qcs.yml` runs it on every push. |
| **Runtime (live)** | The running system, layer by layer, every 0.5 s straight from the QNX kernel: **hardware** (per-CPU load from procnto's idle threads, RAM), **OS** (processes, threads, uptime, clock), **threads** (each component's threads from `DCMD_PROC_TIDSTATUS`: priority, inherited priority, policy, state, CPU, CPU use, what a blocked thread waits on and for how long), **message passing** (a live graph: messages and pulses per second, worst round trip, red when a sender is blocked on its target), **application** (periods per second, worst response against the deadline, misses per second, mutex waits, values). The **QNX OS and resources** layer shows every kernel resource each component uses, read with `DCMD_PROC_INFO`, `DCMD_PROC_CHANNELS`, `DCMD_PROC_TIMERS`, `DCMD_PROC_IRQS` and `ConnectServerInfo`: private memory, CPU time, threads, file descriptors, each channel with its live queues (send-blocked, reply-blocked, receiving threads, queued pulses), each timer (interval and pulse priority), where every connection goes, mutex statistics, interrupts; plus system totals, the services in `/dev/name/local` and the shared-memory objects. Each layer can be resized (drag its bottom edge), zoomed (− / +), collapsed or maximized, and the view remembers it. |
| **Undo** | Every change is a step: Undo/Redo (Ctrl+Z / Ctrl+Shift+Z) and a History list to jump back to any earlier state. |
| **Mutexes** | Mutexes shared between components (`pthread_mutex_t` in shared memory, `PTHREAD_PROCESS_SHARED`) with a protocol per mutex: `PTHREAD_PRIO_INHERIT` (QNX's default), `PTHREAD_PRIO_PROTECT` with a priority ceiling, or `PTHREAD_PRIO_NONE`. Each component locks them every period for a hold time. Simulated, analysed, checked (ceiling below a user's priority, unbounded inversion), generated, and measured on QNX: wait and hold time per lock. |
| **Learn** | Eight examples, each built around one QNX lesson: periodic task, client/server, priority inversion, CPU partitioning, rate-monotonic priorities, a vehicle ECU, a deadlock, and mutex priority inversion. |

## Does the simulator match QNX?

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
git clone <this repo> && cd qnx-composer-studio
scripts/start.sh --no-vm            # http://127.0.0.1:8080: examples, simulator, analysis, Fix it for me, generated code
scripts/qcs check 05_rate_monotonic # the same analysis on the command line: FAIL, exit 1
```

Everything that runs on QNX (build, deploy, measure, live tuning, enforce, import) needs the QNX SDP, below.

## Quick start

You need QNX SDP 8.0 from QNX Everywhere at `~/qnx800` (set `QNX_ENV` otherwise), `qemu-system-x86_64`, Python 3 and a browser.

```bash
git clone <this repo> && cd qnx-composer-studio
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
| Toolchain | `q++ -Vgcc_ntox86_64_cxx`, `-std=gnu++20` (the generated Makefile takes `CPU=aarch64le` for a Raspberry Pi) |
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
docs/                  codelab, technical reference, video script, Devpost text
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
