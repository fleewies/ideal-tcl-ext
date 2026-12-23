# Hover documentation (0.6.0)

Goal: hovering a Tcl or Tk command, a sub-command, a widget option, a package command or a workspace proc shows its
syntax, a short description and a link to the documentation, without network access at run time.

Out of scope: completion, signature help, documentation of Itcl/TclOO methods of the Tcl library, options of `pack`,
`grid`, `place`, `wm` and other commands that are not widgets.

## Files

| File | Role |
|---|---|
| `lsp/hover.tcl` | Language server module, namespace `::tcllsp::HoverDocs`: database loading, lookup, rendering |
| `resources/docs/tcl86.json` | Embedded manual database (generated, committed) |
| `scripts/build-hover-docs.js` | Generator: nroff manual pages of Tcl/Tk 8.6 -> `tcl86.json` |
| `lsp/server.tcl` | Glue: `source`, the setting `hoverManualVersion`, `Hover` calls `HoverDocs::At` first |
| `src/lsp/client.ts`, `package.json` | Setting `tcl.hover.manualVersion` |

## 1. Database (`resources/docs/tcl86.json`)

Built by `node scripts/build-hover-docs.js <manual pages dir>...` from the Tcl and Tk 8.6 manual pages (the `doc/*.n`
files of the source tarballs, or the pages of the Debian packages `tcl8.6-doc` and `tk8.6-doc`). Only pages whose
title is "Tcl Built-In Commands", "Tk Built-In Commands" or "Tk Themed Widget" are used. The file is read once (about
80 ms) shortly after the server starts; a hover that comes first loads it itself.

```json
{"version": "8.6",
 "commands": {"string": {"kind": "tcl", "page": "string", "summary": "Manipulate strings",
     "syntax": ["string option arg ?arg ...?"], "description": "first paragraph, at most 320 characters",
     "subcommands": {"map": {"syntax": ["string map ?-nocase? mapping string"], "summary": "..."}}}},
 "widgets": {"button": {"page": "button", "methods": {"invoke": {"syntax": [...], "summary": "..."}},
     "options": {"-command": "..."}, "standard": ["-activebackground", "..."]}},
 "options": {"-text": "description of the standard option"}}
```

- `kind` is `tcl` (link below `TclCmd/`) or `tk` (`TkCmd/`). `page` is the manual page without extension.
- Command names are the names of the NAME section, without a leading `::` (`oo::class`, `ttk::button`, `tcl::prefix`).
- `subcommands` exists for ensemble-like commands (`string`, `dict`, `info`, `file`, `array`, `namespace`, `chan`,
  `clock`, `after`, `wm`, `winfo`, ...). Keys are the literal sub-command words.
- `widgets` has the Tk and Ttk widget classes; `ttk::widget` holds the options shared by Ttk widgets. `options` holds
  the Tk standard options (page `options`).
- Text is Markdown: bold becomes `code`, italic becomes `_emphasis_`.

## 2. What is shown, where

The word under the cursor is looked up in the innermost command that contains it (parsed with `::tclparse::Command`;
words with substitutions, and brace bodies, are never documentation targets).

| Hovered word | Source | Result |
|---|---|---|
| Command word, built-in with an entry | database | syntax lines, summary and description, link |
| Command word, not known to the workspace, in an analyzed package | `Packages::lookup` | see section 3 |
| Command word, workspace proc, method or class | `ProcDefs` | `proc name {args}` (or `class name`), doc comment, file name |
| Command word, built-in without database entry | `builtins.tcl` | the synopsis of `builtins.tcl` (previous behavior) |
| Second word of a built-in with `subcommands` (`string map`, `dict get`, `info exists`, `file join`) | database | the sub-command syntax and summary, link to the command page |
| Second word of a package command (ensemble sub-command, class method) | `Packages::lookup` | `cmd sub args`, its options, the package footer |
| Second word of `.w`, `$w` or a widget command when the word is a method (`configure`, `cget`, `invoke` ...) | database | method syntax and summary. The class is the widget class when the text has `class .w` (literal path); otherwise `button` is used for `configure` and `cget` only |
| Word starting with `-` (not the first word), command is a widget class, a literal widget path or unknown | database | the option description: options of the class, then Ttk common options, then standard options, then the first widget (alphabetical) that has it |
| Word starting with `-`, command is a package command with that option | `Packages::lookup` | "Option of `cmd`" and the package footer |

