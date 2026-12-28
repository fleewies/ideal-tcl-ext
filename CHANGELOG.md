# Changelog

## Unreleased

- Debugger: Step Over and Step Out stop at the breakpoints of the functions they run, also on the last line of the function, then go on step by step; a breakpoint was skipped after leaving a function, or stopped twice.
- Debugger: a breakpoint on a blank line, a comment, a closing brace or after the end of the file moves to the nearest command of the same proc; it was shown as valid and never reached.
- Run and Debug: scripts are read as UTF-8, as VS Code saves them, so that accents are right whatever the encoding of the system (setting `tcl.run.encoding`; files loaded with `source` are read as the program says).
- Run File: the script runs in the workspace folder, as when debugging; it ran in its own folder. `tcl.run.inFileDir` runs and debugs it in its own folder.
- Debugger: an internal variable of the debugger is no longer in the global variables.
- Language server: it goes on after a request that it does not know.
- Debugger: the program no longer crashes with "Uncaught Errors" on, or while stepping, when a proc that deletes or defines itself again is running, as Itcl does when it loads (`catch {package require Itcl}`).
- Debugger: "Uncaught Errors" no longer stops on errors that the top-level code of a sourced file or of a package catches; for an error it does not catch, the stop shows the line of that file instead of the `source` command.
- Debugger: the program no longer crashes with some sets of breakpoints (a breakpoint outside procs and one in a proc that is running), nor when stepping over a call that reaches a proc with a breakpoint.
- Language server: a file with the word `NaN` or with `[namespace path]` no longer removes the diagnostics, references and symbols of the whole workspace; a file whose analysis fails is skipped.
- Debugger: a breakpoint in a TclOO constructor no longer slows the whole program (a loop took 500 times longer); a big class evaluated from its text loads up to 15 times faster when a breakpoint is outside procs.
- Linter: braces in the comments of a braced block are counted, as Tcl does. An unbalanced one is reported (the script does not start), and a list that ends with `#00ff00 }` is no longer reported as unclosed. A stray `}` after a block closed too early is reported too.
- SQL queries: in *Apply changes* and *Run and roll back* modes, the statements after a SELECT with more rows than `tcl.sqlite.maxRows` are run; they were skipped, and the ones before were committed.
- Hot reload: when a definition fails, the others of the file are all reloaded and the message names the one that failed; a class added to the file gives one clear message.
- Packages: the packages found in the workspace are read without running their code; installed packages are still loaded. `tcl.packages.introspect` is now `"installed"` (default), `true` (load all, as before) or `false`.
- Quick fixes, source actions on `package require` and signature help now appear in VS Code: the language server had them, but the extension did not register them. The code of a problem (`TCL002`) is shown in the Problems panel.
- Debugger: big files of TclOO classes load fast again (3,000 lines with a line ending with a backslash: about 0.03 s instead of 0.5 s); the time no longer grows with the square of the file size.
- Highlighting: parameters in `proc`, `method`, `self method`, `constructor` and `itcl::body` definitions have the color of variables, including `{name default}` pairs, a bare `args` and lists on several lines; `constructor` and `method` are also recognized after `oo::define X` and `oo::objdefine $obj`.
- Hot reload: a proc or method with a default argument in quotes (`{tag ""}`) is no longer reloaded at every save when it did not change.
- Hot reload: valid code such as `my method $id {*}$args` or `set a "x"; set b 1` is no longer rejected as a syntax error.
- SQL queries: columns of the same name (`SELECT a.id, b.id`) show their own values; each showed the value of the last one.
- Hot reload: saving a Tcl file that the debugged program has not loaded no longer replaces its procs of the same name.
- Debugger: several breakpoints on one line (inline breakpoints) no longer block later breakpoint changes in the file; one of them is used, the one without a condition first.
- Test Explorer: when a test file stops before its end (error, `exit`, crash), the tests left are shown as errors with the message, instead of keeping no result.
- Debugger: breakpoints in TclOO code are hit in constructors and destructors, in methods of a class loaded on first use after a stop (Stop on Entry, stepping), in methods defined through a helper proc, `uplevel` or the evaluated text of a file, in filter and `unknown` methods, and after `renamemethod` or `oo::copy`. A breakpoint in a method of an object (`oo::objdefine`, `self method`) or in a method named `unknown` no longer ends the program with an error.
- Highlighting: double-quoted strings are colored as strings in Dark Modern and Light Modern themes; variables (`$name`, `${name}`) and command substitutions (`[...]`) inside strings keep their own colors.
- Highlighting: SQL WHERE-clause operators (`AND`, `OR`, `NOT`, `IN`, `LIKE`, `GLOB`, `BETWEEN`, `ISNULL`, `NOTNULL`, `=`, `<>`, …) are now colored blue in Dark Modern and Light Modern themes; `ISNULL` and `NOTNULL` added as recognized operators.
- Highlighting: `for` loop second argument (`{condition}`) is now recognized as an expression context, so operators inside it are colored blue.
- Highlighting: expression operators inside `expr`/`if`/`elseif`/`while` braces are now colored blue in Dark Modern and Light Modern themes; word operators (`eq`, `ne`, `in`, `ni`, `lt`, `gt`, `le`, `ge`) use the `keyword.operator.wordlike` scope and symbol operators (`==`, `!=`, `<`, `>`, `<=`, `>=`, `&&`, `||`, arithmetic, bitwise) use the `keyword.operator.expression` scope, both of which VS Code's built-in themes render in blue.
- Highlighting: `expr`/`if`/`elseif`/`while` expression braces now activate expression context even when separated from the keyword by a tab or multiple spaces, so word operators (`eq`, `ne`, `in`, `ni`) and symbol operators are highlighted correctly in those cases.
- Completion: the language server identifies the command under the cursor (also inside `[...]`, bodies and after `;`) and offers its sub-commands (`string`, `dict`, `info`, `file`, widget methods, package ensembles), its options with the ones not yet used and their enumerated values (`-relief`, `-side`, `lsort -integer`...), and the methods of classes and objects (`my`, `$obj`). Signature help (space and `-`) shows the expected arguments with the active parameter, for procs, methods, builtins and package commands; package commands are also offered as command names. Specification: `docs/specs/completion.md`.
- Code actions (quick fixes): insert a missing `}`, `]` or `"`, brace an `expr`, declare a variable `global`/`variable`, add the missing `package require` of a known package, replace a mistyped command, ignore a diagnostic on its line (`# lint-ignore`); source actions sort and de-duplicate `package require`. See `docs/specs/code-actions.md`.
- Hover: built-in Tcl/Tk commands and their sub-commands (`string map`, `dict get`, `info exists`, `.w configure` ...) show the syntax, a summary and a link to the manual page; Tk widget options (`-text`, `-command` ...) show their description; commands of analyzed packages show the package and version, the signature and the doc comment before the proc; workspace procs use the same layout. The data is embedded (`resources/docs/tcl86.json`, built by `scripts/build-hover-docs.js`), no network access. Setting `tcl.hover.manualVersion` (8.6 or 9.0) for the links. Specification: `docs/specs/hover-docs.md`.
- Packages: the language server analyzes every `package require` of the workspace in a separate process (10 s limit; static
  reading of the sources as a fallback) to learn the commands, sub-commands and options of each package. Results are
  cached per package and version. Commands `Tcl: Show Package Index` and `Tcl: Refresh Package Index`; settings
  `tcl.packages.introspect` and `tcl.packages.autoPath`.
