# Comparison with the Python extension

The same actions on two equivalent small projects, one in Tcl and one in Python: about 60 in the editor (hover, go to
definition, rename, problems …) and 55 in the debugger (breakpoints, stepping, console …).

| | Tcl | Python |
|---|---|---|
| Editor | `lsp/server.tcl` | Pyright, the open-source engine of Pylance |
| Debugger | `out/debugger/session.js` and `debugger/agent.tcl` | debugpy, the debugger of the Python extension |

```sh
npm run compile
python3 -m venv /tmp/cmp && /tmp/cmp/bin/pip install debugpy
npm install --prefix /tmp/cmp pyright
node test/compare/run.js --python /tmp/cmp/bin/python3 --pyright /tmp/cmp/node_modules/pyright/langserver.index.js --out report.md
```

It takes about one minute and writes a table of both results. A difference does not make it fail, and it is not part of
`npm test`. Not covered: what only Pylance has (refactorings, inlay hints, semantic colors) and what only shows in the
VS Code window.
