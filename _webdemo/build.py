#!/usr/bin/env python3
"""Build the GitHub Pages web demo from the main branch.

    python3 _webdemo/build.py [path/to/qnx-composer-studio checkout]   (default: ../qnx-composer-studio)

Copies the Studio page (host/static), the Python model/check/codegen modules (host/composer), the
examples and qcs_runtime.h into this branch's root, and loads _webdemo/web.js before the Studio's
scripts so /api/* calls are answered in the browser."""
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.dirname(HERE)
SRC = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(OUT, "..", "qnx-composer-studio"))
PY = ["composer/model.py", "composer/validate.py", "composer/codegen.py"]


def main():
    commit = subprocess.run(["git", "-C", SRC, "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
    static = os.path.join(SRC, "host", "static")
    for f in os.listdir(static):
        if f != "index.html":
            shutil.copy(os.path.join(static, f), os.path.join(OUT, f))
    shutil.copy(os.path.join(HERE, "web.js"), os.path.join(OUT, "web.js"))

    html = open(os.path.join(static, "index.html")).read()
    html = re.sub(r'(src|href)="/', r'\1="', html)  # relative paths: Pages serves under /qnx-composer-studio/
    inject = ('<script src="https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js"></script>\n'
              '<script src="web.js"></script>\n<script src="sim.js"></script>')
    html = html.replace('<script src="sim.js"></script>', inject, 1)
    html = html.replace("</head>", "<style>#webbanner{background:#2a2060;color:#e6e3ff;padding:5px 14px;font-size:13px;"
                        "border-bottom:1px solid #7c6cff}#webbanner a{color:#c9c0ff}</style>\n"
                        f'<meta name="description" content="QNX Composer Studio web demo (built from {commit})">\n</head>', 1)
    open(os.path.join(OUT, "index.html"), "w").write(html)

    pydir = os.path.join(OUT, "py")
    shutil.rmtree(pydir, ignore_errors=True)
    os.makedirs(os.path.join(pydir, "composer"))
    for f in PY:
        shutil.copy(os.path.join(SRC, "host", f), os.path.join(pydir, f))
    shutil.copy(os.path.join(HERE, "web_api.py"), os.path.join(pydir, "web_api.py"))
    shutil.copy(os.path.join(SRC, "runtime", "qcs_runtime.h"), os.path.join(pydir, "qcs_runtime.h"))
    json.dump(PY, open(os.path.join(pydir, "files.json"), "w"))

    tdir = os.path.join(OUT, "templates")
    shutil.rmtree(tdir, ignore_errors=True)
    os.makedirs(tdir)
    index = []
    for f in sorted(os.listdir(os.path.join(SRC, "templates"))):
        if f.endswith(".json"):
            shutil.copy(os.path.join(SRC, "templates", f), os.path.join(tdir, f))
            d = json.load(open(os.path.join(tdir, f)))
            index.append({"id": f[:-5], "title": d.get("title", f[:-5]), "summary": d.get("summary", "")})
    json.dump(index, open(os.path.join(tdir, "index.json"), "w"))
    open(os.path.join(OUT, ".nojekyll"), "w").close()
    print(f"built web demo from {SRC} at {commit}")


if __name__ == "__main__":
    main()
