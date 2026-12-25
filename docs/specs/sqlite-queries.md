# Spec: run the SQLite queries of a Tcl file from the editor

Status: v1, for 0.4.0. Owner of this spec: the orchestrator. Implementation and tests are written
separately from this document: anything a test can observe is specified here, with exact names.

## 1. Goal

A Tcl/Tk developer who uses the `sqlite3` package writes queries such as
`db eval {SELECT ... WHERE id = :id}` or `$mDb eval "SELECT [join $cols ,] FROM $table"`.
They want to run one of these queries against a real database file, from VS Code, without running
their program: fill in the variables, see the final SQL, run it, read the rows, the time it took and
the error if any, and see the query plan. By default nothing is written to the database.

Execution uses the configured `tclsh` with its `sqlite3` package (same resolution as *Run File*), so no
new dependency. Everything runs on Windows (CI is Windows) as well as Linux/macOS.

Out of scope for v1: editing rows, schema browser, autocompletion of table names, queries passed through
procs (`proc q {sql} { db eval $sql }`), `db eval` with `-withoutnulls` semantics in the results.

## 2. Files and ownership

| File | Content |
|------|---------|
| `src/sqlite/extract.ts` | Pure functions (no `vscode` import): finding queries in Tcl text, analysing variables, building the final SQL. |
| `src/sqlite/runner.ts` | Runs a request through `tclsh` + `resources/sqlite-runner.tcl` (no `vscode` import). |
| `resources/sqlite-runner.tcl` | The Tcl side: opens the database, binds the variables, runs, prints JSON. |
| `src/sqlite/panel.ts`, `src/sqlite/index.ts` (names free) | VS Code side: commands, CodeLens, webview panel, stored values. |
| `src/extension.ts`, `package.json`, `README.md`, `CHANGELOG.md` | Registration, contributions, docs. |
| `src/test/unit/sqlite.test.ts`, `src/test/suite/sqlite.test.ts`, `test/fixtures/sqlite/**` | Tests and their fixtures (written by the test author only). |

`debugger/` and `src/debugger/` are not touched.

## 3. Finding queries: `src/sqlite/extract.ts`

```ts
export type SqlQuoting = 'braced' | 'quoted';
export type SqlMethod = 'eval' | 'onecolumn' | 'exists' | 'query' | 'query1';

export interface SqlQuery {
  handle: string;        // handle word as written: "db", "$mDb", "$::app::db", "::db"
  method: SqlMethod;
  quoting: SqlQuoting;   // quoting of the SQL text itself (of the `set` value when viaVariable)
  start: number;         // offset of the first character of the handle word
  sql: string;           // raw text between the delimiters, unchanged (no unescaping)
  sqlStart: number;      // offset of the first character of `sql` in the document
  sqlEnd: number;        // offset just after the last character of `sql` (before the closing } or ")
  viaVariable?: string;  // set when the SQL argument is `$name`: the variable name ("sql", "::app::q")
}

export function findQueries(text: string): SqlQuery[];
```

Rules (offsets are UTF-16 code unit offsets into `text`, as JavaScript strings index):

1. **Command position.** A call is recognised only where a Tcl command starts: at the beginning of a line
   (after spaces/tabs), after `;`, after `[` or after `{` (each optionally followed by spaces/tabs).
   Lines whose first non-blank character is `#` are comments: nothing on them is recognised.
   Text inside a braced SQL argument already found is not searched again.
2. **Handle.** The first word is the handle: optional `$`, then a Tcl name
   `(?:::)?(?:[A-Za-z_]\w*::)*[A-Za-z0-9_]+`. It is a database handle when either
   - its last name component matches the grammar's rule
     `[A-Za-z0-9_]*(?:(?<![A-Za-z])db(?![a-z])|db(?![\w])|(?<![A-Z])D[bB](?![a-z]))[A-Za-z0-9_]*`
     as a whole (`db`, `db2`, `db_main`, `dbConn`, `user_db`, `userdb`, `mDb`, `userDb`, `DB`, `myDB`;
     not `sandbox`, `feedback`, `odbc`, `interp`), or
   - the same file has a command `sqlite3 NAME ...` and the handle's name (without `$` and leading `::`)
     equals NAME (so `sqlite3 store app.db` makes `store eval {...}` a query).
3. **Method.** The second word is `eval`, `onecolumn`, `exists`, `query` or `query1` (the last two, from
   wrappers of the SQLite interface, are highlighted as SQL by the grammar too). For `eval`, `query` and
   `query1`, any number of words
   starting with `-` (such as `-withoutnulls`) may come before the SQL argument.