- Test Explorer: tcltest files (`tcl.test.include`) and their `test` commands are listed in the Testing view; Run and Debug profiles report pass / fail / skip with the expected and actual result of failures.
- Linter: live diagnostics with stable codes (TCL001 syntax, TCL002 `expr` without braces, TCL003 wrong number of arguments, TCL004 variable read before it is set, TCL005 unknown command). Nagelfar is used when found (`tcl.lint.nagelfarPath` or `PATH`; findings are TCL100-TCL102); settings `tcl.lint.enable`, `tcl.lint.engine`, `tcl.lint.debounce`, `tcl.lint.ignore`; suppress a line with `# lint-ignore [CODE ...]`. See `docs/specs/linter.md`.
- Coverage: `Tcl: Run with Coverage` runs the active file and shows the lines that ran (green) and the executable lines
  that did not (red) in the margin, with the percentage in the status bar; `Tcl: Clear Coverage` removes them.
  Specification: `docs/specs/coverage.md`.
- Call hierarchy and type hierarchy: incoming / outgoing calls of procs and methods (TclOO, itcl; `my`, `$this`,
  callbacks of `after`, `bind`, `-command`), supertypes / subtypes of TclOO and itcl classes (`superclass`, `mixin`,
  `inherit`). Specification: `docs/specs/hierarchy.md`.

