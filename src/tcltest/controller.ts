// tcltest in the Test Explorer: discovery, run and debug profiles.
// See docs/specs/tcltest-explorer.md.
import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import { DEBUG_TYPE, sessionOptions, VIEW_OPTIONS_APPLIED } from '../debugger/launchCommands';
import { getInterpreter, reportMissingInterpreter } from '../run';
import { findTests, globToRegExp, TcltestOutputParser, TestEvent, testArguments } from './parse';

const DEFAULT_INCLUDE = ['**/*.test', '**/tests/*.tcl'];
const EXCLUDE = '**/node_modules/**';
/** Marks the debug sessions started by a test run (value: run key). */
const TEST_RUN_KEY = '__tclTestRun';

/** Wrapper that forces UTF-8 output (see the script). */
const RUNNER = path.join(__dirname, '..', '..', 'resources', 'tcltest-runner.tcl');

export const MISSING_INTERPRETER = 'tclsh (Tcl/Tk 8.6) was not found. Set "tcl.tclshPath".';

/** Exit code of tcltest-runner.tcl when the test file stops on an error. */
const RUNNER_ERROR = 70;

/** How a run of a test file ended. */
interface RunEnd {
  /** The file could not be run. */
  error?: string;
  /** Exit code or signal, when the process did not end normally. */
  exit?: number | string;
  /** What the process wrote on stderr (its end). */
  stderr?: string;
}

/** What tcltest reported for one file. */
interface Reported { started: Set<string>; done: Set<string>; failed: boolean }

interface DebugRun {
  parser: TcltestOutputParser;
  onEvents: (events: TestEvent[]) => void;
  session?: vscode.DebugSession;
  exit?: number;
  stderr?: string;
}

/** Message when the test file stopped before its end, else undefined. */
function stopMessage(end: RunEnd, seen: Reported): string | undefined {
  if (end.exit === undefined) {
    return undefined;
  }
  // A test file may end with `exit 1` when tests failed: that is a normal end.
  const midTest = [...seen.started].some((id) => !seen.done.has(id));
  if (typeof end.exit === 'number' && end.exit !== RUNNER_ERROR && seen.failed && !midTest) {
    return undefined;
  }
  const how = typeof end.exit === 'string' ? `signal ${end.exit}` : end.exit === RUNNER_ERROR ? 'error' : `exit code ${end.exit}`;
  return `The test file stopped before its end (${how}).\n${end.stderr ?? ''}`.trim();
}

function includePatterns(): string[] {
  const value = vscode.workspace.getConfiguration('tcl').get<string[]>('test.include', DEFAULT_INCLUDE);
  return Array.isArray(value) && value.length > 0 ? value : DEFAULT_INCLUDE;
}