4. **SQL argument.**
   - `{...}`: braces balance as in Tcl (a brace preceded by an odd number of backslashes does not count).
     `quoting = 'braced'`.
   - `"..."`: ends at the first `"` not escaped by a backslash and not inside a `[...]` command
     substitution (brackets nest; inside brackets, braces and quotes nest as in Tcl).
     `quoting = 'quoted'`.
   - `$name` or `${name}` (a single word, nothing else): the query is resolved through the last command
     `set name {...}` or `set name "..."` that starts **before** `start` in the same text (command position
     as in rule 1, name compared without a leading `::`). The result has `viaVariable = name`, and `sql`,
     `sqlStart`, `sqlEnd`, `quoting` describe the value of that `set`. If no such `set` exists, the call
     is not returned.
   - Anything else (a bare word, `[...]`): the call is not returned.
   - An unterminated brace or quote: the call is not returned, and the search goes on after the handle.
5. Results are in document order of `start`. A call inside a `[...]` of another command
   (`set n [db onecolumn {SELECT 1}]`) is found. Calls inside the body script of `db eval {...} row {...}`
   or `db transaction {...}` are found too.

```ts
export interface SqlParam {
  name: string;                 // Tcl variable name without prefix: "id", "a(b)", "::ns::x"
  prefixes: Array<'$' | ':' | '@'>; // prefixes seen, in order of first appearance, no duplicates
  offsets: number[];            // offsets in `sql` of each occurrence (at the prefix character)
}
export interface TclSubstitution {
  text: string;                 // exactly as written: "$table", "${t}", "$a(x)", "[join $cols ,]"
  kind: 'variable' | 'command';
  offsets: number[];            // offsets in `sql` of each occurrence
}
export interface SqlAnalysis {
  params: SqlParam[];               // in order of first appearance
  substitutions: TclSubstitution[]; // in order of first appearance, grouped by identical `text`
}

export function analyzeSql(sql: string, quoting: SqlQuoting): SqlAnalysis;
export function buildSql(sql: string, quoting: SqlQuoting, values: Record<string, string>): string;
export function hasTransactionControl(sql: string): boolean;
```

**SQL lexical regions.** When looking for parameters, these regions of the SQL are skipped: string
literals `'...'` (with `''` inside), quoted identifiers `"..."`, `[...]` and `` `...` ``, line comments
`-- ...` up to the end of line, block comments `/* ... */` (unterminated: up to the end).

**Bound parameters** (`params`). SQLite's Tcl interface binds `$x`, `:x` and `@x` to the Tcl variable `x`.
A parameter is a prefix character `$`, `:` or `@` outside the skipped regions, followed by a name:
one or more of `[A-Za-z0-9_]` or `::`, optionally followed by `(` ... `)` (up to the first `)`; included
in the name). A `:` immediately followed by `:` at the start does not start a `:` parameter (`::x` is not
`:x`; but `$::x` is the `$` parameter `::x`). A prefix with no name character after it is not a parameter.
`$x`, `:x` and `@x` with the same name are one `SqlParam`.
- In `braced` SQL, all three prefixes are parameters.
- In `quoted` SQL, `$` belongs to Tcl: a `$` is a parameter only when written `\$` (Tcl turns it into a
  literal `$`); then the offset is that of the `$`. `:x` and `@x` outside skipped regions and outside
  Tcl substitutions are parameters.

**Tcl substitutions** (`substitutions`, only for `quoted` SQL; always empty for `braced`). Scanning the raw
text left to right, ignoring SQL regions (Tcl substitutes inside SQL literals too):
- a backslash escapes the next character (`\$`, `\[`, `\\`, `\"` ... are not substitutions);
- `$` followed by a Tcl name (`[A-Za-z0-9_]` and `::` sequences, at least one character), optionally
  followed by `(index)` where the parentheses balance → `kind: 'variable'`, text up to and including `)`;
- `${...}` up to the first `}` → `kind: 'variable'`;
- `[...]` with nested brackets, braces and quotes balanced as in Tcl → `kind: 'command'`;
- a `$` followed by neither a name character nor `{` is a literal `$`.

