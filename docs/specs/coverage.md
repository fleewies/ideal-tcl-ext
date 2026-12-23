# Code coverage (0.6.0)

Goal: run a Tcl program and show which lines of the user's files ran, in the editor margin and in the status bar.
Line (statement) coverage only. Branch / condition coverage is out of scope.

## 1. Collection (debug agent)

New module `debugger/agent/coverage.tcl`, sourced last in the "Modules" list of `debugger/agent.tcl`.

- Coverage mode is switched on by the adapter request `coverage <outfile>` (sent during the configuration phase,
  before `run`). Without that request the module does nothing: no trace, no variable, no cost.
- When on, after calibration the agent adds one `enterstep` execution trace (a coroutine `covArmer`, same technique
  as `arm` in `scope.tcl`) whose callback `::tcldbg::covStep` reads the frame of the traced command and records
  `(file, line)`. The program never stops: breakpoints, stepping, pause, exception filters are not used in a
  coverage run.
- A file is recorded when `keyOf` says it is the user's code: Tcl / Tk library files, the agent's own files, files
  outside `userCodeFolders` (just my code) and files matching `skipFiles` are excluded.
- Executable lines are found statically when the result is written: for each recorded file, the lines where a
  command starts, at top level and inside the bodies of `proc`, `if` / `elseif` / `else`, `while`, `for`,
  `foreach`, `lmap`, `catch`, `try` (`on`, `trap`, `finally`), `switch` (also the braced form), `namespace eval`,
  `dict for|map|with`, `time`, `oo::class create`, `oo::define`, `method`, `constructor`, `destructor`,
  `itcl::class`, itcl `body`, and the commands in `[...]` substitutions (`set x [dict map ...]`). Comment lines, blank lines, continuation lines of a command and lines holding only
  `}` / `} else {` are not executable. A line that ran but was not found statically is added to the executable
  lines (so `executed` is always a subset of `executable`).
- Frames without a file (the body of `dict for`, `time`, a TclOO constructor / destructor, an itcl method) are
  located through the enclosing script or through the definition read in the file.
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
- Coverage runs are slower (one callback per command): acceptable.

## 5. Out of scope

Branch / condition coverage, lines of scripts built at runtime (`eval` of a string, `uplevel` of a string,
`proc` defined by `eval`), merging several runs, remote / Windows path case differences beyond what `fileKey`
already does.
