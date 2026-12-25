# Package analysis (0.6.0)

Goal: for every `package require` of the workspace, learn which commands, sub-commands and options the package
provides, and keep that "signature database" in the language server so that completion and hover (later features)
can use it. This feature only builds the database and shows it with **Tcl: Show Package Index**.

Out of scope: completion, hover and diagnostics that consume the database.

## Files

| File | Role |
|---|---|
| `lsp/packages.tcl` | Language server module, namespace `::tcllsp::Packages`: detection, queue, cache, static fallback, API |
| `resources/introspect.tcl` | Child process entry (run by `tclsh` or `wish`): loads one package and prints its signature as JSON |
| `resources/introspect-core.tcl` | Introspection code, evaluated inside a fresh child interpreter of the child process |
| `lsp/server.tcl` | Minimal glue: `source`, settings, document hooks, two requests, one notification |
| `src/lsp/client.ts`, `src/extension.ts`, `package.json` | Settings, two commands, storage directory |

## 1. Detection

`Packages::Scan text` returns the `package require` commands of a text as a list of dicts
`{name version exact line character}` (`line` and `character` are 0-based, they locate the package name).

- Forms: `package require name`, `package require name 1.2`, `package require -exact name 1.2`, also when nested in a
  body (`if {...} {package require x}`, `catch {package require x}`, `[package require x]`).
- Comment lines (first non-blank character `#`) are ignored.
- A name that is not a literal (contains `$`, `[`, `{` or a quote) is ignored. `Tcl` is ignored. Requirement ranges
  (`1.0-2.0`) are accepted as the version text; only the first version argument is kept.
- The server keeps the list per document (workspace files and open editors) and updates it on each change.
  `Packages::Required` returns one dict per package name: `{name version exact locations}` where `version` is the
  highest requested version text (empty if none) and `locations` the list of `{uri line character}`.

## 2. Dynamic introspection

One child process per package, started by the server, one at a time, in the background (the server answers other
requests meanwhile).

- Process: `tclsh` (setting `tcl.tclshPath`, else the server's own interpreter) running `resources/introspect.tcl`
  with arguments `name version exact autoPathList`. If the package fails with an error that mentions Tk or a display
  and `wish` is known (`tcl.wishPath`), the package is retried once with `wish`.
- Isolation: stdin is the null device (no tty), stdout and stderr are read by the server, the working directory is
  the extension directory. Hard limit of **10 s** (`tcl/packages` shows `error` "timeout: ...") per package: the process is then killed and the package is
  reported as failed. `exit` called by a package only ends the child.
- The auto_path of the child is its default one plus: the folders of `tcl.packages.autoPath` (relative paths are
  relative to the first workspace folder; `${workspaceFolder}` is replaced) and, when `tcl.packages.introspect` is `true`,
  the workspace folders and their `lib` sub-folder. These folders are also added to the `tcl::tm` path.
- The child creates a fresh interpreter, takes the list of all commands (recursively through `namespace children`),
  runs `package require`, takes the list again, and describes every **new** command. Commands of the package are
  therefore the difference, wherever they are created (global, `::pkg::`, ...). `package require Tk` in the child
  interpreter is how Tk itself is described, because the host process already has Tk but the fresh interpreter does not.
- Per command kind:

| kind | detected by | data |
|---|---|---|
| `proc` | `info procs` | `args` from `info args` / `info default` |
| `ensemble` | `namespace ensemble exists` | `subcommands` from `-map`, else `-subcommands`, else the exported commands of the namespace; each with `args` when the target is a proc |
| `oo-class` | `info object isa class` | `methods` (`info class methods`, with args from `info class definition`), `constructor` args, `superclasses` |
| `itcl-class` | `itcl::is class` | `methods`, best effort |
| `widget` | a C command whose usage message mentions `pathName` and that creates a window when Tk is loaded | `options` from `configure` of a temporary widget (destroyed afterwards), `subcommands` from probing the widget |
| `command` | anything else (C commands, aliases) | `subcommands` and `options` by probing |

- Probing: the command (or a sub-command) is called with the invalid argument `__tclls_probe__` and the error is
  parsed. Recognized: `bad option "x": must be a, b, or c`, `bad subcommand ...`, `unknown or ambiguous subcommand ...`,
  `unknown subcommand ...`, and the `should be one of a, b, c` form. Names that start with `-` go to `options`, the others
  to `subcommands`. Limits: 2 levels (sub-commands of sub-commands), at most 60 calls per command and 400 per package,
  and nothing is probed after 8 s. Commands and sub-commands whose name matches
  `exit|quit|kill|shutdown|delete|remove|destroy|rm|drop|unlink|write|save` are described but never called.
- A package that fails to load gives `{"error": "..."}`; a package that loads but adds no command gives an empty list.
- Crash protection: if the child dies without a result (some C packages crash when probed), it is started once more with
  probing disabled (`probe` argument 0): procs, ensembles and classes are still described, C commands are listed
  without sub-commands.
- Output: JSON written to the file given as 6th argument (`wish` has no usable stdout on Windows); without it, one
  line starting with `@@TCLLS@@ ` on stdout. Arguments: `name version exact autoPathList probe outFile`.

```json
{"package": "name", "version": "1.2.3", "truncated": false,
 "commands": [
   {"name": "ns::cmd", "kind": "proc", "args": [{"name": "a"}, {"name": "b", "default": "1"}],
    "subcommands": [{"name": "get", "args": [], "subcommands": [], "options": []}],
    "options": ["-x"], "methods": [{"name": "m", "args": []}], "constructor": [], "superclasses": []}
 ]}
```

`name` is without the leading `::`. `args` entries have `name` and, if the argument has a default, `default`.
All keys are always present for a command (empty arrays when not applicable), except `methods`, `constructor` and
`superclasses` which exist for class kinds only. Lists are sorted by name.

## 3. Static fallback

Used when introspection is disabled, failed (timeout, error, no matching interpreter) or found no command.

- The package is looked up in `pkgIndex.tcl` files of the auto_path, of the extra folders (two levels deep) and in
  `.tm` modules of the `tcl::tm` path and of the workspace. The highest version satisfying the requirement is chosen
  (`package vsatisfies`, equality for `-exact`).
- The `package ifneeded` script gives the `.tcl` sources (`source [file join $dir x.tcl]`); each source is analyzed with
  the language server's own analysis: `proc` (with args), `oo::class` / `itcl::class` (with their methods and
  constructor) and `namespace ensemble create` (sub-commands from `-map` keys, `-subcommands`, or the procs exported by
  the namespace).