**`buildSql`** returns the SQL text that SQLite would receive:
- `braced`: `sql` unchanged.
- `quoted`: each Tcl substitution is replaced by `values[text]` (empty string when missing); backslash
  sequences are processed as Tcl does in a quoted word: `\n` newline, `\t` tab, `\r`, `\\` → `\`,
  `\"` → `"`, `\$` → `$`, `\[` → `[`, `\]` → `]`, backslash-newline plus following spaces/tabs → one
  space, any other `\c` → `c`. Values are inserted as is (not re-escaped).

**`hasTransactionControl`** is true when a statement of the SQL (statements split on `;` outside skipped
regions) starts, after spaces and comments, with `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT` or
`RELEASE` (any case, whole word). The pieces of a `CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ...; END` up to
and including the `END` piece are not statements of their own.

## 4. Running: `src/sqlite/runner.ts` and `resources/sqlite-runner.tcl`

```ts
export type RunMode = 'readonly' | 'rollback' | 'commit';
export type ParamType = 'auto' | 'text' | 'integer' | 'real' | 'null';

export interface RunParam { name: string; value: string; type: ParamType }
export interface RunRequest {
  database: string;      // absolute path of an existing database file
  sql: string;           // final SQL (after buildSql)
  params: RunParam[];    // bound parameters (names as in SqlParam.name)
  mode: RunMode;
  explain?: boolean;     // run EXPLAIN QUERY PLAN instead (§4.3)
  maxRows?: number;      // default 500, total over all result sets
}
export interface ResultSet { columns: string[]; rows: Array<Array<string | null>> }
export type RunResult =
  | { ok: true; results: ResultSet[]; truncated: boolean; changes: number;
      elapsedMs: number; sqliteVersion: string; mode: RunMode; explain: boolean }
  | { ok: false; error: string };

