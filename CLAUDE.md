# vscode-tcl-tk — notes for Claude

VS Code extension for Tcl/Tk: TextMate grammar, language server (in Tcl), debugger (DAP adapter in TS + Tcl agent),
SQLite panel, snippets. Several people contribute: keep this file short, factual and in English.

## Map (read only what the task needs)

| Area | Files |
|---|---|
| Highlighting | `scripts/build-grammar.js` (source), `test/grammar/*.test.tcl` |
| Language server | `lsp/server.tcl`, `lsp/analysis.tcl`, `lsp/parser.tcl`, `lsp/builtins.tcl`, `src/lsp/*.ts` |
| Debugger | `src/debugger/*.ts`, `debugger/agent.tcl` (entry, bootstrap, state, main) + `debugger/agent/*.tcl` (one module per topic) |
| SQLite | `src/sqlite/*.ts`, `docs/specs/sqlite-queries.md` |
| Extension entry | `src/extension.ts`, `package.json` (`contributes`) |
| Tests | `src/test/unit/*.test.ts` (mocha, real tclsh), `src/test/suite` (VS Code host) |

## Token budget

- The debug agent is split by topic: `debugger/agent.tcl` (~400 lines) sources `debugger/agent/*.tcl` in the order
  of its "Modules" list. Open only the module you need (`grep -n '^proc' debugger/agent/*.tcl` to find a proc).
  Read `src/test/unit/debugger.test.ts` by test (`grep -n "test(\|suite(" …`), never whole.
- Do not read `package-lock.json`, `out/`, `node_modules/`, `*.vsix`.
- `syntaxes/tcl.tmLanguage.json` is generated: do not read or edit it. Edit `scripts/build-grammar.js`, then
  `npm run build:grammar`.
- `CHANGELOG.md`: read only the top section (`head -40`).
- Prefer `grep -n` to locate code before opening a file. Run tests with `--grep` and a quiet reporter, and show
  only the tail of the output.

## Commands

```sh
npm ci
npm run compile                     # tsc -> out/
npm run check:grammar               # fails if the generated grammar is stale
npm run test:grammar
npx mocha --ui tdd "out/test/unit/**/*.test.js" --reporter dot                  # all unit tests, ~1 min
npx mocha --ui tdd "out/test/unit/<file>.test.js" -g "<name>" --reporter dot   # one test
npm test                            # everything, as CI does (grammar, unit, VS Code integration)
npm run package                     # .vsix
```

Unit tests need `tclsh`, `wish` and the Tcl `sqlite3` package. CI and the maintainer's machine use Windows with
Tcl/Tk 8.6.16 (Magicsplat). On Linux without a display (cloud sessions), install `tcl tk libsqlite3-tcl xvfb` and
prefix the mocha commands with `xvfb-run -a`.
Tests that do not find Tcl call `this.skip()`: **a skipped test is not a passing test.** If `tclsh` or `wish`
cannot be found, install them or say plainly that the debugger tests did not run. Measured unit baseline on Linux + xvfb:
0 failing, 4 pending.

## Definition of done (every task)

1. Restate the goal in one sentence and list the files you expect to touch before editing.
2. Make the smallest change that does it; no drive-by refactors.
3. `npm run compile`, then the unit tests of the touched area; `npm run check:grammar` + `npm run test:grammar`
   if the grammar changed. Add or update a test for each behavior change.
4. Add one line under `## Unreleased` at the top of `CHANGELOG.md` (create the heading if missing) for any
   user-visible change. Do not bump the version unless asked.
5. Report: what changed, test counts (passing / failing / pending), and anything not verified.

## Git and collaboration

- One task = one branch = one PR against `main`. Never push to `main`, never force-push a branch you did not create.
- Small, focused commits with imperative English messages (`Debugger: …`, `LSP: …`, `Highlighting: …`).
- Before starting, `git fetch origin main` and branch from it; if `main` moved during the work, merge it in, do not
  rebase a shared branch.
- Code, comments and commits in English.

## Test builds (.vsix)

- Build with `npm run package`. Name test builds `vscode-tcl-tk-<version>-<short-topic>.vsix`, one per PR, and
  replace it on each iteration rather than adding `-2`, `-3` variants.