## 0.5.0

- Performance: the text of an edited file is sent to the language server once typing pauses (100 ms), not on every
  keystroke; the server answers `initialize` without waiting for the list of runtime commands, indexes the
  workspace in 30 ms slices so requests are answered meanwhile, and computes diagnostics about twice as fast.
- tDOM: `dom` subcommands and the methods of documents and nodes (`$doc documentElement`, `$node selectNodes`,
  `$node @href`, `domNode $node asXML`) are highlighted; `dom`, `domDoc`, `domNode`, `tdom` and `expat` are no
  longer reported as unknown commands and get hover and completion.
- TclOO: `oo::configurable`, `classvariable`, `link`, `callback`, `mymethod` are highlighted and known to the language
  server; subcommands of `self`, `info object` and `info class` are highlighted; `my variable` and `classvariable`
  highlight the variable names.
- Highlighting: in `set name {` followed by one pair per line, the first word of each line is colored as a key.
- Highlighting: in dict commands the dict name and the keys are no longer colored, only `$var` and values keep their colors.
- Highlighting: subcommands of dict, string, array, info, namespace, file and other ensembles; dict keys
  (dict create, get, set, lappend...); variable names (set, unset, foreach, dict set...); method names after `my`.
- Highlighting: colors close to the former bitwisecook Tcl extension with the GitHub theme: Tcl commands as
  keywords, subcommands and math functions in the color of methods, variables and dict keys in orange,
  the `$` of a variable and expr operators in blue, numbers not colored. `variable a b c` highlights every name.
- Highlighting: text between double quotes is not colored, variables, commands and escapes inside keep their colors.
- Highlighting: the words of a command continued with a backslash are no longer highlighted as commands.
- Parentheses are colorized by nesting level, like brackets and braces.
- Brackets, braces and parentheses in whole comment lines are ignored: they are not highlighted or paired by the
  editor, and the language server does not count them (Tcl itself does, so keep them balanced in proc bodies).
- Language server: a backslash before a CRLF line ending continues the command, so dict keys on the next lines
  are no longer reported as unknown commands.
- Snippets: TclOO constructor, destructor, method and walker snippets; proc, namespace and class snippets share a
  file header comment built from the file name.

Debugger features taken from another Tcl debugger for VS Code (tcl-debug, MIT License):

- Call stack: each frame shows the arguments of the call (`::fact 3`, `::Counter incr 5 {a note}`); big values
  are cut short.
- TclOO: in a method, an *Object* scope lists the object's instance variables, which can be changed there.
- Variables view: an element of a dict or a list, nested too, can be changed directly (the variable gets the
  changed value; a dict stays a dict). *Add to Watch* and *Copy as Expression* on an element give its Tcl
  command (`dict get [dict get $person address] city`, `lindex $big 4999`, `$config(port)`).
- Big values: lists are read by pages of 100 elements (all of them; before, a list was cut after 1000
  elements), dicts and arrays of more than 1000 keys by groups of 1000. The preview of a list or a dict is made
  from its first elements, without building the text of the whole value, and inspecting a dict no longer
  gives it a string representation (the `dict` ensemble did, while traces were on: gigabytes for big dicts).
- Error tracebacks that the program writes (`puts $::errorInfo`, `bgerror` messages) are clickable in the Debug
  Console: each line that names a place (`(file ...)`, `(procedure "p" line N)`, `(class "::C" method "m" line N)`,
  `("foreach" body line N)`) links to that line of the program's files.
- When the interpreter stops abruptly (crash, Tcl panic such as "unable to alloc N bytes", killed), the Debug
  Console says so.
- *Inline values*: while stopped, the values of the variables show at the end of the lines of the current proc
  (eye button in the debug toolbar, off by default; setting `tcl.debug.inlineValues`).
