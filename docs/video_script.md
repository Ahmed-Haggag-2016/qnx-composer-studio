# Demo video script (target 2:55, hard limit 3:00)

Record the browser full-screen at 1600×1000 or larger (UI scale 100–110 %), no music unless it's royalty-free.

**Before recording**
0. Give the VM a quiet host: close other heavy apps and set the CPU governor to performance
   (`sudo cpupower frequency-set -g performance`, or `echo performance | sudo tee /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor`).
   With `powersave` and a busy host, QEMU can stall the guest for 1–4 ms, which QNX reports as late periods.
1. Start **QNX Composer Studio** from the applications menu (or `scripts/start.sh --app`); the Studio opens in its own window while QNX boots (the pill says "QNX: not running" until it is up, about 30 s).
2. Run **6 · Vehicle ECU** once on QNX and leave it for 2 minutes (so the policy recorder has seen it), then stop it.
3. Load **5 · Rate-monotonic priorities**. Clear the run log (reload the page).
4. Have a terminal ready with `scripts/qcs check 05_rate_monotonic`.

| Time | Screen | Narration (about 150 words per minute) |
|---|---|---|
| 0:00–0:15 | Studio, rate-monotonic example: red "no bound", red misses | "QNX gives you the tools for hard real time: priorities, CPU masks, message passing, priority inheritance, mutex protocols, a security policy. Getting them right usually means build, flash, measure, repeat. QNX Composer Studio shows you the effect before you build, and proves it." |
| 0:15–0:40 | Point at the timeline, the misses column, then "guaranteed ≤: no bound" | "This is three periodic tasks on one CPU. The simulator replays 200 milliseconds in ten: the fast task misses 200 deadlines a second. And the analysis column doesn't just simulate: it computes a bound that holds for every possible timing. Here: no bound." |
| 0:40–0:58 | Press **🪄 Fix it for me** → Preview → Apply | "Fix it for me searches priorities with Audsley's optimal assignment, CPU placement and inheritance settings until every deadline is proven. Swap two priorities: three of three proven. One undo step." |
| 0:58–1:15 | Load **6 · Vehicle ECU**; Generated code: brake.cpp main(), then policy.pol | "Every setting becomes readable QNX code: pthread_setschedparam, the runmask, name_attach, a timer pulse, MsgSend. Plus start scripts with a user and security type per process, and the security policy." |
| 1:15–1:35 | **▶ Run on QNX**; blue columns; **📼 Trace on QNX** (window 10 ms); Runtime (live) tab, resources layer | "One click builds with q++, deploys to QNX 8.0 and runs it. Blue is measured on QNX, next to the prediction, and a real kernel trace lines up under the simulated timeline. The runtime view reads the kernel directly: every thread, every channel with its queues, timers, connections." |
| 1:35–1:55 | Tick **auto**; set brake's priority to 8 and CPU 1, Save; misses appear live; set it back | "Change it live, without a rebuild: move the brake loop under the infotainment load and QNX starts missing deadlines, about 80 a second. Put it back: zero." |
| 1:55–2:20 | QNX tab: **🔒 Enforce policy on QNX**; the probe table fills: 28 of 28 | "Now enforce the security policy. The Studio takes the system's recorded policy, replaces everything about our components with the generated rules, builds a secure image, boots it, runs the system, and then attacks it: each component tries to connect where it shouldn't, raise its priority, register a foreign name. 28 of 28 answers exactly as the policy says." |
| 2:20–2:35 | **⇩ Import a running system…** → import; then **🧾 Report**, scroll the summary | "It works on existing systems too: import any running QNX processes into a model. And one click writes an evidence report: requirements traced to bounds, measurements and the enforced policy, a hash of every file, and the activity log, where every change made in the tool is recorded in a hash chain." |
| 2:35–2:48 | Terminal: `scripts/qcs check 05_rate_monotonic` → FAIL, exit 1 | "The same analysis runs in CI: a pull request that breaks a deadline fails the build." |
| 2:48–2:55 | Studio overview | "QNX Composer Studio: design, prove, run and secure QNX systems, from your PC." |

**Fallback if something is slow:** the enforce step takes about 25 s; cut while it boots. If live misses don't appear at once, wait two seconds: the table refreshes every 0.5 s.