export function registerTcltest(context: vscode.ExtensionContext): vscode.TestController {
  const ctrl = vscode.tests.createTestController('tcl', 'Tcl');
  const files = new Map<string, vscode.TestItem>();
  const loaded = new Set<string>();
  const debugRuns = new Map<string, DebugRun>();
  let watchers: vscode.Disposable[] = [];
  let runCounter = 0;

  // ------------------------------------------------------------ Discovery

  function fileItem(uri: vscode.Uri): vscode.TestItem {
    const id = uri.toString();
    let item = files.get(id);
    if (!item) {
      item = ctrl.createTestItem(id, path.basename(uri.fsPath), uri);
      item.canResolveChildren = true;
      files.set(id, item);
      ctrl.items.add(item);
    }
    return item;
  }

  async function loadFile(item: vscode.TestItem, text?: string): Promise<void> {
    const uri = item.uri;
    if (!uri) {
      return;
    }
    try {
      text ??= (await vscode.workspace.openTextDocument(uri)).getText();
    } catch {
      removeFile(uri);
      return;
    }
    const children: vscode.TestItem[] = [];
    for (const t of findTests(text)) {
      const child = ctrl.createTestItem(`${item.id}#${t.name}`, t.name, uri);
      child.range = new vscode.Range(t.line, 0, t.endLine, Number.MAX_SAFE_INTEGER);
      children.push(child);
    }
    item.children.replace(children);
    loaded.add(item.id);
  }

  function removeFile(uri: vscode.Uri): void {
    const id = uri.toString();
    if (files.delete(id)) {
      loaded.delete(id);
      ctrl.items.delete(id);
    }
  }

  async function discover(): Promise<void> {
    const found = new Map<string, vscode.Uri>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      for (const pattern of includePatterns()) {
        const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern), EXCLUDE);
        for (const uri of uris) {
          found.set(uri.toString(), uri);
        }
      }
    }
    for (const id of [...files.keys()]) {
      if (!found.has(id)) {
        removeFile(vscode.Uri.parse(id));
      }
    }
    for (const uri of found.values()) {
      fileItem(uri);
    }
  }

  function matchesInclude(uri: vscode.Uri): boolean {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || uri.scheme !== 'file') {
      return false;
    }
    const rel = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
    if (rel.startsWith('..') || rel.split('/').includes('node_modules')) {
      return false;
    }
    return includePatterns().some((p) => globToRegExp(p).test(rel));
  }

  function setupWatchers(): void {
    for (const w of watchers) {
      w.dispose();
    }
    watchers = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      for (const pattern of includePatterns()) {
        const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, pattern));
        w.onDidCreate((uri) => fileItem(uri));
        w.onDidChange((uri) => {
          const item = files.get(uri.toString());
          if (item && loaded.has(item.id)) {
            void loadFile(item);
          }
        });
        w.onDidDelete((uri) => removeFile(uri));
        watchers.push(w);
      }
    }
  }

  ctrl.resolveHandler = async (item) => {
    if (!item) {
      await discover();
    } else {
      await loadFile(item);
    }
  };
  ctrl.refreshHandler = async () => {
    await discover();
    for (const item of files.values()) {
      if (loaded.has(item.id)) {
        await loadFile(item);
      }
    }
  };

  function documentChanged(doc: vscode.TextDocument): void {
    const existing = files.get(doc.uri.toString());
    if (existing) {
      if (loaded.has(existing.id)) {
        void loadFile(existing, doc.getText());
      }
    } else if (matchesInclude(doc.uri)) {
      void loadFile(fileItem(doc.uri), doc.getText());
    }
  }

  context.subscriptions.push(
    ctrl,
    { dispose: () => watchers.forEach((w) => w.dispose()) },
    vscode.workspace.onDidChangeTextDocument((e) => documentChanged(e.document)),
    vscode.workspace.onDidSaveTextDocument(documentChanged),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      setupWatchers();
      void discover();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('tcl.test.include')) {
        setupWatchers();
        void discover();
      }
    }),
  );
  setupWatchers();
  void discover();

  // ------------------------------------------------------------------ Run

  /** Applies tcltest events to the items of one file. */
  function reporter(run: vscode.TestRun, file: vscode.TestItem, seen: Reported) {
    const byName = new Map<string, vscode.TestItem>();
    file.children.forEach((c) => byName.set(c.label, c));
    return (events: TestEvent[]): void => {
      for (const ev of events) {
        seen.failed ||= ev.kind === 'failed';
        const item = byName.get(ev.name);
        if (!item) {
          continue;
        }
        switch (ev.kind) {
          case 'start':
            seen.started.add(item.id);
            run.started(item);
            break;
          case 'passed':
            seen.done.add(item.id);
            run.passed(item);
            break;
          case 'skipped':
            seen.done.add(item.id);
            run.appendOutput(`${ev.name}: skipped (${ev.reason})\r\n`, undefined, item);
            run.skipped(item);
            break;
          case 'failed': {
            seen.done.add(item.id);
            let msg: vscode.TestMessage;
            if (ev.expected !== undefined && ev.actual !== undefined) {
              msg = new vscode.TestMessage(
                `Result should have been (${ev.match ?? 'exact'} matching):\n${ev.expected}\nResult was:\n${ev.actual}`);
              msg.expectedOutput = ev.expected;
              msg.actualOutput = ev.actual;
            } else {
              msg = new vscode.TestMessage(ev.details || `${ev.name} FAILED`);
            }
            if (item.uri && item.range) {
              msg.location = new vscode.Location(item.uri, new vscode.Position(item.range.start.line, 0));
            }
            run.failed(item, msg);
            break;
          }
        }
      }
    };
  }

  /** Runs one file with tclsh; resolves when the process ends. */
  function runProcess(
    tclsh: string, file: vscode.Uri, names: string[] | undefined, run: vscode.TestRun,
    onEvents: (events: TestEvent[]) => void, token: vscode.CancellationToken,
  ): Promise<RunEnd> {
    return new Promise((resolve) => {
      const parser = new TcltestOutputParser();
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(tclsh, [RUNNER, file.fsPath, ...testArguments(names)], { cwd: path.dirname(file.fsPath) });
      } catch (err) {
        // Windows: spawn throws when the file is not a program, instead of emitting 'error'
        resolve({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      let settled = false;
      let stderr = '';
      const finish = (result: RunEnd): void => {
        if (!settled) {
          settled = true;
          sub.dispose();
          resolve(result);
        }
      };
      const sub = token.onCancellationRequested(() => {
        child.kill();
        finish({});
      });
      const onData = (data: Buffer): void => {
        const text = data.toString('utf8');
        run.appendOutput(text.replace(/\r?\n/g, '\r\n'));
        onEvents(parser.feed(text));
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString('utf8')).slice(-4000); });
      child.on('error', (err) => finish({ error: err.message }));
      child.on('close', (code, signal) => {
        onEvents(parser.flush());
        finish({ exit: signal ?? (code || undefined), stderr });
      });
    });
  }

  /** Debugs one file with the extension's debugger; resolves when the session ends. */
  function runDebug(
    file: vscode.Uri, names: string[] | undefined, onEvents: (events: TestEvent[]) => void,
    token: vscode.CancellationToken,
  ): Promise<RunEnd> {
    return new Promise((resolve) => {
      const key = `tcltest-${++runCounter}`;
      const entry: DebugRun = { parser: new TcltestOutputParser(), onEvents };
      debugRuns.set(key, entry);
      const folder = vscode.workspace.getWorkspaceFolder(file);
      const config: vscode.DebugConfiguration = {
        type: DEBUG_TYPE,
        name: `Debug ${path.basename(file.fsPath)}`,
        request: 'launch',
        program: file.fsPath,
        args: testArguments(names),
        interpreter: 'tclsh',
        [VIEW_OPTIONS_APPLIED]: true,
        [TEST_RUN_KEY]: key,
      };
      const subs: vscode.Disposable[] = [];
      const finish = (result: RunEnd): void => {
        subs.forEach((s) => s.dispose());
        onEvents(entry.parser.flush());
        debugRuns.delete(key);
        resolve(result);
      };
      subs.push(
        vscode.debug.onDidTerminateDebugSession((s) => {
          if (s.configuration[TEST_RUN_KEY] === key) {
            finish({ exit: entry.exit, stderr: entry.stderr });
          }
        }),
        token.onCancellationRequested(() => {
          if (entry.session) {
            void vscode.debug.stopDebugging(entry.session);
          } else {
            finish({});
          }
        }),
      );
      void vscode.debug.startDebugging(folder, config, sessionOptions(folder?.uri ?? file)).then((ok) => {
        if (!ok) {
          finish({ error: 'The debug session did not start.' });
        }
      });
    });
  }

  context.subscriptions.push(
    vscode.debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, {
      createDebugAdapterTracker(session) {
        const entry = debugRuns.get(session.configuration[TEST_RUN_KEY] as string);
        if (!entry) {
          return undefined;
        }
        entry.session = session;
        let stopping = false;
        return {
          onWillReceiveMessage(m: { command?: string }) {
            // The user stops the session: not the end of the test file.
            stopping ||= m.command === 'terminate' || m.command === 'disconnect';
          },
          onDidSendMessage(m: { type?: string; event?: string; body?: { category?: string; output?: string; exitCode?: number } }) {
            if (m.type === 'event' && m.event === 'exited' && !stopping) {
              entry.exit = m.body?.exitCode || undefined;
            }
            if (m.type === 'event' && m.event === 'output' && m.body?.category === 'stderr') {
              entry.stderr = ((entry.stderr ?? '') + (m.body.output ?? '')).slice(-4000);
            }
            if (m.type === 'event' && m.event === 'output' && typeof m.body?.output === 'string'
              && m.body.category !== 'console') {
              entry.onEvents(entry.parser.feed(m.body.output));
            }
          },
        };
      },
    }),
  );

  async function runHandler(request: vscode.TestRunRequest, token: vscode.CancellationToken, debug: boolean): Promise<void> {
    const run = ctrl.createTestRun(request);
    try {
      // file item -> selected tests; undefined = the whole file
      const plan = new Map<vscode.TestItem, Set<string> | undefined>();
      // Compared by id: loadFile() recreates the child items.
      const excluded = new Set((request.exclude ?? []).map((i) => i.id));
      const roots: vscode.TestItem[] = [];
      if (request.include) {
        roots.push(...request.include);
      } else {
        ctrl.items.forEach((i) => roots.push(i));
      }
      for (const item of roots) {
        if (excluded.has(item.id)) {
          continue;
        }
        const file = item.parent ?? item;
        if (item.parent) {
          if (excluded.has(file.id)) {
            continue;
          }
          const sel = plan.has(file) ? plan.get(file) : new Set<string>();
          sel?.add(item.id);
          plan.set(file, sel);
        } else {
          plan.set(file, undefined);
        }
      }

      const tclsh = getInterpreter('tclsh');
      let reported = false;
      for (const [file, selected] of plan) {
        if (token.isCancellationRequested) {
          break;
        }
        if (file.uri) {
          const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === file.uri?.toString());
          if (doc?.isDirty && vscode.workspace.getConfiguration('tcl').get<boolean>('run.saveBeforeRun', true)) {
            await doc.save();
          }
        }
        await loadFile(file);
        const children: vscode.TestItem[] = [];
        file.children.forEach((c) => {
          if (!excluded.has(c.id) && (!selected || selected.has(c.id))) {
            children.push(c);
          }
        });
        children.forEach((c) => run.enqueued(c));
        if (!file.uri || children.length === 0) {
          continue;
        }
        const everything = !selected && children.length === file.children.size;
        const names = everything ? undefined : children.map((c) => c.label);

        const seen: Reported = { started: new Set(), done: new Set(), failed: false };
        let end: RunEnd;
        if (!tclsh) {
          end = { error: MISSING_INTERPRETER };
          if (!reported) {
            reported = true;
            // Not awaited: the notification stays open until the user closes it.
            void reportMissingInterpreter('tclsh');
          }
        } else {
          const onEvents = reporter(run, file, seen);
          end = debug
            ? await runDebug(file.uri, names, onEvents, token)
            : await runProcess(tclsh as string, file.uri, names, run, onEvents, token);
        }
        if (token.isCancellationRequested) {
          break;
        }
        const error = end.error ?? stopMessage(end, seen);
        if (error) {
          const left = children.filter((c) => !seen.done.has(c.id));
          // Every test has its result: the error comes after them, the file shows it.
          for (const item of left.length ? left : [file]) {
            run.errored(item, new vscode.TestMessage(error));
          }
        }
      }
    } finally {
      run.end();
    }
  }

  ctrl.createRunProfile('Run', vscode.TestRunProfileKind.Run, (req, token) => runHandler(req, token, false), true);
  ctrl.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, (req, token) => runHandler(req, token, true), true);
  return ctrl;
}