- The side bar no longer switches to *Run and Debug* when the program stops: the Explorer stays. Setting
  `tcl.debug.openDebugViewOnBreak` to get VS Code's behaviour back.
- *Debug File with Arguments...* (editor run menu, Explorer, palette): asks for the script arguments, written as a
  Tcl list (`-v "my file.txt" {a {b c}}`), then debugs or runs with tclsh or wish. The last arguments of each
  file and the last choice are remembered.
- Main script: the *▷ Tcl* status bar button and the editor run menu start the main script, `main.tcl` at the
  root of the folder or the file set by `tcl.mainScript` (right-click a Tcl file → *Set as Main Script*), with
  tclsh or wish, with or without arguments.
- `tcl.debug.skipFiles` setting and `skipFiles` launch attribute: files of the project that are not stepped
  into (glob patterns, `*` matches across folders); right-click a file or folder in the Explorer →
  *Skip in Debugger / Debug Again*. A file that holds a breakpoint is still debugged.
- Fix: output written just before the program ended (the last `puts`) could be lost.

## 0.4.9

- Debugger: **hot reload**. Saving a Tcl file while debugging redefines the procs and TclOO methods that
  changed in the running program, without running the rest of the file again (no widget recreated, no
  database reopened). A call in progress goes on with the old code, the next calls use the new one. A new proc
  is defined; a syntax error is reported in the Debug Console and the old version is kept. Breakpoints follow
  the lines that move. Not reloaded: code outside procs and methods, precompiled files. Setting
  `tcl.debug.hotReload` turns it off.
- Debugger: **Restart Frame** on a proc or method call restarts it from its first line with the same arguments
  and the current code (use it after a hot reload).
- Debugger: a breakpoint, conditional breakpoint or logpoint set while the program runs is taken into account
  within about 50 ms, also when the program runs few commands per second (sleeps, I/O) or was started without
  any breakpoint. Before, it could take seconds or never happen. Debugging speed without breakpoints is
  unchanged.

## 0.4.8

- Debugger: Stop and Restart roll back the open transaction of each SQLite connection of the program and close
  it before ending the process (also in the interpreters it creates), so that a program stopped in the middle
  of a transaction no longer leaves a corrupt database ("database disk image is malformed", with
  `journal_mode=MEMORY` or `OFF`). Works while the program is stopped on a breakpoint, waits in the event loop
  or runs Tcl code; the Debug Console says what was done. A program that has opened a database gets 5 seconds
  (instead of 1) to end before it is killed. Nothing more is traced: debugging speed is unchanged.
- Debugger: the last messages of a program that ends (error trace on stderr, exit code) could be lost.

## 0.4.7

- Debugger: *Tk Inspector* view in Run and Debug. It shows the widget tree of the Tk program being debugged (also
  of the other interpreters with Tk that it creates), each widget's options, geometry manager settings and
  bindings, and draws a red frame around the selected widget in the application. Options can be changed from
  the view (`configure`). Works while the program is stopped or waits in Tk's event loop, without tracing
  anything: debugging speed is unchanged.

## 0.4.5

- Outline and Go to Symbol: TclOO `forward`, `self method` and `classmethod`, `oo::objdefine` objects and their
  methods, `oo::abstract` / `oo::singleton` classes, `private` / `public` in `oo::define C private method ...`,
  `itcl::body`, class variables (`variable` in `oo::class` / `itcl::class`, itcl `common`) and namespace
  variables (`variable` in `namespace eval`, not in procs).
- Outline: one line per class and per namespace. The `oo::define` and `oo::objdefine` commands of a class, and the
  `namespace eval` commands of a namespace, are shown in a single node with all their methods and procs (in
  file order), the one of the `oo::class` when the file has it, even when the class is created inside a
  `namespace eval` and the `oo::define` commands are outside it. Before, each command had its own node.
- `oo::define` / `oo::objdefine` of a class created in another file: the Outline node shows where the class is
  created (`oo::define · shapes.tcl:11`), Go to Definition and Find All References work on the class name, and
  the methods are listed as `Class::method` in Go to Symbol in Workspace.
