# Call hierarchy and type hierarchy (0.6.0)

Goal: "Show Call Hierarchy" (incoming / outgoing calls of a proc or method) and "Show Type Hierarchy" (supertypes /
subtypes of a TclOO or itcl class) from the editor, over the whole workspace.

Implementation: `lsp/hierarchy.tcl` (the logic), a few records added by `lsp/analysis.tcl`, six handlers in
`lsp/server.tcl`, providers in `src/lsp/client.ts`. Nothing is parsed again at request time: the requests walk the
per-document analysis the server already caches (and the proc index used by outline, go to symbol, definition and
references). Fixtures: `test/fixtures/hierarchy/*.tcl`. Tests: `src/test/unit/hierarchy.test.ts`.

## 1. Protocol

Capabilities: `callHierarchyProvider: true`, `typeHierarchyProvider: true`.

| Request | Params | Result |
|---|---|---|
| `textDocument/prepareCallHierarchy` | `textDocument`, `position` | `CallHierarchyItem[]` or `null` |
| `callHierarchy/incomingCalls` | `item` | `{from, fromRanges}[]` |
| `callHierarchy/outgoingCalls` | `item` | `{to, fromRanges}[]` |
| `textDocument/prepareTypeHierarchy` | `textDocument`, `position` | `TypeHierarchyItem[]` or `null` |
| `typeHierarchy/supertypes` | `item` | `TypeHierarchyItem[]` |
| `typeHierarchy/subtypes` | `item` | `TypeHierarchyItem[]` |

An item is `{name, kind, detail, uri, range, selectionRange, data}`. The server is stateless: it finds the item
again from `uri` and the start of `selectionRange` (and `kind`), so a client may send back a copy without `data`.
`range` is the whole definition (command), `selectionRange` is the name word. Positions are UTF-16 offsets of the text
with CRLF read as LF (like the rest of the server), so CRLF files give the same lines and columns as LF files.

## 2. Call hierarchy

### Items

| What | `name` | `kind` | `detail` |
|---|---|---|---|
| proc | qualified name without leading `::` (`util::helper`, `main`) | 12 (Function) | its namespace (empty for `::`) |
| method (also `itcl::body`) | `Class::method` (namespace-qualified class) | 6 (Method) | the class |
| constructor / destructor | `Class::constructor`, `Class::destructor` | 9 / 6 | the class |
| file level code | file name | 1 (File) | `file` |

When a method is declared in an itcl class body and defined by an `itcl::body`, the item is the one with the body.

### prepare

Returns one item when the position is:

- on the name of a proc, method, constructor, destructor or `itcl::body` definition;
- on a call (or a callback name) that resolves to a workspace proc or method;
- on any word that names a workspace proc in the current namespace (same resolution as go to definition).

Everything else (builtins, unknown commands, variables, classes) gives `null`.

### Name resolution

Same as go to definition and find references: the namespace of the call, `namespace import` and `namespace path`,
then the global namespace. In addition:

- `my m`, `$this m`, `[self] m` inside a class call `Class::m`; when the class does not define `m`, the superclasses
  and mixins are searched (nearest first), so the call is attributed to the class that defines the method.
- In an itcl class, a bare `m` is looked up in the class, then its `inherit`ed classes.

### incomingCalls

Every call of the target in every indexed document (open or on disk), grouped by caller. A caller is the innermost
proc, method, constructor, destructor, `itcl::body` whose body contains the call, or the file (kind 1) when it is not
inside any body. `fromRanges` are the ranges of the called word (for `my m`, the word `m`) in the caller's file.
Recursive calls are listed (the target is its own caller). A callback naming the target (see below) counts as a call.
Order: documents sorted by path, then source order of the first call.

### outgoingCalls

The workspace procs and methods called from the body of the item (calls in nested procs belong to the nested proc),
one entry per target and kind of call, `fromRanges` in source order. Builtins and unresolved commands are left out. For a file item,
the calls outside any body. For a method with several bodies (declaration + `itcl::body`), the bodies are merged.

Callbacks given as a literal are reported too, as a separate entry with `callback` in the `detail` (`util · callback`,
or just `callback` for the global namespace):

- `after <ms|idle> {script}` and `after <ms|idle> cmd args`;
- the value of an option ending in `command` (`-command`, `-yscrollcommand`, ...): `{script}`, `cmd`, `[list cmd ...]`;
- `bind <tag> <seq> {script}`.

For a braced script, every call inside it is a callback; for `cmd` and `[list cmd ...]` the command `cmd`.
A target called both directly and as a callback gives two entries.

### Ignored without error

Dynamic calls: `$cmd args`, `eval $script`, `uplevel $script`, `{*}$list`, computed command names, `[$obj method]`. They create no
edge, never an error. Only literal command words are analysed. `eval {target}` and `uplevel #0 {target}` with a
braced literal script are static, so their edge is kept. Calls inside `expr {... [f ...]}` are seen like those of `if`
and `while`.

## 3. Type hierarchy

Classes: `oo::class create` (also `oo::abstract|singleton|configurable`) and `itcl::class`. Inheritance edges come
from `superclass` and `mixin` (TclOO) and `inherit` (itcl), in the class body or in `oo::define C superclass ...` /
`oo::define C {mixin ...}` anywhere in the workspace, so definitions split between several commands or files are
merged. Class names are resolved relative to the namespace of the definition, then the class's namespace, then `::`.
Names that are not workspace classes (`oo::object`, packages) are ignored.

Items: `kind` 5 (Class), `name` the qualified name without leading `::`, `detail` `oo::class` or `itcl::class`;
a class reached through a `mixin` has `oo::class · mixin` as `detail`.

- prepare: on a class name at its definition, in `oo::define` / `oo::objdefine`, in a `superclass`, `mixin` or
  `inherit` argument, or at any use of the class name. Otherwise `null`.
- supertypes: the superclasses then the mixins of the class, in declaration order.
- subtypes: workspace classes that inherit from it; classes that mix it in are included, flagged `mixin`.
- Cycles do not loop. A class with no edge returns `[]`.

## 4. Performance

On a workspace of 200 files (36 000 calls, 3 000 procs): prepare < 50 ms, incoming < 200 ms, outgoing < 100 ms,
type hierarchy requests < 200 ms each (measured with the stress workspace described in the PR). Incoming calls use an inverted index (command name tail -> calls) built from
the cached analyses on the first request after a document changed.

## 5. Analysis records (lsp/analysis.tcl)

`bodies`, `supers`, `cbs`, `cbcalls` are new keys of the analysis dict, described at the top of `analysis.tcl`.
`$this m` and `[self] m` inside a class are recorded as non-strict calls (never reported as unknown commands, argument
count not checked), like `my m`.