- Same output shape as section 2, with `"source": "static"` and no probing. Binary packages (`load`) give an empty
  list, which counts as a failure (`status` `failed`, `error` says why introspection failed).

## 4. Cache

- Dynamic results only, one file `<cacheDir>/<name>@<version>.json` per package and version, `cacheDir` being the
  extension's global storage (`context.globalStorageUri`, sub-folder `packages`). The file is the child's output.
- The version is known before running when the package is found in a `pkgIndex.tcl`; the cache is used when
  `<name>@<resolved version>.json` exists. A new version gives a new file, the old one is not used. When the version
  cannot be resolved without running the package, the package is run and the result stored under the version it
  reports.
- Failures and static results are kept in memory only.
- **Tcl: Refresh Package Index** deletes the cache files of the required packages, clears memory and rescans.

## 5. Safety and settings

| Setting | Default | Meaning |
|---|---|---|
| `tcl.packages.introspect` | `"installed"` | Which packages run in a child process. `"installed"`: all but those found in a workspace folder (outside `tcl.packages.autoPath`), which get the static analysis; the child does not get the workspace folders in its auto_path. `true`: all. `false`: none, static analysis only |
| `tcl.packages.autoPath` | `[]` | Extra folders for `auto_path` (child process and lookup) |

- Introspection runs only after workspace indexing is finished, never blocks the server, and a package that fails is
  logged (`[tcl-lsp] package x: ...`) without stopping the others.
- Changing one of the two settings restarts the scan.

## 6. Interface

- Internal API in `::tcllsp::Packages`: `signatures` returns the whole database as JSON text (the shape below);
  `lookup command` returns the dict of a command (searched by qualified or plain name in all packages, empty if
  unknown); `status` returns a dict `name -> {status version source}`.
- LSP request `tcl/packages` (no params): result `{"scanning": bool, "packages": [...]}`:

```json
{"name": "sqlite3", "requested": "", "status": "ok", "source": "introspect", "error": "",
 "locations": [{"uri": "file:///...", "line": 3, "character": 16}],
 "signature": {"package": "sqlite3", "version": "3.45.1", "commands": []}}
```

`status` is `ok`, `failed` (then `error` is set and `signature` is `null`), or `pending`. `source` is `cache`,
`introspect` or `static`.
- LSP request `tcl/packages/refresh`: as the Refresh command, answered `null` at once.
- LSP notification `tcl/packagesIndexed` `{"count": n}` sent each time the queue is empty.
- VS Code commands: `tcl.showPackageIndex` opens the result of `tcl/packages` as an untitled JSON document;
  `tcl.refreshPackageIndex` sends `tcl/packages/refresh`.

## 7. Lifecycle

The analysis of a package whose introspection failed but whose static analysis found commands has `status` `ok`, `source`
`static` and the introspection error in `error`.


1. After `tcl/indexed`, the required packages are queued (sorted by name) and processed one at a time.
2. A document change that adds a new package name queues it (after 1 s).
3. Packages no longer required stay in memory until the server restarts.
