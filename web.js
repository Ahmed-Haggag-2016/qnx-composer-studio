// QNX Composer Studio web demo: answers the Studio's /api/* calls inside the browser.
// The model checks and code generation are the real Python modules (host/composer), run by Pyodide.
// Everything that needs a QNX target (run, live view, tuning, enforce, import, compile checks) is
// explained instead: it needs a local install with the QNX SDP 8.0.
(() => {
  const REPO = "https://github.com/Ahmed-Haggag-2016/qnx-composer-studio";
  const LOCAL = `This web demo has no QNX target. Run on QNX, the live view, live tuning, policy enforcement, import and compile checks need a local install with QNX SDP 8.0: ${REPO}#quick-start`;
  const realFetch = window.fetch.bind(window);

  const ready = (async () => {
    const py = await loadPyodide({indexURL: "https://cdn.jsdelivr.net/pyodide/v0.26.4/full/"});
    const files = await (await realFetch("py/files.json")).json();
    py.FS.mkdirTree("/qcs/composer");
    for (const f of files) py.FS.writeFile("/qcs/" + f, await (await realFetch("py/" + f)).text());
    py.FS.writeFile("/qcs/qcs_runtime.h", await (await realFetch("py/qcs_runtime.h")).text());
    const log = localStorage.getItem("qcs.web.activity") || "";
    py.FS.writeFile("/qcs/activity.jsonl", log);
    py.runPython(await (await realFetch("py/web_api.py")).text());
    return py;
  })();

  const json = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {"Content-Type": "application/json"}});
  const call = async (fn, arg) => {
    const py = await ready;
    const out = py.globals.get(fn)(JSON.stringify(arg ?? null));
    if (fn === "act_add") localStorage.setItem("qcs.web.activity", py.FS.readFile("/qcs/activity.jsonl", {encoding: "utf8"}));
    return JSON.parse(out);
  };
  const job = {state: "idle", log: [], system: null, names: [], t: 0, mode: null, probes: [], policy_diff: []};
  let templates = null;

  window.fetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);  // Pyodide passes URL objects
    if (!url.startsWith("/api/")) return realFetch(input, init);
    const [path, query] = url.split("?");
    let body = {};
    try { body = init.body ? JSON.parse(init.body) : {}; } catch (e) { body = {}; }
    switch (path) {
      case "/api/templates":
        templates = templates || await (await realFetch("templates/index.json")).json();
        return json(templates);
      case "/api/template": {
        const name = new URLSearchParams(query).get("name") || "";
        if (!/^[a-z0-9_-]+$/.test(name)) return json({error: "no such template"}, 404);
        return realFetch(`templates/${name}.json`);
      }
      case "/api/check": return json(await call("check", body.model || {}));
      case "/api/activity":
        if ((init.method || "GET") === "POST") return json(await call("act_add", body));
        return json(await call("act_read", null));
      case "/api/report-info": {
        const act = await call("act_read", 40);
        return json({commit: "web demo (GitHub Pages)", compiler: "", host: "web browser (Pyodide)", target: "", mode: null,
                     running: null, probes: [], policy_diff: [], enforced_for: null, activity: act});
      }
      case "/api/job": return json(job);
      case "/api/live": return json({error: LOCAL});
      case "/api/threads": return json({rows: [], error: LOCAL, age_s: null});
      case "/api/compile": return json({ok: false, error: "Compile check needs QNX SDP 8.0 (qcc/q++): run the Studio locally."});
      case "/api/scan": return json({error: LOCAL});
      case "/api/import": return json({error: LOCAL});
      case "/api/trace": return json({error: LOCAL});
      case "/api/bench": return json({error: LOCAL});
      case "/api/tune": job.log = [LOCAL]; return json({ok: false, error: LOCAL});
      case "/api/run": case "/api/enforce": case "/api/vm":
        job.log = ["▶ " + LOCAL, "", "In this demo you can still: simulate, read the guaranteed bounds, use 🪄 Fix it for me,",
                   "read and download the generated C/C++, Makefile, start scripts and security policy,",
                   "and write the evidence report."];
        return json({reply: "web demo"});
      case "/api/stop": return json({reply: "nothing running"});
    }
    return json({error: "not found"}, 404);
  };

  // A small banner, and a loading note while Python starts (a few seconds on the first visit).
  window.addEventListener("DOMContentLoaded", () => {
    const b = document.createElement("div");
    b.id = "webbanner";
    b.innerHTML = `<b>Web demo</b> · examples, simulator, guaranteed bounds, 🪄 Fix it for me, generated C/C++ and the evidence report run in your browser.
      Running on QNX 8.0 needs a <a href="${REPO}#quick-start" target="_blank" rel="noopener">local install</a>.
      <span id="webload">· starting Python…</span>
      <a href="${REPO}" target="_blank" rel="noopener" style="float:right">GitHub ↗</a>`;
    document.body.prepend(b);
    ready.then(() => { const l = document.getElementById("webload"); if (l) l.remove(); },
               e => { document.getElementById("webload").textContent = "· Python failed to load: " + e; });
  });
})();