export interface RunOptions { timeoutMs?: number; runnerPath?: string }
export function runQuery(tclsh: string, req: RunRequest, opts?: RunOptions): Promise<RunResult>;
```

`runQuery` never rejects: every failure is an `{ ok: false, error }`.

### 4.1 Process and protocol

- Started as `tclsh <runnerPath>` without a shell (`runnerPath` defaults to
  `path.join(__dirname, '..', '..', 'resources', 'sqlite-runner.tcl')`, i.e. `resources/` at the extension
  root from `out/sqlite/runner.js`).
- The request is written to stdin as one JSON object, UTF-8, then stdin is closed. The runner reads
  everything (`fconfigure stdin -encoding utf-8 -translation binary` or equivalent), and writes exactly one
  JSON object, UTF-8, on stdout, then exits 0. JSON in the runner: `source` the extension's
  `lsp/json.tcl` (path relative to the runner script), with `json::decode` and the `json::` writers.
  On the JSON wire, a request param is `{"name":..,"value":..,"type":..}`.
- Timeout: `timeoutMs` default 30000. When it expires the process is killed and the result is
  `{ ok: false, error: 'Query timed out after N s' }` (N = timeoutMs/1000, integer).
- tclsh cannot be started (ENOENT ...): `error` contains the path of tclsh.
- The runner's stdout is not valid JSON or the process exits non-zero without JSON: `error` holds the
  stderr text (or "SQLite runner failed").

### 4.2 Runner behaviour

1. `package require sqlite3`; failure → `{"ok":false,"error":"The sqlite3 package is not available in <tclsh>: <msg>"}`
   (`<tclsh>` = `[info nameofexecutable]`).
2. The database file must exist as a file; otherwise `error` = `Database file not found: <path>`.
   It is never created: open with `-create 0`; `-readonly 1` in `readonly` mode and for `explain`,
   `-readonly 0` otherwise. `db timeout 2000`. `db nullvalue` is set to a unique sentinel so NULL
   is told apart from the empty string.
3. Parameters: for each param, a Tcl variable named `name` is set in the scope where `db eval` runs
   (a proc or `apply` scope; names with `::` are namespace variables: create the namespace; names like
   `a(b)` are array elements). Type conversion of the value:
   - `null`: the variable is left unset (SQLite binds NULL);
   - `integer`: `expr {wide($value)}` (error if not an integer: `Parameter <name>: not an integer: <value>`);
   - `real`: `expr {double($value)}` (same, `not a number`);
   - `text`: the string as is;
   - `auto`: integer when `string is wide -strict`, else real when `string is double -strict`, else text.
   Parameters that are referenced by the SQL but missing from `params` are bound as NULL (SQLite's default).
4. Execution: `db eval $sql row { ... }`. Each row is appended to the current result set; a new result
   set starts when `$row(*)` differs from the current set's columns. Columns of the same name (`SELECT a.id, b.id`)
   keep their own values (write trace on `row`). Values: NULL → JSON `null`; every
   other value → JSON string (integers and reals as Tcl prints them, blobs as their bytes in the string).
   After `maxRows` rows in total, `readonly` mode stops (`break`); `rollback` and `commit` run the script to its
   end without keeping more rows, so that no statement is left out. `truncated` is true only when at least one
   more row existed (exactly `maxRows` rows is not truncated).
5. Modes:
   - `readonly`: run as is on the read-only connection. A write fails with SQLite's own message
     (`attempt to write a readonly database`).
   - `rollback`: `BEGIN`, run, then `ROLLBACK` (also after an error). If the SQL has transaction control
     (§3 `hasTransactionControl`, checked in TS before starting the process), the result is
     `{ ok: false, error: 'Transaction control statements (BEGIN, COMMIT, ...) cannot run in rollback mode' }`
     and nothing runs. If the final `ROLLBACK` fails because no transaction is active (the query ended it), the
     result is an error that says the query ended the transaction.
   - `commit`: `BEGIN`, run, `COMMIT`; on error `ROLLBACK` and report the error. Transaction control in
     the SQL is rejected the same way.
6. `changes`: `[db total_changes]` after minus before (0 in readonly). In `rollback` mode it is the number of
   changes made (and undone).
7. `elapsedMs`: time of the `db eval` only, `clock microseconds` difference / 1000.0, a number.
8. `sqliteVersion`: `[db version]`.
9. An SQL error → `{ "ok": false, "error": <SQLite message> }`, the database is closed.

### 4.3 EXPLAIN QUERY PLAN

With `explain: true` the runner opens the database read-only, and runs `EXPLAIN QUERY PLAN <sql>` for the
first statement only (the TS side cuts the SQL at the first `;` outside skipped regions before sending;
the runner gets that single statement). Result: one result set with columns
`["id", "parent", "notused", "detail"]`. `mode` echoes the request, `changes` is 0.

## 5. VS Code side

### 5.1 Settings (`contributes.configuration`)

| Setting | Type, default | Meaning |
|---------|---------------|---------|
| `tcl.sqlite.database` | string, `""`, scope `resource` | Database file used to run queries. Relative paths are relative to the first workspace folder; `${workspaceFolder}` is replaced. |
| `tcl.sqlite.maxRows` | number, `500`, minimum 1 | Maximum rows shown per run. |
| `tcl.sqlite.codeLens` | boolean, `true` | Show *Run SQL* above each query. |
| `tcl.sqlite.timeout` | number, `30`, minimum 1 | Seconds before a query is stopped. |

### 5.2 Commands (`contributes.commands`, category `Tcl`)

| Command | Title | Behaviour |
|---------|-------|-----------|
| `tcl.sqlite.selectDatabase` | `Select SQLite Database...` | File picker (filters `SQLite: db, sqlite, sqlite3, db3`, `All files: *`); the chosen path is written to `tcl.sqlite.database` at workspace level (global when no folder is open). Returns the path or `undefined`. |
| `tcl.sqlite.runQuery` | `Run SQLite Query` | See 5.3. In the command palette and the editor context menu when `editorLangId == tcl`. |

### 5.3 `tcl.sqlite.runQuery`

Signature: `(uri?: Uri, offset?: number, options?: RunQueryOptions) => Promise<RunResult | undefined>`.

```ts
interface RunQueryOptions {
  params?: Record<string, string | null>;   // by SqlParam.name; null = NULL; type 'auto'
  substitutions?: Record<string, string>;   // by TclSubstitution.text
  mode?: RunMode;                           // default 'readonly'
  explain?: boolean;
  database?: string;                        // overrides the setting for this run
}
```

Which query:
- with `uri` and `offset`: the query of that document whose range `[start, sqlEnd]` contains `offset`
  (CodeLens passes `start`);
- otherwise, from the active editor: if the selection is not empty, the selected text is the SQL
  (`quoting: 'braced'`); else the query whose range contains the cursor; none → information message
  `No SQLite query at the cursor.` and `undefined`.

Database: `options.database`, else the setting; when neither is set, `tcl.sqlite.selectDatabase` is run
first; cancelled → the panel still opens, with a message that a database is needed, and the command
returns `undefined`.

- **With `options`** (programmatic run, used by tests): no user input; the query runs at once with the
  given values (values missing from `options` come from the stored values, else empty string /
  NULL for params). The panel is opened or updated to show the run. Returns the `RunResult`.
- **Without `options`**: the panel opens (or is revealed and switched to this query), with stored values
  prefilled. If the query has no params and no substitutions and a database is set, it runs at once in
  `readonly` mode. Otherwise it waits for *Run*. Returns the result of the immediate run, or `undefined`.
- `commit` mode started from the panel asks first with a modal warning
  (`Apply the changes of this query to <file name>?`, button `Apply`); not asked with `options`.
- No tclsh: the existing `reportMissingInterpreter('tclsh')`, result `{ ok: false, error }`.

### 5.4 CodeLens

When `tcl.sqlite.codeLens` is true, a CodeLens provider for `tcl` documents puts one lens on the line of
each query's `start`: title `$(play) Run SQL`, command `tcl.sqlite.runQuery`, arguments
`[document.uri, query.start]`. Setting changes refresh lenses.

### 5.5 Panel (webview)

One panel at a time (`viewType: 'tcl.sqliteQuery'`, title `SQL: <first 30 chars of the SQL, one line>`),
opened beside the editor, `retainContextWhenHidden`, scripts enabled, strict CSP with a nonce, VS Code
theme colours (`var(--vscode-...)`). Content:

1. **Database**: the path, and a *Change...* button (runs `tcl.sqlite.selectDatabase`).
2. **Variables** table, shown when there is at least one row:
   - one row per bound parameter: name with its prefixes (`:id`), type select (`auto`, `text`, `integer`,
     `real`, `null`), value input (disabled when type is `null`);
   - one row per Tcl substitution: its text (`[join $cols ,]`), a `Tcl` tag, value input (the text to insert).
3. **SQL**: read-only preview of `buildSql(...)` with the current values, updated as the user types.
4. **Mode** select: `Read only` (`readonly`, default), `Run and roll back` (`rollback`),
   `Apply changes` (`commit`). Buttons **Run** and **Explain query plan**. Enter in a value input runs.
5. **Result**: for success, a line `N rows · X ms` (plus `· truncated at maxRows` and `· C changes` when
   relevant; for rollback `· C changes rolled back`), then one HTML table per result set (NULL shown as a
   dimmed `NULL`), or `No rows` when there are none. For explain, the plan as an indented tree built from
   `id`/`parent` showing `detail`. For an error, the message in the error colour; when a `readonly` run
   fails with `readonly database` in the message, the panel adds a hint to use *Run and roll back*.

All text from the document or the database is HTML-escaped. The webview never runs anything itself: it
posts messages to the extension, which runs the query.

### 5.6 Stored values

In `workspaceState`, key `tcl.sqlite.values`:
- per query, keyed by the SQL text with whitespace runs collapsed to one space and trimmed: the last
  params (value and type), substitutions and mode;
- per name, the last value and type of each parameter name and each substitution text, used to prefill
  a query seen for the first time.
Values are saved at each run (from the panel or with `options`).

### 5.7 Exports for tests

`TclExtensionApi` (returned by `activate`) gets `sqlite: { findQueries, runQuery }` re-exported from the
modules above, so integration tests can reach them.

## 6. Docs

`README.md`: a section *Running SQLite queries* (setting, CodeLens, variables table, modes, explain).
`CHANGELOG.md`: entry `0.4.0`.

## 7. Acceptance (what the tests check)

Unit (mocha, no VS Code; runner tests skipped when no tclsh with sqlite3 is found by
`resolveInterpreter('tclsh', { configured: process.env.TCLSH ?? '' })`):
- `findQueries` on every form of §3 (handles kept/rejected, methods, options, braced/quoted/variable,
  nesting, comments, unterminated, offsets exact).
- `analyzeSql`, `buildSql`, `hasTransactionControl` on the rules of §3.
- `runQuery`: rows and columns, NULL vs empty string, param types, missing params as NULL, readonly refusal,
  rollback leaves the file unchanged and reports changes, commit writes, transaction control refused,
  maxRows truncation, multiple result sets, SQL error, missing database file (and not created),
  explain columns, timeout, bad tclsh path, unicode text round trip.

Integration (VS Code host, `TCLSH` from CI):
- the commands are registered; the settings exist with their defaults;
- the CodeLens provider returns one `Run SQL` lens per query of a fixture, with arguments `[uri, start]`;
- `tcl.sqlite.runQuery` with `(uri, offset, options)` against a fixture database returns the expected rows,
  in each mode, with params and substitutions;
- with `tcl.sqlite.codeLens` false there are no `Run SQL` lenses.
