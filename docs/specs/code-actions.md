# Spec: code actions / quick fixes

Status: v1, for 0.6.0. Implementation and tests are written separately from this document: anything a
test can observe is specified here with exact titles, kinds and edits.

## 1. Goal

Offer one-click fixes for the linter's diagnostics (`docs/specs/linter.md`) and two "source" actions on
`package require`, through the LSP request `textDocument/codeAction`.

## 2. Files

| File | Content |
|------|---------|
| `lsp/codeactions.tcl` | All logic (namespace `::tcllsp::codeactions`). Pure Tcl 8.6, sourced by `server.tcl` after `lint.tcl`. |
| `lsp/server.tcl` | Glue only: `source`, `codeActionProvider` capability, dispatch of `textDocument/codeAction`. |
| `src/lsp/client.ts` | VS Code provider; passes the diagnostics' `code` both ways. |
| `src/test/unit/codeactions.test.ts`, `test/fixtures/codeactions/**` | Tests (written by the test author). |

## 3. Protocol

- `initialize` result: `codeActionProvider` = `{"codeActionKinds": ["quickfix", "source"]}`.
- Request params: `textDocument.uri`, `range`, `context.diagnostics`, optional `context.only`.
  Response: array of `CodeAction` (empty array when nothing applies, never `null`).
- Each action has `title`, `kind`, `edit` (a `WorkspaceEdit` with `changes: {<uri>: [TextEdit...]}`) and, for
  quick fixes, `diagnostics: [the diagnostic it fixes]`. No `command`. `isPreferred: true` only on the
  single obvious fix (see table).
- A quick fix is built from a diagnostic of `context.diagnostics` whose `code` is listed in §4 and whose
  range intersects the request `range` (all of `context.diagnostics` are considered; the client already
  filters). The document text is the server's current text. Unknown document: `[]`.
- `context.only`: when present, an action is returned only if one of the requested kinds equals the action's
  kind or is a dot-prefix of it (`source` matches `source.sortPackageRequire`).
- Titles are English. Kinds: `quickfix` for §4, `source.sortPackageRequire` and
  `source.removeDuplicatePackageRequire` for §5.

## 4. Quick fixes

Notation: "line" = a line of the document without its end of line; `EOL` = the document's line ending
(`\r\n` if the text contains `\r\n`, else `\n`). Edits never change existing line endings and every inserted
line break is `EOL`. All offsets are character offsets as in the rest of the server.

| Code | Title | Edit |
|---|---|---|
| TCL001 `missing close-brace` and the hint `this block is probably the one missing its close-brace...` | `Insert missing '}'` (preferred) | see 4.1 |
| TCL001 `missing close-bracket` | `Insert missing ']'` (preferred) | insert `]` at the end of the line holding the diagnostic's start, trailing blanks excluded |
| TCL001 `missing close-quote` | `Insert missing '"'` (preferred) | same position rule as the bracket, inserts `"` |
| TCL001 other messages (`incomplete script`) | none | |
| TCL002 | `Wrap expression in braces` (preferred) | see 4.2 |
| TCL004 | `Declare global <var>` and `Declare variable <var>` | see 4.3 |
| TCL005 | `Add package require <pkg>` | see 4.4 |
| TCL005 | `Replace with <cmd>` (up to 3, nearest first) | see 4.5 |
| any `TCL\d+` (TCL001..TCL005, TCL100..TCL102) | `Ignore <CODE> on this line` | see 4.6 |

### 4.1 TCL001 close-brace

The brace is `B`: the diagnostic's start when it is the hint; for `missing close-brace` it is the offset
returned by the analysis' `BraceHint` for the diagnostic's start (the unclosed block that its indentation
suggests), or the diagnostic's start when there is none. Let `I` be the indentation (leading blanks) of the
line holding `B`.

