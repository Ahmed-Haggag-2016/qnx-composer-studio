# QNX Composer Studio web demo (GitHub Pages)

This branch is the browser-only build of [QNX Composer Studio](https://github.com/Ahmed-Haggag-2016/qnx-composer-studio).
The Studio page runs unchanged; `web.js` answers its `/api/*` calls in the browser, with the real
`host/composer` Python modules (model checks and C/C++ code generation) running in Pyodide.
Features that need a QNX 8.0 target show how to run the Studio locally instead.

Rebuild from a `main` checkout: `python3 _webdemo/build.py ../qnx-composer-studio`
