# Spec: live Tcl linter (diagnostics)

Status: v1, for 0.6.0. Implementation and tests are written separately from this document: anything a
test can observe is specified here with exact names, codes and messages.

## 1. Goal

While typing, the developer sees problems in the Tcl file without running it: unbalanced delimiters,
unbraced `expr`, wrong argument counts, variables read before being set. If Nagelfar is installed, its
findings are shown instead of the built-in checks. Every diagnostic carries a stable `code` so that
quick fixes can be attached to it later.

## 2. Files

| File | Content |
|------|---------|
| `lsp/lint.tcl` | All linter logic (namespace `::tcllsp::lint`). Pure Tcl 8.6, sourced by `server.tcl` after `analysis.tcl`. |
| `lsp/server.tcl` | Glue only: `source`, settings keys, `Diagnostics` returns tuples that `lint::Finish` turns into JSON, hook in `Publish`, `didSave`, `didClose`. |
| `src/lsp/client.ts`, `package.json` | `tcl.lint.*` settings sent to the server; `didSave` forwarded. |
| `src/test/unit/lint.test.ts`, `test/fixtures/lint/**` | Tests (written by the test author). |

## 3. Settings

| Setting (`package.json`) | Type, default | Server key | Meaning |
|---|---|---|---|
| `tcl.lint.enable` | boolean, `true` | `lintEnable` | `false`: no TCL002, TCL004 and no Nagelfar diagnostics. The pre-existing diagnostics (TCL001, TCL003, TCL005) stay governed by their own settings. |
| `tcl.lint.engine` | `auto` \| `nagelfar` \| `builtin`, `auto` | `lintEngine` | `auto`: Nagelfar if found, else built-in. `nagelfar`: same as `auto` but, if Nagelfar is not found, falls back to built-in and logs it. `builtin`: never run Nagelfar. |
| `tcl.lint.nagelfarPath` | string, `""` | `nagelfarPath` | Path to Nagelfar (`nagelfar`, `nagelfar.exe` or `nagelfar.tcl`). Empty: look in `PATH` (`nagelfar`, `nagelfar.tcl`, `nagelfar.exe`). A path ending in `.tcl` is run with the server's own `tclsh`. |
| `tcl.lint.debounce` | number (ms), `500`, min 0 | `lintDebounce` | Delay after the last change before Nagelfar is started. |
| `tcl.lint.ignore` | string[], `[]` | `lintIgnore` | Codes never reported (applies to every diagnostic, TCL001 included). |

Per-line suppression: a comment `# lint-ignore` followed by zero or more codes (separated by spaces or
commas), e.g. `expr $a + $b ;# lint-ignore TCL002`. Without code, every diagnostic of that line is dropped.
The comment applies to its own line; when the comment is alone on its line it also applies to the next line.
A diagnostic belongs to the line where its range starts.

## 4. Diagnostics

All have `source: "tcl"` (built-in) or `"nagelfar"`, and a string `code` field (LSP `Diagnostic.code`).

| Code | Severity | Engine | Message | Range |
|---|---|---|---|---|
| TCL001 | Error (1); Warning (2) for the "probably the one missing its close-brace" and "unbalanced brace in a comment" hints | always | the parser's message: `missing close-brace`, `missing close-bracket`, `missing close-quote`, `unmatched close-brace: ...`, `incomplete script (info complete)`, ... Braces in the comments of a braced block count, as in Tcl; when one is the likely cause the hint is `unbalanced brace in a comment: ...` | as before |
| TCL002 | Warning (2) | builtin | `expr` arguments are not braced: `expr without braces: wrap the expression in {}` | from the first to the last argument word of `expr`, including `expr`'s own arguments in `[expr ...]` substitutions |
| TCL003 | Warning (2) | builtin | `wrong # args: should be "<usage>"` (unchanged) | as before |
| TCL004 | Warning (2) | builtin | `variable "<name>" is read before it is set` | the `$name` occurrence |
| TCL005 | Warning (2) | builtin | `unknown command "<name>"` (unchanged) | as before |
| TCL100 / TCL101 / TCL102 | Error / Warning / Information (1 / 2 / 3) | nagelfar | the Nagelfar message, `Line N: E/W/N message` → code by letter E/W/N | the whole line, without leading blanks |

TCL003 and TCL005 keep today's behaviour, defaults and settings (`tcl.languageServer.diagnostics.*`):
this task only gives them a code.

### Built-in engine rules

- **TCL002**: for a command named `expr` (also inside the bodies of `proc`, `if`, `while`, `for`, `foreach`,
  `namespace eval`, `catch`, `try`, `switch`, `method`, `constructor`, `destructor`, and inside `[...]`),
  report when at least one argument word is not braced and contains a substitution (`$` or `[`).
  `expr {$a + 1}` and the purely literal `expr 1 + 2` are not reported.
- **TCL004**, only inside `proc` bodies (methods, `namespace eval` and top level are never checked):
  a `$name`, `${name}` or `$name(index)` read, in source order, before `name` is defined in that proc.
  Defined: the proc's arguments, and the variable names given to `set`, `append`, `lappend`, `incr`,
  `global`, `variable`, `upvar` (local names), `namespace upvar`, `foreach`, `lmap`, `lassign`, `catch` (result
  and options variables), `try ... on/trap` variable lists, `regexp` / `regsub` / `scan` / `binary scan` /
  `gets` / `dict for` / `dict set` / `dict unset` / `dict lappend` / `dict incr` / `dict with` / `array set`
  / `switch -matchvar -indexvar`. `unset` and `array unset` do not define: a read after them is reported. No flow analysis: a definition anywhere earlier in
  the text of the proc counts. Names containing `::` are never reported. A name is reported once per proc
  (first read). A proc whose body uses `uplevel`, `eval`, `subst`, `source` or `upvar` with a computed
  name is skipped entirely.
- **TCL001/TCL003/TCL005** come from the existing parser and analysis.

### Nagelfar engine

- Active when `lintEnable` and engine is `auto`/`nagelfar` and the executable is found. Then TCL002, TCL003,
  TCL004 and TCL005 are not produced (Nagelfar covers them); TCL001 still is, because it is instant.
- Started on the document text (written to a temporary file, so unsaved changes are checked), `debounce` ms
  after the last change, and immediately on `didSave`. One process per document at a time, never blocking
  the server (`open |...` + `fileevent`). A result computed for a text that is no longer the current one is
  dropped; a new run is started.
- Output lines matching `^(?:.*: )?Line +(\d+): ([EWN]) (.*)$` become diagnostics; other lines are ignored.
- The diagnostics of the last finished run stay displayed while a new one runs; they are cleared when the
  document is closed or when Nagelfar is no longer used.

## 5. Performance and robustness

- Built-in lint pass (TCL002 + TCL004 + suppression filtering) on a 2 000-line file: at most 50 ms, measured
  by the unit tests with the pass called directly on an already parsed document (parsing is shared with the
  rest of the server).
- The linter never throws to the server: any internal error is logged and yields no lint diagnostics.
- Nagelfar errors (missing binary, crash, timeout of 20 s) are logged, never shown as diagnostics.

## 6. Out of scope (v1)

Quick fixes, `# nagelfar` directives, syntax databases for Nagelfar, lint of files that are not open,
flow-sensitive variable analysis.
