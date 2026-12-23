# Contextual completion and signature help (0.6.0)

Goal: at the cursor, identify the command being typed and offer its sub-commands, options, enumerated option values and
methods, and show the expected arguments with `textDocument/signatureHelp`. Command names and `$variables` keep working as
before.

Files: `lsp/completion.tcl` (namespace `::tcllsp::Comp`, all the logic), `lsp/builtins.tcl` (the signature base of the
Tcl/Tk 8.6 commands, shared with hover: section "Signature base"), `lsp/packages.tcl` (`Packages::lookup`,
`Packages::commands`), `lsp/server.tcl` (glue only: `source`, capabilities, the `signatureHelp` request, one call from
`Completion`).

## 1. Identifying the command

`Comp::Parse text offset` returns `{words partial}` or `{}`:

- It reads the *logical line* that ends at the cursor (a line ending in `\` joins the next one; CRLF is read as LF), not the
  whole file, so the cost does not depend on the file size.
- The command is the innermost one: a command after `;`, at the start of the line, inside `[...]`, or inside a `{...}`
  that is a script argument of the command in progress (`proc` body, `if`/`elseif`/`else`/`while`/`for`/`foreach`/`lmap`/
  `catch`/`try`/`namespace eval`/`uplevel`/`eval`/`after`/`method`/`constructor` bodies). Other braces (`dict create {...}`,
  `if {cond}`, `proc name {args}`) are data: nothing is offered inside them.
- `words` are the complete words before the cursor (`words[0]` is the command name, with its leading `::` removed);
  `partial` is the word under the cursor (may be empty). The argument index is `llength words - 1`.
- Inside a double-quoted word or an unclosed data brace the result is `{}` (no completion, empty signature help).

## 2. Sub-commands

The command is looked up in this order: workspace (procs, classes, methods), signature base (section 7), packages
(`Packages::lookup`), runtime ensembles (names only). The first argument position of a command that has sub-commands
offers them (kind Method, `detail` = signature, e.g. `string compare ?-nocase? ?-length int? string1 string2`).

- Core: `string dict info file array namespace chan clock binary encoding package interp trace after self` and Tk
  (`wm winfo pack grid place image font event clipboard selection ttk::style tk`). Sub-commands then continue: the words
  after a sub-command are matched against its own sub-commands, options and enumerated positions (`string is <class>`).
- `.w <method>`: if the path was created in the file (`button .w`, `ttk::entry .w`...) the methods of that widget class
  (`configure cget invoke insert ...`); otherwise `configure` and `cget`. Same for `$w <method>` when `set w [button ...]`.
- `Class <new|create>` for classes of the workspace and of packages. Package ensembles offer their `subcommands`, to two levels.

## 3. Options

Commands and widgets with options (`lsort`, `lsearch`, `regexp`, `regsub`, `switch`, `puts`, `glob`, `subst`, `exec`,
`return`, `fconfigure`, `unset`, `string compare|equal|map|is`, Tk widgets and `ttk::` widgets, `pack`, `grid`, `place`,
`tk_messageBox`, package commands with `options`):

- Options are offered when the partial word starts with `-`, or is empty at a position where an option may start:
  *leading* commands (`lsort -integer list`) only before the first non-option word; *trailing* commands (widget creation,
  `.w configure`, `pack`) after the fixed positional words (`pathName`, the widgets).
- Options already present are not offered again (`-bg` and `-background` count as one). An option that takes a value is
  followed by its value: the enumerated values are offered (`-relief flat groove raised ridge solid sunken`,
  `-side left right top bottom`, `-state`, `-anchor`, `-fill`, `-orient`, `-justify`, `-compound`, `-wrap`, `-selectmode`,
  `-buffering`, `-translation`, `-code`...); a free value offers nothing. Flags (`-nocase`) take no value.
- `.w cget` offers option names only.

## 4. Arguments, procs and methods

- Workspace procs: the arguments are not completed, they are shown by signature help (section 6). `Class new` / `create`
  show the constructor arguments when known.
- Methods: after `my`, `$obj` (when `set obj [Class new ...]`, `set obj [Class #auto]`, `Class create obj`, or itcl
  `Class obj`) and after `obj` itself when it was created by `Class create obj`, the methods of the class (workspace: the
  methods defined in the class, plus `destroy`; for `my`: also `eval varname variable`) and of the package classes
  (`methods` of `oo-class` / `itcl-class`). Kind Method, `detail` = signature.
- Inheritance: the methods of the superclasses are offered too, on several levels. Workspace classes: `superclass A B`
  (TclOO) and `inherit A B` (itcl) in the class body; packages: `superclasses` of the package index; a workspace class
  may inherit from a package class and the reverse chain is followed (depth limit 8, cycles ignored). Own methods win over
  inherited ones of the same name. A class defined in the current file is read from this file only.
- Constructor: `Class new` and `Class create name` show the constructor arguments (workspace: `constructor` in the class
  body; packages: `constructor`, read from the sources when Tcl reports none, which happens for an empty body). For
  `create`, the first argument (the object name) is not a parameter.

## 5. Sources

1. Workspace index (`ProcIdx`, class scope at the cursor).
2. Signature base of `lsp/builtins.tcl` (embedded, no interpreter needed).
3. `Packages::lookup name` for the packages `package require`d in the project (dicts as in `package-analysis.md` section 2),
   and `Packages::commands` for command names: package commands are added to command-name completion (kind Function,
   `detail` = `package name`).
4. The names of the runtime ensembles (`LoadRuntimeCommands`) when nothing better is known.

## 6. Signature help

`textDocument/signatureHelp` answers `{signatures: [{label, parameters: [{label: [start, end]}]}], activeSignature: 0,
activeParameter: n}` or `null`.

- The label is the usage of the resolved command or sub-command: `proc area {w {h 1} args}` gives `area w ?h? ?arg ...?`
  (`?arg ...?` only when the last argument is `args`); builtins use their synopsis; methods `method args` (e.g. `bark times ?loud?`); constructors `Class new args`; package procs and methods use their `args`
  (a default value gives `?name?`, a last `args` gives `?arg ...?`).
- `parameters` are the top-level tokens after the command (and sub-command) name; a `?...?` group is one token.
- `activeParameter` is the index of the argument under the cursor. Optional `-option` tokens are skipped when the typed word
  does not start with `-`; an option is matched to its token by name and, if it takes a value (`?-length int?`), the token is
  one parameter and the next word is its value. When the cursor is past the last token and
  the last token is repeatable (`args`, `...`), it stays on it.

## 7. Signature base (`lsp/builtins.tcl`)

Shared with hover, defined by these calls (all additive; the existing `builtin` table is unchanged):

| Call | Fills | Content |
|---|---|---|
| `DefineSubs cmd {lines}` | `subsig(cmd)` | one line per sub-command: `name synopsis...` |
| `DefineOptions set {lines}` | `optdb(set)` | lines `flags -a -b`, `values -c -d`, `enum -opt v1 v2 ...` |
| `DefineWidget cls {sets} {methods}` | `widget(cls)` | option sets and method names of a Tk widget class |
| `DefineOptionMode cmd mode fixed` | `optmode(cmd)` | `leading` or `trailing`, number of positional words before options |

Global enumerations (`-relief`, `-side`...) are in `enumdb(-option)`. `::tcllsp::Comp::NodeOf cmd` is the API that returns the
merged description of a command (used by hover later): a dict `name syn subs opts mode fixed penum`.

## 8. Triggers and performance

- `completionProvider.triggerCharacters`: `$` `:` space `-` `.`; `signatureHelpProvider.triggerCharacters`: space `-`,
  `retriggerCharacters`: space.
- A request must take less than 30 ms (file of 2000 lines): only the logical line is parsed, the class of `.w`/`$obj` is found
  by one regular expression on the text, builtin nodes are cached.
