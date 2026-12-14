# Demo video script (target 2:50, hard limit 3:00)

Record the browser full-screen at 1600×1000 or larger. Use no music unless it's royalty-free.
Before recording: `scripts/start.sh`, wait for "QNX is up", and load **6 · Vehicle ECU**.

| Time | Screen | Narration |
|---|---|---|
| 0:00–0:15 | Studio with the Vehicle ECU loaded | "QNX's power is in its configuration: priorities, CPU masks, channels, priority inheritance, pulses. Getting them right usually means build, flash, measure, repeat. QNX Composer Studio shows you the effect before you build." |
| 0:15–0:40 | Change brake's priority from 90 to 25, then undo | "Every change is simulated instantly. Drop the brake loop below the ADAS planner and it starts missing deadlines: you can see it waiting in amber. The checker explains why. Undo, and it's back." |
| 0:40–1:05 | Generated code: scroll brake.cpp to main(); open policy.pol and start.sh | "Behind every setting is real QNX code: pthread_setschedparam, the runmask, name_attach, a timer that delivers a pulse, MsgSend. Plus start scripts with a security type and user per process, policy rules and a buildfile fragment." |
| 1:05–1:30 | Press Run on QNX; QNX tab log; back to the table with blue columns | "One click generates, builds with q++, deploys to QNX 8.0 and runs it. Blue is measured on QNX: half a millisecond for the brake, right next to the prediction." |
| 1:30–2:10 | Load 3 · Priority inversion; simulator red; driver.cpp flag; Run on QNX; pidin table; tick inheritance; Run again | "Here's a classic bug. The controller waits for a driver whose channel has priority inheritance turned off. The simulator shows it blocked, the generated code shows the one flag responsible, and QNX confirms it: controller stuck in SEND, driver starved at priority 5. Turn inheritance on: fixed, on the real kernel." |
| 2:10–2:30 | Runtime (live) tab: hardware → threads → message graph | "And this is the running system, live from the QNX kernel: CPU load, every thread's priority and state, and every message flow, from the hardware up to your components." |
| 2:30–2:40 | Edit control.cpp by hand ("✎ edited by hand") | "Any generated file can be edited by hand, and the build uses your version." |
| 2:40–2:50 | README comparison table | "Seven examples teach QNX one concept at a time, and the generated files drop straight into a real project. QNX Composer Studio: configure, see, and run QNX." |
