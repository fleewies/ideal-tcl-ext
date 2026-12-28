# Tcl/Tk for VS Code

Tcl/Tk 8.6 support for VS Code: syntax highlighting, snippets, a debugger, a language server and a
small SQLite runner. Built and tested on Windows first.

## Install

1. Grab the `.vsix` from the [latest release](https://github.com/fleewies/ideal-tcl-ext/releases/latest).
2. In VS Code: Extensions (`Ctrl+Shift+X`) > `...` > **Install from VSIX...**

Or from a terminal: `code --install-extension vscode-tcl-tk-<version>.vsix`.

VS Code does not update a `.vsix` install on its own, so install the new file again for each release.

You need Tcl/Tk 8.6. On Windows the [Magicsplat distribution](https://www.magicsplat.com/tcl-installer/)
works well and ships Tk, sqlite3, TclOO and Itcl. `tclsh` and `wish` are found automatically
(`PATH`, `C:\Tcl\bin`, `C:\Program Files\Tcl\bin`, `%LOCALAPPDATA%\Apps\Tcl86\bin`), or set
`tcl.tclshPath` / `tcl.wishPath`.

## Features

| | |
| --- | --- |
| **Files** | `.tcl`, `.tk`, `.tm`, `.itcl`, `.itk`, `pkgIndex.tcl`, `tclIndex`, `#!` scripts for tclsh / wish |
| **Highlighting** | Tcl 8.6 commands and subcommands, TclOO (with `oo::configurable`, `callback`, `classvariable`) / Itcl, variables, dict keys, Tk widgets, tDOM, embedded SQL |
| **Snippets** | `proc`, `if`, `foreach`, `switch`, `try`, `dictfor`, `namespace`, `class`, `method`, `tkapp`, `sqlite`, `dbeval`... |
| **Run** | `Tcl: Run File with tclsh`, `Tcl: Run File with wish (Tk)` (also the ▷ button in the editor title) |
| **Debugger** | Breakpoints, stepping, variables, Debug Console, Tk Inspector, hot reload |
| **Language server** | Outline, go to definition, references, completion, hover, diagnostics |
| **SQLite** | Run the query under the cursor against a real database |

## Embedded SQL

SQL passed to a database handle is highlighted as SQL. A handle is anything whose name contains `db`
(any case): `db eval {...}`, `$db onecolumn "..."`, `$::app::db exists {...}`. Supported subcommands are
`eval`, `onecolumn`, `exists`, `query` and `query1`. Variables named like `sql`, `query` or `stmt`
(`set sql {SELECT ...}`) are highlighted too.

Inside the SQL, Tcl variables, `[commands]` and SQLite bind parameters (`:id`, `@id`, `?1`) keep their
own colors.

## Running SQLite queries

Put the cursor in a `db eval {...}` call (or select some SQL) and run `Tcl: Run SQLite Query`, or click
*Run SQL* above the call.

- Pick the database with `Tcl: Select SQLite Database...` or the `tcl.sqlite.database` setting. The file
  is never created.
- Bound parameters and Tcl substitutions get an input field each. Values are remembered per query.
- Three modes: *Read only* (default), *Run and roll back*, *Apply changes* (asks first).
- *Explain query plan* shows the plan of the first statement as a tree.

Queries run with your `tclsh` and its `sqlite3` package.

## Debugging

Press `F5` on a Tcl file, or use `Tcl: Debug File with tclsh` / `Tcl: Debug File with wish (Tk)`.

What you get:

- Breakpoints with conditions and hit counts (`5`, `>= 5`, `% 10`), logpoints (`i=$i n=[llength $l]`).
- Data breakpoints: right-click a variable > *Break on Value Change*.
- Stop on uncaught errors (default) or on all errors, from the Breakpoints view.
- Step over / into / out, pause, call stack, Restart Frame.
- Variables view with arrays, dicts and nested lists; scalars can be edited in place.
- Debug Console: any Tcl command, evaluated in the selected frame. While the program runs, what you type
  goes to its stdin.
- **Just my code** (on by default): packages and the Tcl / Tk library run at full speed and are not
  stepped into. Set `"justMyCode": false` to step into them.
- **Hot reload**: save a file while debugging and the procs / methods that changed are redefined in the
  running program. Use Restart Frame to rerun the current call with the new code.
- **Tk Inspector** (Run and Debug side bar): widget tree, options, geometry and bindings. Selecting a
  widget outlines it in red in the app, and options can be edited.
- On Stop / Restart, open SQLite transactions are rolled back and connections closed, so a killed program
  does not leave a corrupt database.
- Call stack frames show the call arguments; in a TclOO method an *Object* scope lists the instance variables.
- Elements of dicts and lists can be edited in place; big lists, dicts and arrays are read by pages.
- Error tracebacks written by the program are clickable in the Debug Console; a crash of the interpreter is reported.
- *Inline values* (eye button in the debug toolbar) show variable values at the end of the lines while stopped.
- *Debug File with Arguments...* asks for the script arguments; the *▷ Tcl* button starts the main script.
- `tcl.debug.skipFiles`: files of the project that are not stepped into (right-click > *Skip in Debugger*).

A `launch.json` example:

```jsonc
{
  "type": "tcl",
  "request": "launch",
  "name": "Debug Tk app",
  "program": "${file}",
  "interpreter": "wish",          // "tclsh" (default) or "wish"
  "args": [],
  "cwd": "${workspaceFolder}",
  "env": { "MY_VAR": "1" },
  "stopOnEntry": false,
  "justMyCode": true,
  "userCodeFolders": ["${workspaceFolder}"],
  "console": "internalConsole"    // or "integratedTerminal" for interactive programs
}
```

### How it works

`debugger/agent.tcl` runs your script in a child interpreter and talks to VS Code over a local socket.
Stepping relies on `trace add execution`, which is slow, so only what is needed is traced: procs holding a
breakpoint while they run, and everything while you step. The rest runs at full speed. Pause and new
breakpoints are picked up within milliseconds thanks to an `interp limit` callback.

### Limitations

- Code built at run time (`eval $script`, `uplevel` of a string) cannot be stepped.
- A breakpoint outside procs, methods and constructors (top-level code, destructors, class methods, methods of one
  object) makes the debugger trace the whole program, which then runs much slower.
- A blocking command (`gets stdin`, `after 5000`, `exec`) cannot be paused until it returns.
- A `catch` in generated code is not seen, so *Uncaught Errors* may stop on an error that is caught.
- Hot reload skips top-level code, `namespace eval` bodies, precompiled files, Itcl, and files the program has not
  loaded.
- Two breakpoints on the same line count as one: the one without a condition, else the first.

## Language server

Pure Tcl 8.6 (`lsp/server.tcl`), started with your `tclsh`. It speaks standard LSP, so other editors can
use it too.

- Outline and symbol search (`Ctrl+Shift+O`, `Ctrl+T`) for namespaces, procs, TclOO and Itcl classes.
- Go to definition and find references across files, following Tcl name resolution.
- Hover with the proc signature and the comment above it, and a synopsis for built-ins.
- Completion for commands, subcommands and the variables of the current proc.
- Diagnostics: unbalanced braces / brackets / quotes, unknown commands, wrong argument count.

Commands created at run time (`interp alias`, `sqlite3 db`, `Class create obj`...) are recognized. To
silence others, add patterns to `tcl.languageServer.ignoredCommands` (`tablelist*`, `myext::*`).

## Settings

| Setting | Default | |
| --- | --- | --- |
| `tcl.tclshPath` | `""` | Path to `tclsh`, auto-detected when empty |
| `tcl.wishPath` | `""` | Path to `wish`, auto-detected when empty |
| `tcl.run.saveBeforeRun` | `true` | Save the file before running it |
| `tcl.run.args` | `[]` | Script arguments (`argv`) |
| `tcl.run.encoding` | `"utf-8"` | How the script run or debugged is read; `"system"`: as tclsh does by itself |
| `tcl.run.inFileDir` | `false` | Run and debug a script in its own folder instead of the workspace folder |
| `tcl.debug.hotReload` | `true` | Reload changed procs on save while debugging |
| `tcl.mainScript` | `""` | Main script started by the *▷ Tcl* button (default `main.tcl`) |
| `tcl.debug.skipFiles` | `[]` | Files not stepped into by the debugger (glob patterns) |
| `tcl.debug.inlineValues` | `false` | Show variable values at the end of lines while stopped |
| `tcl.debug.openDebugViewOnBreak` | `false` | Switch to *Run and Debug* when the program stops |
| `tcl.languageServer.enabled` | `true` | Run the language server |
| `tcl.languageServer.diagnostics.unknownCommands` | `true` | Warn about unknown commands |
| `tcl.languageServer.diagnostics.argumentCount` | `true` | Warn about a wrong argument count |
| `tcl.languageServer.ignoredCommands` | `[]` | Patterns never reported as unknown |
| `tcl.languageServer.maxFiles` | `5000` | Max indexed files |
| `tcl.sqlite.database` | `""` | Database used to run queries |
| `tcl.sqlite.maxRows` | `500` | Max rows shown |
| `tcl.sqlite.codeLens` | `true` | Show *Run SQL* above queries |
| `tcl.sqlite.timeout` | `30` | Query timeout in seconds |

## Development

```sh
npm install
npm run build:grammar     # regenerate the grammar JSON
npm run compile
npm run test:grammar
npm run test:unit
npm run test:integration  # downloads VS Code
npm run package           # build the .vsix
```

The grammar lives in `scripts/build-grammar.js`. Don't edit `syntaxes/tcl.tmLanguage.json` by hand, CI
checks that it matches. CI runs on Windows with Tcl/Tk 8.6.16.

### Releasing

1. Bump `version` in `package.json` and add a `## x.y.z` section to `CHANGELOG.md`.
2. Merge to `main`, then push a `vx.y.z` tag or run the **Release** workflow by hand.
3. The workflow checks the version, runs CI and publishes the GitHub release with the `.vsix`.

## Roadmap

- Debugger: attach to a running interpreter.
- Language server: rename, SQL checks, `upvar` / `uplevel` tracking.

## License

No license is granted for now: all rights reserved. Third-party parts keep their own licenses, see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
