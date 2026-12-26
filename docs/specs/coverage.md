# Code coverage (0.6.0)

Goal: run a Tcl program and show which lines of the user's files ran, in the editor margin and in the status bar.
Line (statement) coverage only. Branch / condition coverage is out of scope.

## 1. Collection (debug agent)

New module `debugger/agent/coverage.tcl`, sourced last in the "Modules" list of `debugger/agent.tcl`.

- Coverage mode is switched on by the adapter request `coverage <outfile>` (sent during the configuration phase,
  before `run`). Without that request the module does nothing: no trace, no variable, no cost.
- When on, the agent replaces `source`: for a file of the user, it loads a copy of the text with a marker,
  `::set ::tcldbg::covHit(<file id>,<line>) 1;`, before the first command that starts on each line. Markers are
  compiled by Tcl and no trace is used, so the program runs at nearly its normal speed. They add no line: line numbers
  do not change. The copy is a temporary file, deleted as soon as Tcl has read it (or at the end of the program for
  a file loaded several times); `[info script]` is the user's file, and error traces and the program's output are
  cleaned of markers. The program never stops: breakpoints, stepping, pause, exception filters are not used in a
  coverage run.
- A file is recorded when `keyOf` says it is the user's code: Tcl / Tk library files, the agent's own files, files
  outside `userCodeFolders` (just my code) and files matching `skipFiles` are excluded.
- Executable lines are the lines that have a marker. Commands are marked at top level, in `[...]` substitutions
  (also in the expressions of `if`, `while`, `for`, `expr`) and inside the braced bodies of `proc`, `if` / `elseif` /
  `else`, `while`, `for`, `foreach`, `lmap`, `catch`, `try` (`on`, `trap`, `finally`), `switch` (also the braced
  form), `namespace eval`, `dict for|map|with|update`, `time`, `eval`, `uplevel`, `apply`, `oo::class create`,
  `oo::define`, `oo::objdefine`, `method`, `constructor`, `destructor`, `self`, `itcl::class` (with `public` /
  `protected` / `private`), `itcl::body`, tcltest `test`, SQLite `db eval` / `db transaction`, and of the user's procs
  that only use a parameter as the script of `uplevel`. Comment lines, blank lines, continuation lines of a
  command and lines holding only `}` / `} else {` are not executable.
- Any other braced word may be data, where a marker would change the program: it is left as it is, and the lines
  in it are neither executed nor executable.
- The result is written when the program ends (the `exit` trace, so also on `exit` and on error), as UTF-8 JSON
  to `<outfile>`:

```json
{
  "version": 1,
  "files": {
    "/abs/path/main.tcl": { "executed": [1, 2, 5], "executable": [1, 2, 3, 5, 6] }
  }
}
```

  Paths are absolute with forward slashes. Lines are 1-based, sorted, without duplicates. A file that was never
  loaded is not listed.

## 2. Starting a coverage run

- Debug configuration attribute (`launch`): `coverage: true` and `coverageFile: "<path>"`. The adapter
  (`src/debugger/session.ts`) then sends `coverage <file>`, no breakpoints, no exception filters, no data
  breakpoints, and does not stop on entry.
- Command `tcl.runWithCoverage` ("Tcl: Run with Coverage"), on the active Tcl file (also in the editor context
  and title menu next to Run / Debug). It starts such a session with a temporary `coverageFile`, and when the
  session ends reads the file and shows the coverage. Output of the program goes to the Debug Console.
- Test Explorer: there is no tcltest controller yet. `src/coverage.ts` exports `addCoverageToRun(run, data)`
  that adds the result to a `vscode.TestRun` as `FileCoverage` / `StatementCoverage` (native coverage view), for
  the tcltest controller to use with a `TestRunProfileKind.Coverage` profile. Until then, the command is the
  only entry point.

## 3. Display

- Margin: after a run, in every visible Tcl editor of a covered file, a decoration in the gutter: green (executed)
  or red (executable, not executed). The decorations follow the editors that open later; editing a file does not
  move them (they are cleared when the document changes).
- Status bar item: `Tcl coverage: NN% (executed/executable)` for the active covered file; click runs
  `tcl.clearCoverage`. Hidden when the active editor has no coverage.
- Command `tcl.clearCoverage` ("Tcl: Clear Coverage"): removes decorations, status bar item and stored data.
- Percentage = executed lines / executable lines of the file, rounded to the nearest integer (100 when there is no
  executable line is not displayed: a file without executable lines is not shown).

## 4. Performance

- A run without `coverage` is unchanged: the module only defines procs. `bench-debugger.tcl` (if present) must
  give the same timings within noise.
- A marker costs about 0.1 µs: a script takes about its normal time, a loop of very small commands up
  to 7 times more. Add the reading of the user's files, in proportion to their size (about 0.3 s for 10,000 lines
  of code).

## 5. Out of scope

Branch / condition coverage, lines of scripts built at runtime (`eval` of a string, `uplevel` of a string,
`proc` defined by `eval`, bodies in quotes), scripts given to `after`, `bind` or `-command` on several lines, code that
is read with `open` and evaluated, child interpreters, merging several runs, remote / Windows path case differences beyond what `fileKey`
already does. The program can see the markers in `info body`, and the temporary file in `info frame`.