- Go to Symbol in Workspace (`Ctrl+T`): namespaces, forwards, `self` methods and `oo::objdefine` methods are listed
  too, and the query matches its letters in order, case ignored (`gper` finds `geo::perimeter`), as VS Code does
  elsewhere. Before, only procs, methods and classes, and only names containing the query as is.

## 0.4.4

- Debugger: a program that loads precompiled packages (tbcload) starts again without breakpoints. Since 0.3.15
  it closed right after the start, with nothing in the Debug Console: the debugger read the frames of the
  precompiled code below each proc it defines, which ends the process.
- Debugger: a proc defined by precompiled code (tbcload) is no longer looked up in the text of its file. Since
  0.3.15 the debugger searched the bytecode of `tbcload::bceval` (often megabytes) again for every proc it
  defines, at every program start, even without breakpoints.

## 0.4.3

- Debugger: with *Continue* and a breakpoint outside procs, `package require` runs without tracing each command
  of the package (and of its precompiled code): loading a package is as fast as without the debugger (a package
  of 300 000 commands: 15 s before, 0.2 s now). Breakpoints in the package's procs and in the files it sources
  are still hit.

## 0.4.2

- Debugger: a program that loads precompiled code (tbcload / TclPro bytecode, such as a package whose files are
  compiled) no longer stops right at the start with `key "cmd" not known in dictionary`: Tcl gives the frames of
  such code no command text, and the debugger now accepts them (since 0.3.15).

## 0.4.1

- SQLite queries: when VS Code refuses to write `tcl.sqlite.database` ("not a registered configuration", seen just
  after installing or updating the extension without reloading the window), the chosen database is still used for
  the workspace, and a message offers to reload the window so the setting can be saved.
- SQLite queries: *Run SQL* and `Tcl: Run SQLite Query` also work for `query` and `query1` calls
  (`$db query {...}`, `db query1 -opt "..."`), like `eval`.

## 0.4.0

- Run the SQLite queries of a Tcl file from the editor: `Tcl: Run SQLite Query` (context menu, command palette)
  and a *Run SQL* CodeLens above each `db eval|onecolumn|exists {...}` call. A panel shows the variables
  (bound parameters `:id` `$id` `@id` and Tcl substitutions such as `$table`), the final SQL, the rows, the time and
  the error, and the query plan (*Explain query plan*). By default nothing is written: *Run and roll back* and
  *Apply changes* are explicit modes.
- `Tcl: Select SQLite Database...` and the settings `tcl.sqlite.database`, `tcl.sqlite.maxRows`,
  `tcl.sqlite.codeLens`, `tcl.sqlite.timeout`. Queries run with the configured `tclsh` and its `sqlite3` package.

## 0.3.15

- Debugger: logpoints. A logpoint writes its message to the Debug Console, with Tcl substitutions done in the
  frame of the line (`i=$i [llength $items]`), and the program goes on.
- Debugger: hit counts on breakpoints: `5` (5th hit only), `>= 5`, `> 5`, `<= 5`, `< 5`, `== 5`, `% 5`
  (every 5th hit). With a condition, only the hits where it holds count. An invalid hit count is shown as an
  unverified breakpoint.
- Debugger: data breakpoints (*Break on Value Change / Read / Access* in the Variables view) on global and
  namespace variables, array elements, whole arrays and local variables of the running proc, with conditions
  and hit counts. They use Tcl variable traces: the program runs at full speed. Global and namespace ones are
  kept for the next sessions.