- Scan the lines after the line of `B`, skipping blank ones, up to the first non-blank line whose indentation is
  `<= I` and that does not start with `}` (or to the end of the document). The fix inserts `EOL` + `I` + `}` at
  the end of the last non-blank line before it (at least `B`'s own line).

No action when `B` is in a comment line (Tcl counts its braces): the comment is what must change.

The inserted `}` is therefore on its own line, indented like the line that opens the block.

### 4.2 TCL002 unbraced expr

The diagnostic range covers the argument words. Let `X` be that text with trailing blanks removed. The action
is offered only when it is safe: `X` contains no `{`, `}`, `"`, `\` and no line break, and `X` is not a single
bare substitution (`$x`, `${x}`, `$x(i)`, `[cmd]`: bracing would stop re-evaluating the value).
Edit: insert `{` at the start of the range and `}` after `X` (two zero-width edits).

### 4.3 TCL004 read before set

`<var>` is taken from the message (`variable "<var>" is read before it is set`). The target is the innermost
proc body (analysis scope with a proc) containing the diagnostic. Not found: no action.
The new line is `global <var>` / `variable <var>`, inserted:

- multi-line body: as a new line after the line holding the opening `{`, indented like the first non-blank
  line of the body (or the proc line's indentation plus four spaces when the body is empty);
- one-line body: right after the opening `{`, as `global <var>; `.

### 4.4 TCL005 missing package

A table maps commands to packages (`::tcllsp::codeactions::RegisterPackage pattern package`, a glob
`string match` pattern on the command name without leading `::`; later registrations are consulted first,
so another module can enrich or override it). Built-in entries: `sqlite3` → sqlite3, `http::*` → http,
`msgcat::*` and `mc`, `mcset`, `mcmax` → msgcat, `dom`, `domNode`, `expat`, `tdom` → tdom,
`base64::*`, `md5::*`, `sha1::*`, `sha256::*`, `crc32::*`, `json::*`, `csv::*`, `cmdline::*`, `fileutil::*`,
`textutil::*`, `uri::*`, `uuid::*`, `logger::*`, `ncgi::*`, `html::*`, `yaml::*` → the package of
the same name as the namespace (`json::*` → json, `struct::list`, `struct::set`, ... → the package of that name). Nothing is offered when that package is already required in the file.

Edit, the line `package require <pkg>`:

- after the last existing top-level `package require` command (its line, continuation lines included):
  inserted as a new line;
- otherwise at the start of the first line that is neither blank nor comment, after the shebang and the
  leading comment/blank lines (the new line is followed by `EOL`);
- a file made only of comments/blank lines: appended at the end.

### 4.5 TCL005 near miss

Candidates: built-in commands, procs/classes defined in the document and in the workspace index. The name of
the diagnostic is the unknown command. Levenshtein distance `<= 2` (`<= 1` when the name has 4 characters or
fewer), distance 0 excluded, nearest first then alphabetical, three at most. Edit: replace the diagnostic's
range by the candidate.

### 4.6 Ignore

`Ignore <CODE> on this line`, for the line holding the diagnostic's start:

- the line already has a `# lint-ignore <codes>` comment: append ` <CODE>` after the last code (no action if
  the comment has no code: it already ignores everything);
- the line is a comment-only line or ends with a backslash: insert `# lint-ignore <CODE>EOL` on a new line
  above it, with the same indentation;
- otherwise: append ` ;# lint-ignore <CODE>` at the end of the line.

## 5. Source actions

Both work on the document's *top-level* `package require` commands: single-line commands starting in
column 0 (`package require <name> ?version?`, `-exact` allowed).

- `Sort package require`, kind `source.sortPackageRequire`: inside each run of consecutive such lines,
  sort by package name (case-insensitive, `-dictionary`), ties by the whole line; one edit per run replacing
  the run. No action if every run is already sorted.
- `Remove duplicate package require`, kind `source.removeDuplicatePackageRequire`: delete the later lines
  that repeat an earlier one (same words, whitespace-insensitive), the line's end of line included. No action
  without duplicates.

Without `context.only` these actions are returned only when the request range touches a `package require`
line; with a matching `only` they are returned for the whole document.

## 6. Properties

- Minimal edits, never touching text outside the ranges described above.
- Two diagnostics leading to the same title and edits (the close-brace error and its hint) give one action.
- Idempotent: an action is computed from the current text; after applying it the same action is no longer
  offered (the diagnostic disappears, or the source action has nothing to do).
- Line endings preserved: the server reads CRLF text as LF (as before) and remembers `eol` (`\r\n` when the
  text sent by the client contains one) in its document record; every inserted line break is that `eol`, and text
  inserted at "end of line" goes before the `\r`.
