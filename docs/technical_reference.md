# QNX Composer Studio: Technical Reference

## 1. Architecture

```
 app window or browser ── HTTP 8080 ───────────── host/studio.py ───── q++ (QNX SDP 8.0)
   app.js   model editor, undo/redo, views          /api/check  normalise + validate + generate
   sim.js   scheduling simulator (in the page)      /api/run    build, scp, start (SSH 2222)
   rta.js   response-time analysis                  /api/tune, /api/bench, /api/trace, /api/scan,
   fix.js   Fix it for me                           /api/import, /api/enforce, /api/report-info
   report.js  evidence report                       /api/live   ──TCP 8090──► qcs_monitor (QNX)
   runtime.js live kernel view                      /api/threads ──SSH──► pidin
                                                                           │ reads/writes /dev/shmem/qcs_*
                                         generated components ─────────────┘ (qcs_runtime.h)
 scripts/qcs (CLI, CI): rta.py + validate.py + codegen.py, no server, no QNX
```

**Desktop application.** `scripts/start.sh --app` starts the server (or reuses one), boots QNX in the background and opens the page in its own window (a Chromium-based browser's app mode, with a separate profile so the window is its own process); closing the window stops the server, QEMU keeps running. `scripts/install_desktop.sh` adds a menu entry and icon (`~/.local/share/applications`). `scripts/start.sh` without `--app` serves the same page to your browser.

Every change in the page is POSTed to `/api/check` (debounced by 120 ms). The reply carries the normalised model, the findings and all generated files. The page then simulates the normalised model locally.

## 2. The model

JSON. Every field has a default (see [`host/composer/model.py`](../host/composer/model.py)), so `{"name": "x"}` is a valid component.

| Field | Meaning | Generated as |
|---|---|---|
| `priority`, `policy` | 1–254; FIFO, RR or OTHER | `pthread_setschedparam()` in `main()`; the timer pulse carries the same priority |
| `cpus` | `[]` any, `[0]`, `[0,1]`, … | `ThreadCtl(_NTO_TCTL_RUNMASK, mask)` |
| `user`, `security_type` | uid/gid; 0 = 301, 302, … | `on -T <type> -u <uid>:<uid>` in `start.sh`; policy `type` |
| `abilities` | extra policy abilities | added to `allow <type> self:ability { … }` |
| `timer.period_us/work_us/deadline_us` | periodic work | `timer_create` + `SIGEV_PULSE_INIT`; `qcs::busy_us(work)` stands in for computation |
| `server.enabled/reply_work_us/priority_inheritance` | a named channel others can send to | `ChannelCreate` (+`_NTO_CHF_FIXED_PRIORITY` when inheritance is off), `dispatch_create_channel`, `name_attach` |
| `sends[]: to, kind, every, payload` | every N periods, `MsgSend` (blocking) or pulse | `name_open` (retried every 50 periods), `MsgSend` with a `qcs::Msg`, or `MsgSendPulse` |
| `resmgr.path/priority` | a device path; read returns the component's value, write sets it | a thread with `resmgr_attach` and `iofunc_*` handlers |
| `load.threads/priority/duty_pct` | busy threads (other work) | `pthread_create` + `qcs::busy_us` |
| `code.{includes,globals,init,tick,message,pulse,write}` | your C++ | pasted into the hook functions |
| `overrides{file: text}` | a file edited by hand | used instead of the generated text |

## 3. Checks

[`host/composer/validate.py`](../host/composer/validate.py). Errors block **Run on QNX**.

| Rule | Level | When |
|---|---|---|
| `name`, `duplicate` | error | invalid or repeated name (also the channel name and file name) |
| `priority`, `policy` | error | out of range or unknown |
| `priority-ability` | info | above 63: the generated policy grants `priority:0-N` |
| `outrankable` | warning | a component with a deadline at or below 63 |
| `overload`, `deadline` | error | work ≥ period, or work > deadline |
| `period` | warning | period below 100 µs |
| `runmask` | error | CPU that doesn't exist |
| `starve-network` | warning | load at or above `io-sock`'s priority (21) |
| `starve-ssh` | info | load fills every CPU at priority ≥ 10 (sshd's) |
| `unknown-target`, `no-channel` | error | sending to a missing component or one without a channel |
| `blocking-dependency` | warning | a component with a deadline `MsgSend`s to a lower-priority component that has its own work |
| `inversion` | warning | inheritance off on a server below its client |
| `slow-reply` | warning | the reply takes longer than the client's period |
| `deadlock` | error | a cycle of blocking sends |
| `rate-monotonic` | warning | a shorter period with a lower priority |
| `utilization` | error/warning/info | periodic work over the CPUs / over the rate-monotonic bound / below it |
| `root`, `custom-code`, `resmgr-path`, `resmgr-dup` | various | as named |

## 4. The simulator

[`host/static/sim.js`](../host/static/sim.js) simulates 200 ms in 10 µs steps:

- **Threads:** one per component (handles timer pulses, pulses and requests in priority order, like `MsgReceive`), plus load threads.
- **Scheduling:** on each step, the highest-priority ready threads run on the CPUs their runmask allows. A thread keeps its CPU if it can. Within a priority, the longest-waiting thread goes first. A preempted thread goes to the head of its queue. A thread that becomes ready after blocking goes to the tail with a fresh time slice. Round-robin threads move to the tail after 4 ms.
- **Messages:** `MsgSend` blocks the client until the server has done its `reply_work_us` at the client's priority (inheritance on) or its own (off). With inheritance on, a busy server also runs at the highest waiting client's priority. Pulses never block.
- **Not modelled:** kernel and context-switch costs, caches, interrupts, resource-manager traffic, custom code.
- **Output:** per-component timeline segments (run, wait, blocked), per-CPU segments, worst and average response, misses (a period still unfinished after its deadline counts as a miss), longest block, CPU share.

## 4b. Response-time analysis

[`host/static/rta.js`](../host/static/rta.js) gives each periodic component an upper bound on its response time (the "guaranteed ≤" column). For work `C` at priority `p` on a set of `m` CPUs it finds the smallest `r` with

    r = C + B + floor( Σ_j ceil((r + T_j) / T_j) · C_j  /  m )

- `j` ranges over every other periodic task, load thread (duty% of 10 ms), pulse (5 µs at the sender's priority) and served request at priority ≥ `p` that may use one of those CPUs. Equal priority counts, because FIFO and RR peers can run first. `ceil((r + T_j) / T_j)` also covers work carried in from before the window.
- `B` is a job already running on the same thread: one thread per component handles its tick, pulses and requests to completion (with a worker pool, requests and pulses run in the workers instead: §4b10).
- Dividing by `m` works because a thread is delayed only while all its CPUs are busy. This is the standard sufficient test for global fixed-priority scheduling, and classic RTA on one CPU.
- The bound is that result for the component's own work, plus the same calculation for each blocking `MsgSend`: the request on the server's CPUs at the client's priority (inheritance on) or the server's (off), with `B` = whatever the server may already be doing.
- Work is rounded up to the 10 µs step and each hand-off (release, send, reply) costs one step, matching the simulator, so the bound is never below it (checked with 5,500 random variants of the examples).
- **No bound** is reported for a cycle of blocking sends (deadlock), when the iteration diverges (overload, or priority inversion with an unbounded load in the way, naming the biggest competitor), and when the bound exceeds the period: releases would then pile up, which this method doesn't analyse.
- Not covered: kernel overheads, interrupts, VM stalls and custom code (the configured `work_us` is used).

## 4b2. Fix it for me

[`host/static/fix.js`](../host/static/fix.js) `FIX.solve(model)` returns `{model, before, after, changes}`. Candidates are compared by the number of periodic components whose RTA bound meets the deadline, then by total relative slack; a candidate is kept only if it is better.

1. **Protocols:** for each server with inheritance off, try it on; for each `PRIO_NONE` mutex, try `inherit`.
2. **Priorities:** Audsley's optimal priority assignment over the levels the periodic components already use (made distinct). From the lowest level up, the first component (longest deadline first) whose bound meets its deadline with all unassigned components above it gets the level. If none fits, the rest are ordered deadline-monotonic. Servers and load threads keep their priorities.
3. **CPUs:** for components that still fail, and components with load threads, try any CPU and each single CPU, each followed by step 2; two passes.

`FIX.apply(model, changes)` applies the change list to the editor's model by name; the page commits it as one undo step. Not fixable by settings: deadlocks, work longer than the deadline, overload.

## 4b3. Calibrate from QNX

- **Measured:** `tick_begin`/`tick_end` and `got_message`/`replied` read `CLOCK_THREAD_CPUTIME_ID` (about 160 ns per call on QNX 8, 156 ns resolution): `exec_us`, `exec_max_us`, `exec_avg_us`, `exec_p99_us` per period, `req_*` per request. The 99th percentile comes from a histogram with 5% buckets in the component (`qcs::Hist`). Live tuning resets them.
- **Model:** `timer.extra_us` and `server.extra_us`, CPU time beyond the configured work. The simulator (`sim.js`), the analysis (`rta.js`) and the checks add it to the work; the generated code doesn't burn it, and live tuning ignores it.
- **Calibration:** extra = measured − `work_us` − Σ mutex `hold_us` (or − `reply_work_us`), rounded up to 10 µs. Because `qcs::busy_us()` burns exactly the configured CPU time (CPU time, not wall time, since this version), the rest is what the code really adds, and calibrating twice gives the same value.
- **Drift:** while the system runs, a component whose measured CPU time exceeds the model by more than 10% + 20 µs is listed in the proof bar.

`qcs::busy_us()` now uses CPU time, so a preempted period still does all its work, as the simulator and the analysis assume. CPU-load threads use `qcs::busy_wall_us()` (busy a wall-time share of each 10 ms, as simulated).

## 4b4. Evidence report

`host/static/report.js` `REPORT.build()` writes the report in the browser, from the checked model, the findings, the generated files (as built, hand edits included), the simulation, `RTA.analyse()`, the live snapshot (only if this system runs) and `GET /api/report-info` (git commit, `q++ -V`, `uname` of host and target, image mode, policy probes and comparison, which system the secure image enforces). Hashes use `crypto.subtle` SHA-256 over the same text the build writes to `work/<system>/`, so `sha256sum work/<system>/*` must match. Probe results only appear when the secure image enforces this system's policy. The Studio keeps what runs in `work/.running.json`, so a restarted Studio still knows the running system and its probes.

## 4b7. Existing programs

`program: {path, args, upload}` on a component. Non-empty: `codegen.external(c)`; no `.cpp`, not in the Makefile; `start.sh` uses `on -p <prio><f|r|o> [-R <mask>] -T <type> -u <uid>:<uid> <path or ./upload> <args>`; `stop.sh` slays it by program name; the buildfile lists it. The Studio copies `upload` with the system and sends `watch component=program,…` to `qcs_monitor`, which finds the process by program name and reports its threads and kernel resources in `get` (`external`); `/api/live` shows them as components (`external: true`, no tick statistics). Calibration uses CPU share × period as its work. Values are checked before they go into a shell script (`validate.py`, rule `program`). Live tuning lists it as needing Run on QNX (it has no `apply_tune`).

## 4b6. Kernel costs and platform load

`runtime/qcs_bench.cpp` (`POST /api/bench`), all threads on CPU0 at priorities 200–250:

| Measured | How | Model field (`system.overheads`) | Used as |
|---|---|---|---|
| MsgSend round trip | 3000 × 0-byte `MsgSend` between two threads | `msg_us` | cost of each send/reply (default 3 µs) |
| pulse | `MsgSendPulse` at 200 → `MsgReceive` returning at 201, `ClockCycles` in the pulse | `pulse_us`; p50 → `switch_us` | handling a pulse (default 5 µs); two context switches per job |
| release jitter | 3000 pulses of a 1 ms timer; each assigned to its expiry by time (QNX doesn't queue a second timer pulse while one is pending), then residuals from a least-squares line | `jitter_us` | each release up to J late: added to the own response and to every interferer's window `⌈(r + J + T − C)/T⌉·C`; in the simulator, a deterministic per-release delay ≤ J |

`qcs_monitor` reports its own CPU per `get` (`monitor.get_cpu_us`, `get_cpu_max_us`). "Use in the model" adds it as `system.background: [{name, priority 60, period_us 250000, work_us}]`, a burst the analysis (not the simulator: it models your system) counts for everything at priority ≤ 60 on its CPUs. To keep it small the monitor recomputes system totals and kernel resources every 2 s (worst snapshot 2.3 → 0.5 ms). Both analyses (JS, Python) treat these identically; `tests/rta_cases.json` includes 200 models with kernel costs, and `tests/fuzz_rta.js` checks bound ≥ simulation with random costs (5,625 cases, none below).

## 4b5. Import from QNX

`scan` in `qcs_monitor` (about 1.2 s; it was checked not to cause misses) and `host/composer/importer.py`:

| Model field | From |
|---|---|
| name | the `/dev/name/local` name it owns (`name_open` + `ConnectServerInfo` in the monitor), else the program name |
| priority, policy | first thread: lowest `real_priority` in 5 samples 200 ms apart (a thread in `MsgReceive` shows the priority of the last message); a Studio component's own setting when it is one |
| cpus | that thread's runmask (`DCMD_PROC_THREADCTL`, `_NTO_TCTL_RUNMASK_GET_AND_SET` with 0 = read only) |
| user | uid |
| timer | the first timer that delivers pulses: interval = period; work = measured CPU per period (p99) for Studio components, else CPU share × period |
| server | owns a name; inheritance unless the channel has `_NTO_CHF_FIXED_PRIORITY`; work per request measured for Studio components, else 50 µs (flagged) |
| sends | connections to another selected process's named channel; kind and rate from the Studio runtime's per-peer counters when known, else MsgSend every period (flagged) |
| load | other threads above 5 % CPU (duty from the Studio runtime when known, else the CPU they got) |

Not inferred: resource-manager paths, mutexes, custom code, deadlines (default: the period). `GET /api/scan` returns the process list (system services unticked by default), `POST /api/import {pids, name}` the model and the notes.

## 4b8. Requirements traceability

`requirements: {timing, isolation}` per component (empty: `TIM-<NAME>`, `ISO-<NAME>`). Report section 2 states each requirement in words (timing: completes every period within the deadline; isolation: user, type, own process, the components it may connect to, the highest priority it is granted, the names it registers), the evidence (bound with the kernel-cost source, simulation, QNX measurement; generated policy and the probes for that component) and a status:

| Status | Timing | Isolation |
|---|---|---|
| verified | bound ≤ deadline, and QNX measured no miss | every probe as the policy says on the enforcing image |
| proven (not measured) / specified (policy not enforced) | bound ≤ deadline, no QNX run in this report | policy generated, not enforced |
| proven, but QNX measured misses / not verified | bound ≤ deadline but misses on QNX (e.g. VM stalls) / not proven | a probe answered differently |

Section 7 adds freedom from interference per component: spatial isolation, the components (and load and platform jobs) that can preempt it on shared CPUs, the servers and mutexes it can block on, and whether the bound covers it.

## 4b9. Kernel trace

`POST /api/trace`: `tracelogger -n 20 -F 1 -F 2 -f /data/qcs/qcs.kev` on the target (20 buffers ≈ 0.3–0.4 s, a few hundred KB; an unfiltered, time-limited trace was tens of MB per second and starved the VM's sshd in our test), `scp` back, `traceprinter -f` on the host. From the `THREAD` events: per CPU, each `THRUNNING` starts a segment for that thread until the next one on that CPU (pid 1 threads ≤ number of CPUs are the idle threads, other pid 1 threads are the kernel); per component, its main thread's state (`THRUNNING` run, `THREADY` ready, `THSEND`/`THREPLY`/`THMUTEX` blocked). The page aligns the trace on the first run of the shortest-period component.

## 4b10. Worker pools

`server.threads` > 1. **Code:** `worker()` threads (component priority and runmask; inheritance raises them per request) run `MsgReceive` on the named channel and handle connects, requests (`worker_got_message`/`worker_replied`, statistics under a mutex) and user pulses; the main thread creates a private channel (`tchid`) for its timer and live tuning, and takes the same lock around `tick_begin`/`tick_end`. **Simulator:** N worker threads; requests and pulses go to the least busy worker; the component's lane shows running if any of its threads runs. **Analysis:** the server's own tick no longer blocks its requests (and vice versa), and a client waits for other requests only if their number can reach N. A pool server with sends is rejected (rule `pool-sends`). Parity and fuzz tests include random pool sizes.

## 4b11. C or C++

`system.language` (`"c"` or `"cpp"`) is the language of components that don't choose one; **New** asks for it (C first), new components start in it, and changing it in the System section offers to convert every component. `language: "c" | "cpp"` per component overrides it (old models without either stay C++). For C, `codegen.to_c()` turns the generated C++ into C line by line: the runtime is reached through `runtime/qcs_c.h` (`qcs_init`, `qcs_tick_begin`, `qcs_send`, `qcs_tune_pending`, `qcs_shared_mutex`, …, implemented once in `runtime/qcs_c.cpp` on the C++ runtime, so statistics, live tuning and calibration are identical; `static_assert`s keep `qcs_msg_t`, `qcs_reply_t`, `qcs_tune_t` in layout with the C++ types); `T x{}` becomes `struct T x = {0}`; C++17 `if (T x = f(); cond)` becomes a declaration and an `if`; casts become C casts; the mutex-init lambda is a function; `on_message` takes `const qcs_msg_t *msg, qcs_reply_t *reply`. The Makefile builds `<name>.c` with `qcc -std=gnu11` and links it with `qcs_c.o` (built once with `q++`); the live compile check uses `qcc` for `.c` files. Switching the language in the form converts the custom code (`comp.x(` ↔ `qcs_x(`, `reply.` ↔ `reply->`, `nullptr` ↔ `NULL`). Tested: every example in C compiles with `qcc -Wall` without warnings for x86_64 and aarch64le; on QNX, the ECU with brake/actuator/infotainment in C (server, resource manager, load threads, live tuning), the mutex example in C and a C worker-pool server ran as their C++ versions do.

## 4c. Mutexes

- **Model:** `mutexes: [{name, protocol: inherit|ceiling|none, ceiling}]` at the top level; per component `locks: [{mutex, hold_us}]`, taken in order every period after the work and before the sends.
- **Generated code:** `qcs::shared_mutex("/qcsmx_<name>", init)` creates `/dev/shmem/qcsmx_<name>` with `O_EXCL` (the first component to get there), `fchmod 0666` because components run as different users, initialises the `pthread_mutex_t` with `PTHREAD_PROCESS_SHARED` plus the protocol set in the generated lambda (`pthread_mutexattr_setprotocol`, and `pthread_mutexattr_setprioceiling` for ceiling), then marks it ready; the others wait for that. `start.sh` removes old objects first. `lock_<name>()` does `pthread_mutex_lock`, the hold work, `pthread_mutex_unlock`, and records wait and hold times (`LockStat`, in `get` as `locks`).
- **Simulator:** a lock step takes the mutex or blocks (red in the timeline); unlocking hands it to the highest-priority waiter. Inheritance raises the owner to its highest waiter's priority, a ceiling raises it to the ceiling while it holds the mutex, none leaves it alone.
- **Checks:** unknown mutex, duplicate names, ceiling below a user's priority (`pthread_mutex_lock` returns EINVAL under PRIO_PROTECT), PRIO_NONE with a thread between the users' priorities (unbounded inversion), a lower-priority hold longer than a user's deadline, locks without a timer. Hold times count as work for overload and utilisation.
- **Analysis:** see 4b.

## 5. Target side

**Generated components** include [`runtime/qcs_runtime.h`](../runtime/qcs_runtime.h). It publishes statistics to `/qcs_<name>` (`shm_open`, single-writer seqlock) and offers `comp.log()`, `comp.set_value()` and `qcs::busy_us()`.

**Live tuning.** The same object holds a `Tune` block (another seqlock, written only by `qcs_monitor`) plus the component's pid and channel id. The flow:

1. `/api/tune` compares the model with the one running (kept by the server since **Run on QNX**). Changes to priority, policy, cpus, `timer.period_us`/`work_us`/`deadline_us`, `server.reply_work_us`, `load.priority`/`duty_pct` are sent; anything else is reported as needing a rebuild, as is a file edited by hand that has no `apply_tune()`. Turning the timer on or off is structural. Checks with errors block it.
2. `qcs_monitor` `tune …` stores the settings with a new generation number and sends `kPulseTune` on a connection it keeps open (`ConnectDetach` would deliver `_PULSE_CODE_DISCONNECT` at the monitor's priority 60, which the receiving thread would then show).
3. The component's event loop checks for a new generation after every `MsgReceive` and calls the generated `apply_tune()`: `pthread_setschedparam`, `ThreadCtl(_NTO_TCTL_RUNMASK)` (0 = all CPUs), and for timer components `timer_create` + `timer_delete` + `timer_settime`, since the pulse priority is fixed in the timer's `sigevent`. Work values are read from the runtime on every period/request; load threads re-apply priority and runmask when the generation changes and read the duty every 10 ms.
4. `comp.tuned()` records the generation and anything QNX refused (`tune_gen`, `tune_err` in `get`), resets the worst-case values so the effect is visible, and logs it.

Measured on the ECU example: brake 1 ms → 5 ms gave 1001 → 200 periods/s; runmask 0x2 confirmed by `pidin`; brake at priority 8 on CPU1 under the 70% load: 79 misses/s, back at 90: 0.

Where the system data comes from (all in `qcs_monitor`, no SSH):

| Data | Source |
|---|---|
| Per-CPU load | procnto (pid 1) has one idle thread per CPU at priority 0. Load = 1 − its CPU time (`sutime`) per wall time |
| RAM | total: the `ram` entries in the system page's `asinfo`; free: the size of `/proc` (a QNX convention) |
| Processes, threads | `/proc` entries; `DCMD_PROC_INFO` → `num_threads` |
| Thread state | `devctl(fd, DCMD_PROC_TIDSTATUS)` on `/proc/<pid>/as`, for every tid: priority, policy, state, last CPU, `sutime`, `blocked.connect.pid` and `nsec_since_block` for SEND/REPLY |
| Message traffic | each component counts its sends and pulses per peer (`PeerStat` in `qcs_runtime.h`) |

How response times are measured: at each period, `timer_gettime()` gives the time to the next expiry, so the latest expiry was that minus the period. Counting expirations gives the backlog of queued pulses (QNX queues timer pulses rather than dropping them). Response = completion minus that release time. If k expirations happened since the previous period, the pulse being handled is the oldest of them (released k−1 periods before the latest); if none did, it was queued and released one period after the previous one. Each k ≥ 1 re-anchors on the kernel's expiry time, so a rounding glitch costs at most one sample. (Two earlier versions, "first release + n × period" and a running expiration count, drifted or got stuck after one VM stall and reported false misses.)

**`qcs_monitor`** runs as root at priority 60. It maps every `/dev/shmem/qcs_*` object (read-write, for live tuning), and remaps when an object is recreated (new inode, or its process is gone). It serves TCP 8090:

| Command | Reply |
|---|---|
| `get` | `{"now", "cpus", "system":{cpu_busy[], ram_total, ram_free, procs, threads, uptime_s, cycles_per_sec}, "components":[{name, pid, alive, prio, ticks, misses, jit/resp/lat (now, max), state, peer, value, peers[{to, kind, count, errors, lat_us, lat_max_us}], threads[{tid, prio, real_prio, policy, state, cpu, cpu_pct, blocked_pid, blocked_ms}], events[]…}]}` |
| `tune <name> <prio> <policy> <runmask> <period_us> <work_us> <deadline_us> <reply_work_us> <load_prio> <load_duty_pct>` | `ok <gen>`: writes the live settings and pulses the component (values are range-checked) |
| (`get`, continued) | per component also `locks[{mutex, count, contended, wait_us, wait_max_us, hold_us, hold_max_us}]` and `res{mem_private, cpu_ms, fds, chancons, timers_n, threads_n, uid, type_id, channels[{chid, flags, send, receive, reply, pulse}], timers[{id, interval_us, overruns, clock, notify, prio, code}], irqs, conns[{coid, side, pid, chid, to}]}` (`DCMD_PROC_INFO`, `DCMD_PROC_CHANNELS`, `DCMD_PROC_TIMERS`, `DCMD_PROC_IRQS`, `ConnectServerInfo`; program names from `/proc/<pid>/exefile`); system-wide `fds`, `chancons`, `timers`, `mem_private` summed over all processes, `names[]` from `/dev/name/local`, `shm[{name, size}]` for the Studio's objects in `/dev/shmem` and `shm_total` |
| `stopall` | kills every known component; used before each run because a model's load can starve sshd |

## 5b. Editing model

- The component form edits a **draft** (a copy). Nothing is sent to the server, simulated or added to the undo history until **Save** (Ctrl+S); **Cancel** (Esc) drops it; **Preview** simulates the system with the draft applied, marked "PREVIEW" in the timeline, without saving. Leaving a component with unsaved changes asks whether to save.
- A new component exists only as a draft until **Add to system**.
- `label` is free text; `name` (the code name) is derived from it (`Body Control` → `body_control`) until you edit it yourself. Saving renames references in other components' sends.
- System fields apply when you leave the field. The JSON editor applies on **Apply** (Ctrl+S).
- Undo/redo work on saved steps; undoing with an unsaved draft asks first.

## 5c. Command line

| Command | Does |
|---|---|
| `scripts/qcs check MODEL [--junit F] [--allow-unproven] [--quiet]` | `validate` + `rta.analyse` (`host/composer/rta.py`, a line-by-line port of `rta.js`). Exit 0: no errors and every deadline proven; 1: an error or an unproven deadline; 2: unreadable model. JUnit: one `testcase` per deadline and per error. |
| `scripts/qcs generate MODEL -o DIR` | the generated files plus `qcs_runtime.h`; `make -C DIR` builds them |
| `scripts/qcs policy MODEL` | the generated policy |

`MODEL`: a model file, a template file, or a template name. `tests/test_qcs.py` (`python3 -m unittest discover tests`) checks the Python analysis against `tests/rta_cases.json` (300 models with the bounds `rta.js` gave, recorded in the browser), the example lessons, code generation, the policy merge, the importer and the CLI exit codes.

## 6. Server API

| Endpoint | Body | Returns |
|---|---|---|
| `POST /api/check` | `{model}` | `{model (normalised), findings, files, generated, edited, runtime}` |
| `POST /api/run` | `{model}` | starts the job: check → write `work/<system>/` → `make` → `stopall` → scp → `start.sh` |
| `GET /api/job` | | `{state, log, system, names}` |
| `POST /api/stop` | | stops the running system |
| `POST /api/compile` | `{model, component}` | `{ok, seconds, diagnostics:[{kind, msg, hook, line, col, file_line}], edited_by_hand}`: compiles that component's file (`q++ -c`, since `q++` links even with `-fsyntax-only`) and maps each diagnostic between `// >>> custom code: <hook>` and `// <<< custom code: <hook>` to the hook and the line in it. An error just after a hook ("expected ';' before '}'") is put on the hook's last line. An unbalanced bracket in a hook is reported there, and the compiler's follow-on errors are dropped |
| `POST /api/tune` | `{model, auto}` | `{ok, applied:[{component, fields, ok, gen, reply}], rebuild:[{component, fields}]}`; also written to the run log |
| `GET /api/live` | | monitor snapshot |
| `GET /api/threads` | | `pidin -F "%a %b %p %J %l %i"` rows for the running components |
| `GET /api/templates`, `/api/template?name=` | | examples (eight) |

The server only accepts names matching `[a-z][a-z0-9_]{0,23}` in shell commands. Custom code and hand-edited files are compiled and run as written, on your own VM.

## 7. Enforcing the generated policy

**🔒 Enforce policy on QNX** (`POST /api/enforce`, `Job._enforce` in `host/studio.py`, merge logic in `host/composer/secpol.py`):

1. **Recording.** On the develop image `secpolgenerate` allows everything and records it. The Studio reads `/dev/secpolgenerate/policy` and keeps a copy in `vm/policy/recorded.pol` (used when the secure image is already running). The recorder writes about every 100 s, so run a system for a moment first.
2. **Merge.** `secpol.strip_qcs()` removes every `qcs_*` type, its `# === Rules for type qcs_*` section and every mention in other rules (e.g. `settypeid:` lists): a recording approves whatever happened, mistakes included. `secpol.merge()` adds the generated `policy.pol` → `work/<system>/secure.pol`. `secpol.compare()` lists abilities, connects and attaches the components used on the develop image that the generated rules don't grant ("⚠ … would be denied").
3. **Build.** `scripts/build_image.sh secure work/<system>/secure.pol` (`mkqnximage --secpol=secure --policy=…`, which also checks that every type that starts another can grant it its abilities). A failed build stops here with the compiler's messages.
4. **Boot.** The running VM is stopped (its `qemu.pid`) and `vm/secure` is booted on the same ports; `vm/secure/policy_system` records which system the image's policy is for (Run on QNX refuses other systems on it).
5. **Run** as usual (build, copy, `start.sh`, monitor).
6. **Probe.** `runtime/qcs_probe.cpp` is run as `on -T <type> -u <uid>:<uid> ./qcs_probe connect|prio|attach <arg>` for the matrix in `probe_matrix()`. Its output goes to a file because component types may not use pipes (`pipe_t`).

What the generated policy grants, and why (each item came from a recording or a denial on the secure image):

| Rule | Why |
|---|---|
| `nonroot prot_exec map_fixed public_channel` | run as a non-root user, load shared libraries, create channels |
| `priority:0-N` | N = the highest of its own, load, resmgr priority **and the priority of every component that sends to it** (a channel without `_NTO_CHF_FIXED_PRIORITY` runs the receiver at the sender's priority) |
| `connection` | components that send pulses (`MsgSendPulse` to another process) |
| `pathspace`, `allow_attach` | resource manager path, `/dev/name/local/<name>` for servers |
| `allow A B:channel connect` | one per send in the model |
| root shell: `settypeid`, `spawn_setuid/gid`, `gain_priv:<all of the above>` | `start.sh` starts each component with its type and user, holding abilities the shell doesn't hold |
| root shell: `xprocess_query:<uids>`, `signal`, `connection`, `allow user_root_t {types}:channel connect` | `qcs_monitor` reads their `/proc` data, `stopall`/`stop.sh` stop them, the live-tuning pulse |
| `allow sshd_t self:ability { gain_priv:channel_connect }` | sshd starts the root shell, whose `channel_connect` range grew |

Under enforcement, live tuning to a priority the policy doesn't grant is refused by QNX (`tune_err: priority 95 refused: Operation not permitted`) and the component keeps its priority, timer pulse included.

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| "can't reach the QNX VM over SSH" | `scripts/start.sh` (boots the VM), or check `vm/develop/serial.log` |
| Thread table slow or stale | expected while a model's load fills the CPUs: sshd runs at 10 |
| A component shows "exited" | its log in **Component log**, or `vm_ssh cat /tmp/qcs_<name>.log` |
| Build errors | shown in the QNX tab with file and line; usually custom code or a hand-edited file |
| Port 8080 or 2222 in use | another Studio or VM is running |