- Debugger: a breakpoint in a proc defined in a `namespace eval` block could be missed after an earlier stop in
  another proc (Tcl then gives the proc's body no file).

## 0.3.14

- Debugger: a breakpoint in a method reached after a recursive walk that the method runs (methods of a class
  with a breakpoint, called through `my`) is hit at full speed: the walk was traced command by command
  (16 383 calls: 17 s, now well under a second). The same for *Step Over* on such a call.

## 0.3.13

- Debugger: *Step Over* / *Step Out* stop on a breakpoint in a method that the call reaches, as *Continue* does,
  at the same cost: only that method's own commands are traced, the calls it makes still run untraced.

## 0.3.12

- Debugger: *Step Over* on a line that calls a method with TclOO `next` (`set r [next]`) stops once on the next
  line (it stopped a second time on the same line).
- Debugger: in the Variables view, Globals is read at every stop, as before (never while the program runs).
- Known limit: during *Step Over* / *Step Out*, a breakpoint in a method that the call reaches is not hit (the
  call runs untraced, at full speed).

## 0.3.11

- Debugger: *Step Over* runs the call at full speed again, with everything it calls: a recursive walk through
  the methods of a class that has a breakpoint in one of its methods (16 383 calls: 0.25 s) no longer turns
  tracing on at each method call, and no longer fails with `command count limit exceeded`. Since 0.3.9 a trace
  on `uplevel` also traced the scripts that the call ran with `uplevel`; it is removed: a proc or method that
  runs its script argument with `uplevel` is stepped over as a whole (the body of `db eval` is still stepped
  line by line).
- Debugger: the command count limit that lets Pause stop a running program is set again from the actual
  command count after the debugger reads VS Code's requests.

## 0.3.10

- Debugger: *Step Over* and *Step Into* in the script passed to a command (body of `db eval` ...) stop on every
  line of the script: also on the lines inside an `if` of the script, and on the lines after a command
  continued over several lines with a backslash (they were skipped, so stepping seemed to leave the script
  after its first lines). Also in a method defined in another file, and with *Uncaught Errors* on.

## 0.3.9

- Debugger: the script passed to a command (body of `db eval`, of `db transaction`, of a proc or method that
  runs it with `uplevel`) is stepped like the body of a proc or a loop: *Step Over* on the command stops on
  each line of the script (on every row of `db eval`), then on the line after the command; *Step Into* also
  stops on each line and enters the procs and methods that a line calls; *Step Out* from inside the script
  goes to the line after the command. Before, *Step Over* ran the whole script.
- Debugger: in top-level code (outside procs), *Step Into* on `db eval` stops on the lines of its body (it
  went straight to the first proc or method that the body calls), and the call stack shows the line of the
  body that made the call.

## 0.3.8

- Debugger: *Step Into* enters the scripts passed as arguments: the body of `db eval` (sqlite3, once per row),
  of `db transaction`, and of the program's procs and methods that run a script with `uplevel` (it stops on
  the lines of the script, with the row's columns as variables). Breakpoints inside these scripts are hit
  (before, their commands counted as being on the line of the command). *Step Over* on such a command runs
  the whole script; inside the script it stops on its next line, then after the command; *Step Out* leaves
  the script.
- Debugger: TclOO `next` (superclass and mixin methods, methods of the same name in several classes and files):
  a breakpoint in a method reached by `next` is hit (it was missed when the object's class defines a method of
  the same name); *Step Out* of such a method stops in the method that called `next` (it went on to the caller
  of that method, or to the end); *Step Over* on a `next` call stays in the method (it entered the method
  called).

## 0.3.7

- Debugger: *Step Over* / *Step Out* run the calls they step over without tracing them, also the program's own
  procs (not only libraries), and so does *Continue* from a breakpoint in a TclOO method for the calls that the
  method makes (a mixin method calling 400 000 iterations of the program's code: 10.6 s before, 0.3 s now;
  0.04 s natively). Procs and methods with breakpoints still stop. A breakpoint outside procs and methods in a
  script run during such a call (`uplevel`, event loop) is not hit meanwhile. After a call to another method
  of the same class (TclOO `next` in the debugger's filter), the following breakpoints of the method are hit.
- Debugger: much faster with *Uncaught Errors* while the whole program is traced (breakpoint outside procs,
  stepping): errors raised and caught by the program cost about 20 times less (5000 caught errors: 74 s in
  0.3.6, 15 s in 0.3.4, 4 s now). Since 0.3.6 the procs defined while everything is traced are known to the
  debugger, so their errors were all checked; the check now runs without the trace seeing its own commands,
  and its results are cached.

## 0.3.6

- Debugger: fixes a regression of 0.3.5 at startup. Procs that a package defines from a script without a file
  (a DLL's init script, `eval`) were taken for procs of the program's file, at the line of its
  `package require`, and with a breakpoint outside procs *Uncaught Errors* could stop on errors that the
  program or its packages handle (such as a file not found). Errors are again handled as in 0.3.4 when a
  breakpoint is outside procs.

## 0.3.5

- Debugger: *Step Over* on a line with `puts` stops once (it stopped two more times on the same line, for the
  output sent to VS Code).
- Debugger: *Step Over* / *Step Out* no longer stop inside a script that the called proc runs with `uplevel`
  (nor in Tk binding scripts run with `uplevel #0`).
- Debugger: the program goes on when you continue after a stop on an error with a breakpoint outside procs
  (it could hang).
- Debugger: an error raised in a package during *Step Over* stops on the line of the program that called it,
  with its stack (it stopped on the proc's first line, or not at all).

## 0.3.4

- Debugger: a breakpoint in a TclOO method (also of a mixin) is reached much faster when the method first
  calls library code: the packages it calls are no longer traced (checksum of 30 000 characters in a
  package before the breakpoint: 5.6 s before, 0.1 s now; 62 s before with *Uncaught Errors* on a package
  that catches errors).
- Debugger: stopping no longer slows down with big values in the variables: values over 2000 characters are
  cut in the Variables view (the Debug Console shows the whole value), and control characters (ANSI colour
  codes, binary data) are escaped in linear time (10 000 escape characters: 1.6 s before, 2 ms now).

## 0.3.3

- Debugger: *just my code* (`"justMyCode": true` by default, `"userCodeFolders"`, default: the workspace
  folders). Packages and libraries outside the program's folders (`package require`, DLLs and their Tcl
  scripts) are not debugged: *Step Into* does not enter them, *Step Over* runs a call into them at full speed
  (50 ms call: 14 s before, 0.14 s now), and an error raised in them stops in the program's code.
- Debugger: a breakpoint in a TclOO method only traces that method while it runs, no longer the whole program
  (2000 method calls into a package with a breakpoint in another method: 23 s before, 0.1 s now; natively 0.025 s).
- Debugger: *Uncaught Errors* / *All Errors* cost much less when library code raises and catches errors.
- Debugger: about 40 ms less per stop and step on Linux (up to 200 ms on Windows): the adapter acknowledges the
  agent's messages at once instead of waiting for TCP delayed acknowledgement.

## 0.3.2

- Debugger: a program that creates its own interpreters (`interp create`, `interp create -safe`, then
  `interp eval`) no longer fails with `command count limit exceeded` under the debugger. Tcl gives a new
  interpreter the command limit of its parent (here the debugger's limit, which serves Pause), with no room
  left; the debugger now removes that limit from every interpreter the program creates.

## 0.3.1

- Debugger: stops on errors. *Uncaught Errors* (Breakpoints view, on by default) stops where an error is raised
  when no `catch` / `try ... on error` handles it (or, in an event handler, no `bgerror` handler of the
  program), with the stack and variables of the proc that raised it; *All Errors* also stops on caught errors.
  The error message, `errorCode` and error trace show in the editor (exception info).
- Debugger: keyboard input. While the program runs, text typed in the Debug Console goes to its stdin; with
  `"console": "integratedTerminal"` (or `"externalTerminal"`) the program runs in a terminal, which is its stdin
  and stdout.
- Debugger: much faster. While the program runs freely, only the procs that hold a breakpoint are traced;
  the rest of the program, the Tcl / Tk library and packages run at full speed, and so does the whole program
  when there is no breakpoint (reference script: 12.9 s in 0.3.0; now 0.04 s with a breakpoint in a proc and
  0.03 s without breakpoint, 0.035 s without the debugger). When everything has to be traced (stepping,
  breakpoints outside procs), each traced command costs about 3 to 10 times less than before.
- Debugger: Pause and breakpoint changes take effect within milliseconds, also in a busy loop that is not
  traced (the program runs in a child interpreter with a command count limit whose callback reads requests).
- Debugger: the error trace of an uncaught error keeps the `(file "..." line N)` line of the script.
- Highlighting: a name that only contains the letters `db` inside a word (`$sandbox eval {...}`, `feedback`,
  `$odbc`) is no longer taken for an SQLite handle; `db` must be a word of the name (`db`, `db2`, `user_db`,
  `userDb`, `dbConn`, `myDB`, `appdb`).

## 0.3.0

- Language server written in Tcl (`lsp/server.tcl`, pure Tcl 8.6, standard LSP over stdio), started with the configured `tclsh`.
- Outline and workspace symbols: `namespace eval`, `proc`, `oo::class` / `itcl::class` (methods, constructor, destructor), `oo::define`.
- Go to definition and find references for procs and methods across the workspace, following Tcl name resolution.
- Hover with the proc signature and its leading comment, or the built-in synopsis.
- Completion of commands, `$` variables and subcommands.
- Diagnostics: unclosed braces / brackets / quotes (with the likely unclosed block), unknown commands, wrong number of arguments.
- Settings `tcl.languageServer.*`, command `Tcl: Restart Language Server`.
- Debugger fix: changing breakpoints right before the program ends no longer shows an error.
- Releases: GitHub Releases with the `.vsix` attached, built by CI on a `v*` tag.

## 0.2.0

- Debugger (Debug Adapter Protocol, built in, no extra dependency): `launch` configurations of type `tcl` for tclsh and wish,
  F5 on a Tcl file without `launch.json`, commands `Tcl: Debug File with tclsh` / `with wish (Tk)`.
- Breakpoints with conditions, step over / into / out, pause, call stack (procs, namespaces, Tk callbacks).
- Variables: locals and globals; arrays, dicts and nested lists expandable; `upvar` / `global` / `variable` links; editable scalars and array elements; hover, watch and Debug Console evaluation in the selected frame.
- Program stdout / stderr in the Debug Console; error trace and exit code on uncaught errors.

Also in 0.2.0 (v0.1 test pass):

- Fix: a `[` or `"` inside braces (`set open {[}`, `set q {"}`) no longer breaks highlighting for the rest of the file.
- Fix: comments right after the `{` of a script body (`if {$x} { # note`) are highlighted; comments inside braces stop at the closing `}`.
- Fix: a comment ending with `\` continues on the next line, as in Tcl.
- Fix: builtins, Tk commands and keywords are highlighted only where a command starts (`puts after`, `set text ""`, `dict set` no longer colour the argument).
- Fix: `--` SQL comments in `"..."` bodies no longer stop at an escaped `\"`; in `{...}` bodies they no longer stop at `"`.
- Fix: `#!/bin/sh` scripts are no longer opened as Tcl.
- SQL: `sqlite3 db file`, `db transaction`, `db close` and the other connection methods are highlighted; multi-line queries in `set sql {` / `set query "` (variable name containing sql, query or stmt).
- SQL is highlighted only for database handles (name containing `db`, any case: `db`, `$db`, `$mDb`, `$::app::db`), for `eval`, `onecolumn`, `exists`, `query`, `query1`. Other handles (`$c eval {...}`, `$interp eval`) are Tcl.
- New: expr operators (`eq`, `ne`, `in`, `ni`, `&&`, `**`, ...) and math functions in `expr`/`if`/`while` conditions; Tk events (`<Control-s>`, `<<ComboboxSelected>>`); `%W`-style substitutions in `bind` scripts.
- Fix: Run File with wish never finished on Windows (VS Code does not see a GUI program exit): wish now runs through a small tclsh launcher that waits for it, passes stdout/stderr through and returns its exit code. Run File also listens for the task end before starting it.
- CI: checks that wish exits and that its `puts` output reaches stdout; actions updated to Node 24 versions.
- Clearer error when `tcl.tclshPath` / `tcl.wishPath` points to a missing file.
- Tests: grammar edge cases, snippet bodies checked with `info complete`, run with spaces in paths, run with wish, shebang detection.

## 0.1.0

- Tcl/Tk language registration (`.tcl`, `.tk`, `.tm`, `.itcl`, `.itk`, shebang detection).
- TextMate grammar: Tcl 8.6 commands, TclOO / Itcl, Tk widgets and commands, variables, command substitution, strings, comments, options, widget paths.
- Embedded SQLite SQL highlighting in `db eval|onecolumn|exists` (any handle, including `$mDb`) and in `set sql {SELECT ...}`.
- Language configuration: `#` comments, brackets, auto-closing, indentation.
- Snippets for Tcl, TclOO, Tk and SQLite.
- Commands: run file with tclsh / wish, show interpreter version.
