# tcltest in the Test Explorer (0.6.0)

Goal: run the tests of a Tcl project written with the `tcltest` package from the VS Code Testing view, with a pass /
fail / skip status on every test and the expected / actual values on failures.

Code: `src/tcltest/parse.ts` (pure, no `vscode` import, unit-testable) and `src/tcltest/controller.ts` (VS Code glue),
registered from `src/extension.ts`.

## 1. Discovery

- One `TestController` with id `tcl` and label `Tcl`.
- Test files are the files matching the setting `tcl.test.include` (array of globs relative to the workspace folder,
  default `["**/*.test", "**/tests/*.tcl"]`). `**/node_modules/**` is always excluded.
- Each file is a root item (id = file URI, label = file name, `canResolveChildren`). Its children, one per test, are
  found by `findTests(text)`:
  - A test is a command `test` (also `tcltest::test`, `::tcltest::test`) at command position: first word of a line
    (after blanks). Commented lines (`#`) are ignored.
  - Both forms are recognised: `test name description script expected` (old) and
    `test name description -option value ...` (`-body`, `-result`, `-setup`, `-constraints`, ...). Only the name (first
    argument) matters.
  - The name is a bare word, a `{braced}` word or a `"quoted"` word. A name containing `$`, `[` or a backslash is
    dynamic (loops) and is skipped. Duplicate names in one file: the first one wins.
  - The range of a test goes from the line of `test` to the last line of the command (balanced braces / quotes,
    backslash-newline continuation). Lines are 0-based, `endLine >= line`.
- The list is refreshed when a file is opened in the tree, when a document is changed or saved (`.test` or matching
  file), and by a `FileSystemWatcher` on the include globs (create / change / delete). The setting is re-read when it
  changes.

## 2. Run

- Profile `Run` (kind Run, default). A request may contain files, single tests, or everything. For each file:
  if the file item is selected (and not excluded) all of its tests run, otherwise only the selected tests.
- Command (cwd = directory of the file, no shell):

  ```
  <tclsh> <extension>/resources/tcltest-runner.tcl <file> [-match <glob list>] -verbose {pass skip start error}
  ```

  `tcltest-runner.tcl` sets stdout / stderr to UTF-8 (tclsh uses the system code page on Windows, which garbles
  accented test names), then `source -encoding utf-8` the file with `argv0` = the file and `argv` = the remaining
  arguments, so the test file sees the same command line as with `tclsh <file> ...`. Test files are read as UTF-8.
  An uncaught error is written to stderr (errorInfo) with exit code 70. The Debug profile does not use the wrapper.

  `-verbose` is passed as the single argument `pass skip start error`; `-match` is a Tcl list of the names, each
  escaped for `string match` (`\`, `*`, `?`, `[`, `]` get a backslash) and list-quoted when needed. `-match` is left
  out when the whole file runs. `tcl.run.args` is not used.
- `tclsh` is `tcl.tclshPath` or auto-detected (`getInterpreter('tclsh')`). Unsaved editors of the file are saved first.
- The output (stdout + stderr, lines) is parsed as it arrives by `TcltestOutputParser`:

  | tcltest line | meaning |
  |---|---|
  | `---- <name> start` | test started (`run.started`) |
  | `++++ <name> PASSED` | passed |
  | `==== <name> <description> FAILED` ... `==== <name> FAILED` | failed; the block between holds the details |
  | `++++ <name> SKIPPED: <constraint>` | skipped |

  The block of a failure contains either `---- Result was:` / `---- Result should have been (<mode> matching):`
  (expected and actual values, possibly multi-line) or `---- Test generated error; Return code was: N` (error info).
  Names may contain spaces: the failure header is recognised from the name of the last `start` line.
- Reporting: `run.passed`, `run.failed`, `run.skipped`. A failure carries a `TestMessage` located at the line of the
  test with `expectedOutput` / `actualOutput` (shows a diff) and a message `Result should have been …`; an error
  carries the raw block as message. Tests that are never reported keep no status, unless the process could
  not be started (section 4) or the file stopped before its end: `run.errored` with the exit code and the end of stderr
  (on the file item when every test has its result). The file stopped when the process ended with a signal, with code
  70 (see above), or with another code but 0 while a test was running or while no test failed (a file may end with
  `exit 1` because tests failed). Same rule in the Debug profile, except when the user stops the session. Raw output is also appended to the run (`run.appendOutput`, `\r\n` line ends).
- Tests inside a file whose `-match` selects nothing are not an error: they simply stay without status.

## 3. Debug

- Profile `Debug` (kind Debug) starts the extension's own debugger (type `tcl`, `request: launch`) with
  `program = <file>` and `args = ['-match', <glob list>, '-verbose', 'pass skip start error']`
  (`-match` only for a subset). One debug session per file, in sequence. The statuses are reported from the `output`
  events of the debug adapter with the same parser; the run ends when the session terminates.
- Breakpoints, stepping, etc. work as in a normal debug session.

## 4. Cancellation and errors

- Cancelling the run kills the tclsh process (and ends the debug session for the Debug profile); the tests not yet
  reported are left without status.
- If tclsh is not found, no process is started: every requested test is `errored` with the message
  `tclsh (Tcl/Tk 8.6) was not found. Set "tcl.tclshPath".` and the usual "interpreter missing" notification is shown.
- If the process cannot be spawned (`error` event), the tests are `errored` with the system message.

## 5. Out of scope

Code coverage (separate feature), non-tcltest test frameworks, `-file` / `-tmpdir` / `-singleproc` options of
`runAllTests`, parsing of `all.tcl` suites.

## Settings

| Setting | Default |
|---|---|
| `tcl.test.include` | `["**/*.test", "**/tests/*.tcl"]` |

## Test hints

Unit (`src/test/unit/tcltest.test.ts`): `findTests` (old form, option form, braced / quoted names, multi-line
ranges, comments, dynamic names, duplicates), `TcltestOutputParser` (feed in arbitrary chunks, pass / fail / skip /
error, names with spaces), `matchPattern` (escaping), and an end-to-end run of real `tclsh` on a small `.test` file
(skip when tclsh is missing).