Anything else gives no documentation (the previous behavior is kept, `null` when nothing is known).

The hover range is the word (without quotes for quoted words).

## 3. Package commands

For the record of `Packages::lookup name` (see `package-analysis.md`), the card has:

- code block by kind: `proc` -> `proc ns::cmd {a {b 1}}`; `ensemble` -> `cmd subcommand ?arg ...?`; `oo-class` and
  `itcl-class` -> `class name`, `superclass ...` and the constructor usage; `widget` -> `cmd pathName ?options?`;
  `command` -> the name;
- for a proc, the comment lines just before `proc` in the package source (comment markers removed). The sources are the
  files of the package's `pkgIndex.tcl` / `.tm` (`Packages::Resolve`), read and analyzed once per package and kept in
  memory, files over 600 kB are skipped. No comment, no text;
- a list of sub-commands, methods (at most 14 each, then "... n more") and the options (at most 30);
- footer: ``Package `name` version`` and, when known, a documentation link; `_read from the sources_` when the data
  comes from the static analysis.

Documentation links: `sqlite3` -> `https://www.sqlite.org/tclsqlite.html`; `tdom` -> `https://tdom.org/`; `http`,
`msgcat`, `tcltest`, `platform`, `registry`, `dde` -> the Tcl manual page of the package (version setting applies);
a known Tcllib module (`struct::list`, `json`, `md5`, `cmdline` ...) -> the Tcllib index
(`https://core.tcl-lang.org/tcllib/doc/trunk/embedded/md/toc.md`). Other packages have no link.

A proc of the workspace wins over the package of the same name. A package that is not analyzed (pending, failed) gives no
hover.

## 4. Rendering

Markdown: first a ```` ```tcl ```` block with the syntax (one line per form), then the text, then one footer line
(`Tcl manual: [string](url)`, `Tk manual: ...`, `option of `button` · Tk manual: ...`, the file name of a workspace
proc, the package footer). Same layout for all kinds (`HoverDocs::Card`).

Setting `tcl.hover.manualVersion` (`"8.6"` default, `"9.0"`): links are
`https://www.tcl-lang.org/man/tcl8.6/TclCmd/<page>.htm` or `https://www.tcl-lang.org/man/tcl9.0/TclCmd/<page>.html`
(`TkCmd` for Tk). The descriptions always come from the 8.6 manual. Sent to the server as `hoverManualVersion` in
`initializationOptions` / `workspace/didChangeConfiguration`; takes effect at once.

## 5. Constraints

- No network access at run time. Text of CRLF files is handled (offsets are character offsets of the document).
- Less than 20 ms per hover once the database is loaded (the cost is the parse of the command around the cursor, so it
  does not grow with the size of the file beyond the number of calls before the cursor); the first hover of a proc of
  a package also analyzes the sources of that package once.
- The language server never blocks on the database: loading is done once, after the first 300 ms of the server.

## 6. Cases for tests

1. `string map {a b} $x`, cursor on `string` -> syntax `string option arg ?arg ...?`, link `.../tcl8.6/TclCmd/string.htm`.
2. Cursor on `map` -> `string map ?-nocase? mapping string`; `dict get`, `info exists`, `file join` the same way.
3. `button .b -text Hi -command run`: `-text` and `-command` show their descriptions; the same on `.b configure -state x`
   (class inferred from the line `button .b ...`).
4. `.b configure ...`, cursor on `configure` -> `pathName configure ?option? ?value option value ...?`.
5. Package command with a comment before the proc -> signature, `Package `name` 1.2`, comment; ensemble sub-command; a
   class method.
6. A proc of the workspace with a comment -> `proc name {args}`, comment, file name; a workspace proc named like a
   built-in wins.
7. `tcl.hover.manualVersion` = `9.0` -> links with `tcl9.0` and `.html`.
8. Same file with LF and CRLF line ends gives the same hovers.
9. Cursor on a variable, a string literal, a comment, a brace body, a number -> no documentation card (null).
10. Hover without database file (renamed) -> the previous `builtins.tcl` text, no error.
11. Time of 20 consecutive hovers on a 2000-line file stays under 20 ms each (median).
