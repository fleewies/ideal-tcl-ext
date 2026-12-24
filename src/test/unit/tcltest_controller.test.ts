// Test Explorer controller (src/tcltest/controller.ts) against a fake `vscode` module and a real tclsh.
// Requirement numbers refer to docs/specs/tcltest-explorer.md (section.item as listed in the suite names).
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveInterpreter } from '../../interpreter';
import {
  CancellationTokenSource, installVscode, MockController, MockState, Position, RecordedRun, TestItem, Uri,
} from './vscodeMock';

const fixtures = path.resolve(__dirname, '..', '..', '..', 'test', 'fixtures', 'tcltest');
const tclsh = resolveInterpreter('tclsh');
const NOT_FOUND = 'tclsh (Tcl/Tk 8.6) was not found. Set "tcl.tclshPath".';

interface Env {
  ws: string;
  state: MockState;
  ctrl: MockController;
  context: { subscriptions: Array<{ dispose(): void }> };
}

let restore: (() => void) | undefined;
let envs: Env[] = [];
let tmpDirs: string[] = [];

const CONTROLLER_MODULES = ['tcltest/controller', 'run', 'debugger/launchCommands'];
function dropModules(): void {
  for (const key of Object.keys(require.cache)) {
    if (CONTROLLER_MODULES.some((m) => key.replace(/\\/g, '/').endsWith(`/out/${m}.js`))) {
      delete require.cache[key];
    }
  }
}

function copyFixtures(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'tcltest-ws-'));
  tmpDirs.push(ws);
  fs.cpSync(fixtures, ws, { recursive: true });
  fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'ignored.test'), 'test nm-1 {x} {} {}\n');
  fs.writeFileSync(path.join(ws, 'plain.tcl'), 'puts hello\n');
  return ws;
}

/** Registers a controller in a fresh copy of test/fixtures/tcltest; `resolve` runs the initial discovery. */
async function setup(settings: Record<string, unknown> = {}, resolve = true): Promise<Env> {
  const state = new MockState();
  const ws = copyFixtures();
  state.workspaceFolders = [{ uri: Uri.file(ws), name: 'ws', index: 0 }];
  state.settings = { ...settings };
  restore?.();
  dropModules();
  restore = installVscode(state);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { registerTcltest } = require('../../tcltest/controller') as typeof import('../../tcltest/controller');
  const context = { subscriptions: [] as Array<{ dispose(): void }> };
  registerTcltest(context as never);
  const ctrl = state.controllers[0];
  if (resolve) {
    await ctrl.resolveHandler?.(undefined);
  }
  const env = { ws, state, ctrl, context };
  envs.push(env);
  return env;
}

async function load(env: Env, file: string): Promise<TestItem> {
  const item = env.ctrl.file(file);
  await env.ctrl.resolveHandler?.(item);
  return item;
}

function labels(item: TestItem): string[] {
  return item.children.all.map((c) => c.label);
}

function statuses(run: RecordedRun): Record<string, string> {
  return run.results();
}

async function until(cond: () => boolean, ms = 15000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error(`timeout waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Lines of a file written by a fixture; tolerates CRLF (Windows) and a trailing newline. */
export function fileLines(text: string): string[] {
  return text.trim().split(/\r?\n/).map((l) => l.trim());
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const SUITE_TESTS = [
  'double-1.1', 'double-1.2', 'string-2.1', 'list 3.1', 'lines-3.2', 'error-4.1', 'error-4.2', 'skip-5.1',
  'setup-6.1', 'glob*chars[1]', 'old-8.1',
];

suite('tcltest controller (fake vscode, real tclsh)', function () {
  this.timeout(60000);

  suiteSetup(function () {
    if (!tclsh) {
      this.skip();
    }
  });

  teardown(async () => {
    for (const e of envs) {
      e.context.subscriptions.forEach((s) => s.dispose?.());
    }
    envs = [];
    restore?.();
    restore = undefined;
    dropModules();
    delete process.env.TCLTEST_MARKER;
    delete process.env.TCLTEST_PIDFILE;
    for (const d of tmpDirs) {
      // Windows: the directory of a killed tclsh stays locked for a moment (rmSync does not retry on EBUSY)
      await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
    tmpDirs = [];
  });

  // --------------------------------------------------------- 1. Discovery

  suite('0. helpers', () => {
    test('fileLines accepts LF, CRLF and a trailing newline', () => {
      assert.deepStrictEqual(fileLines('C:\\dir\r\n4\r\n-match\r\n'), ['C:\\dir', '4', '-match']);
      assert.deepStrictEqual(fileLines('a\nb\n'), ['a', 'b']);
    });
  });

  suite('1. Discovery', () => {
    test('1.1 one controller `tcl` labelled `Tcl`, disposed with the extension', async () => {
      const { ctrl, context } = await setup();
      assert.strictEqual(ctrl.id, 'tcl');
      assert.strictEqual(ctrl.label, 'Tcl');
      assert.ok(context.subscriptions.includes(ctrl as never));
    });

    test('1.2 default globs find *.test and tests/*.tcl, never node_modules or other .tcl files', async () => {
      const { ctrl, ws } = await setup();
      assert.deepStrictEqual(
        ctrl.items.all.map((i) => path.relative(ws, i.uri!.fsPath).split(path.sep).join('/')).sort(),
        ['crash.test', 'probe.test', 'slow.test', 'suite.test', 'tests/math.tcl']);
    });

    test('1.3 a file item has id = URI, label = file name, canResolveChildren, and no children before resolving', async () => {
      const { ctrl, ws } = await setup();
      const item = ctrl.file('suite.test');
      assert.strictEqual(item.id, Uri.file(path.join(ws, 'suite.test')).toString());
      assert.strictEqual(item.canResolveChildren, true);
      assert.strictEqual(item.children.size, 0);
    });

    test('1.4 children of suite.test: one per static test, in order, without comments, loops or duplicates', async () => {
      const env = await setup();
      const item = await load(env, 'suite.test');
      assert.deepStrictEqual(labels(item), SUITE_TESTS);
      const first = item.children.all[0];
      assert.strictEqual(first.id, `${item.id}#double-1.1`);
      assert.strictEqual(first.uri?.toString(), item.uri?.toString());
    });

    test('1.5 the range of a test covers the whole command (0-based lines)', async () => {
      const env = await setup();
      const item = await load(env, 'suite.test');
      const lines = fs.readFileSync(path.join(env.ws, 'suite.test'), 'utf8').split(/\r?\n/);
      for (const c of item.children.all) {
        const r = c.range!;
        assert.ok(/^\s*test\s/.test(lines[r.start.line]), `${c.label}: line ${r.start.line} is ${lines[r.start.line]}`);
        assert.ok(lines[r.end.line].length > 0, `${c.label}: last line`);
      }
      const multi = item.children.all.find((c) => c.label === 'setup-6.1')!;
      assert.ok(multi.range!.end.line - multi.range!.start.line >= 9, 'setup-6.1 spans its -setup / -body / -cleanup');
      const nextStart = item.children.all[item.children.all.indexOf(multi) + 1].range!.start.line;
      assert.ok(multi.range!.end.line < nextStart);
    });

    test('1.6 tests/math.tcl is discovered through the second default glob', async () => {
      const env = await setup();
      const item = await load(env, 'math.tcl');
      assert.deepStrictEqual(labels(item), ['math-1.1', 'math-1.2']);
    });

    test('1.7 tcl.test.include replaces the globs; the setting change refreshes the tree and the watchers', async () => {
      const env = await setup();
      const oldWatchers = env.state.watchers.length;
      assert.strictEqual(oldWatchers, 2);
      env.state.changeSetting('test.include', ['slow.test']);
      await until(() => env.ctrl.items.size === 1, 5000, 'tree refresh');
      assert.strictEqual(env.ctrl.items.all[0].label, 'slow.test');
      assert.ok(env.state.watchers.slice(0, oldWatchers).every((w) => w.disposed), 'old watchers disposed');
      assert.strictEqual(env.state.watchers.filter((w) => !w.disposed).length, 1);
    });

    test('1.8 an empty or invalid tcl.test.include falls back to the defaults', async () => {
      for (const value of [[], 'nope', null]) {
        const env = await setup({ 'test.include': value });
        assert.strictEqual(env.ctrl.items.size, 5, JSON.stringify(value));
      }
    });

    test('1.9 watcher: create adds a file item, delete removes it', async () => {
      const env = await setup();
      const w = env.state.watchers[0];
      const extra = path.join(env.ws, 'extra.test');
      fs.writeFileSync(extra, 'test e-1 {x} {} {}\n');
      w.created.fire(Uri.file(extra));
      assert.ok(env.ctrl.items.all.some((i) => i.label === 'extra.test'));
      fs.rmSync(extra);
      w.deleted.fire(Uri.file(extra));
      assert.ok(!env.ctrl.items.all.some((i) => i.label === 'extra.test'));
    });

    test('1.10 watcher: change reloads the children of a loaded file only', async () => {
      const env = await setup();
      const loadedFile = await load(env, 'probe.test');
      const w = env.state.watchers[0];
      const file = path.join(env.ws, 'probe.test');
      fs.appendFileSync(file, '\ntest probe-9.9 {added on disk} -body {return 1} -result 1\n');
      w.changed.fire(Uri.file(file));
      await until(() => labels(loadedFile).includes('probe-9.9'), 5000, 'reload of a loaded file');
      const slow = env.ctrl.file('slow.test');
      fs.appendFileSync(path.join(env.ws, 'slow.test'), '\ntest slow-9.9 {x} -body {return 1} -result 1\n');
      w.changed.fire(Uri.file(path.join(env.ws, 'slow.test')));
      await new Promise((r) => setTimeout(r, 200));
      assert.strictEqual(slow.children.size, 0, 'a file that was never expanded stays unloaded');
    });

    test('1.11 editing a loaded document updates its children without saving', async () => {
      const env = await setup();
      const item = await load(env, 'probe.test');
      const doc = env.state.addDocument(path.join(env.ws, 'probe.test'), 'test only-1 {d} {} {}\n', true);
      env.state.onDidChangeTextDocument.fire({ document: doc });
      await until(() => labels(item).join() === 'only-1', 5000, 'children update');
      doc.text = 'test a-1 {d} {} {}\ntest a-2 {d} {} {}\n';
      env.state.onDidSaveTextDocument.fire(doc);
      await until(() => labels(item).join() === 'a-1,a-2', 5000, 'children update after save');
    });

    test('1.12 an opened document that matches the globs but is not in the tree yet is added; others are ignored', async () => {
      const env = await setup();
      const fresh = path.join(env.ws, 'sub');
      fs.mkdirSync(fresh, { recursive: true });
      fs.writeFileSync(path.join(fresh, 'new.test'), 'x');
      assert.ok(!env.ctrl.items.all.some((i) => i.label === 'new.test'));
      const doc = env.state.addDocument(path.join(fresh, 'new.test'), 'test n-1 {d} {} {}\n');
      env.state.onDidChangeTextDocument.fire({ document: doc });
      await until(() => env.ctrl.items.all.some((i) => i.label === 'new.test'), 5000, 'document added');
      assert.deepStrictEqual(labels(env.ctrl.file('new.test')), ['n-1']);

      const other = env.state.addDocument(path.join(env.ws, 'plain.tcl'), 'test p-1 {d} {} {}\n');
      env.state.onDidChangeTextDocument.fire({ document: other });
      const nm = env.state.addDocument(path.join(env.ws, 'node_modules', 'pkg', 'ignored.test'), 'test n-2 {d} {} {}\n');
      env.state.onDidChangeTextDocument.fire({ document: nm });
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(!env.ctrl.items.all.some((i) => i.label === 'plain.tcl' || i.label === 'ignored.test'));
    });

    test('1.13 refresh handler rediscovers files and reloads the expanded ones', async () => {
      const env = await setup();
      const item = await load(env, 'probe.test');
      fs.appendFileSync(path.join(env.ws, 'probe.test'), '\ntest probe-7.7 {x} -body {return 1} -result 1\n');
      fs.writeFileSync(path.join(env.ws, 'late.test'), 'test l-1 {x} {} {}\n');
      await env.ctrl.refreshHandler?.();
      assert.ok(labels(item).includes('probe-7.7'));
      assert.ok(env.ctrl.items.all.some((i) => i.label === 'late.test'));
    });

    test('1.14 a file that cannot be read any more is dropped from the tree', async () => {
      const env = await setup();
      const item = env.ctrl.file('crash.test');
      fs.rmSync(path.join(env.ws, 'crash.test'));
      await env.ctrl.resolveHandler?.(item);
      assert.ok(!env.ctrl.items.all.some((i) => i.label === 'crash.test'));
    });
  });

  // ---------------------------------------------------------------- 2. Run

  suite('2. Run', () => {
    test('2.1 profiles: `Run` (Run kind, default) and `Debug` (Debug kind)', async () => {
      const { ctrl } = await setup();
      const run = ctrl.profile(1);
      assert.deepStrictEqual([run.label, run.isDefault], ['Run', true]);
      assert.strictEqual(ctrl.profile(2).label, 'Debug');
    });

    test('2.2 running a file item reports every test: pass, fail, error, skip', async () => {
      const env = await setup();
      await load(env, 'suite.test');
      const run = await env.ctrl.run([env.ctrl.file('suite.test')]);
      assert.deepStrictEqual(statuses(run), {
        'double-1.1': 'passed', 'double-1.2': 'failed', 'string-2.1': 'passed', 'list 3.1': 'passed',
        'lines-3.2': 'failed', 'error-4.1': 'failed', 'error-4.2': 'passed', 'skip-5.1': 'skipped',
        'setup-6.1': 'passed', 'glob*chars[1]': 'passed', 'old-8.1': 'passed',
      });
      assert.ok(run.ended);
      for (const name of SUITE_TESTS) {
        assert.ok(run.entry(name, 'enqueued'), `${name} enqueued`);
        if (name !== 'skip-5.1') { // tcltest prints no `start` line for a skipped test
          assert.ok(run.entry(name, 'started'), `${name} started`);
        }
      }
    });

    test('2.3 a failure carries expected / actual values, the diff message and the line of the test', async () => {
      const env = await setup();
      const file = await load(env, 'suite.test');
      const run = await env.ctrl.run([file]);
      const f = run.entry('double-1.2', 'failed')!;
      assert.strictEqual(f.message!.expectedOutput, '9');
      assert.strictEqual(f.message!.actualOutput, '8');
      assert.strictEqual(f.message!.message, 'Result should have been (exact matching):\n9\nResult was:\n8');
      const item = env.ctrl.child('suite.test', 'double-1.2');
      assert.strictEqual((f.message!.location!.range as Position).line, item.range!.start.line);
      assert.strictEqual(f.message!.location!.uri.toString(), file.uri!.toString());
    });

    test('2.4 multi-line expected and actual values are kept whole', async () => {
      const env = await setup();
      await load(env, 'suite.test');
      const run = await env.ctrl.run([env.ctrl.file('suite.test')]);
      const f = run.entry('lines-3.2', 'failed')!;
      assert.strictEqual(f.message!.actualOutput, 'alpha\nbeta');
      assert.strictEqual(f.message!.expectedOutput, 'alpha\nbeta\ngamma');
    });

    test('2.5 an error carries the raw block (return code, errorInfo) and no expected / actual', async () => {
      const env = await setup();
      await load(env, 'suite.test');
      const run = await env.ctrl.run([env.ctrl.file('suite.test')]);
      const f = run.entry('error-4.1', 'failed')!;
      assert.strictEqual(f.message!.expectedOutput, undefined);
      assert.strictEqual(f.message!.actualOutput, undefined);
      assert.match(f.message!.message, /Test generated error; Return code was: 1/);
      assert.match(f.message!.message, /errorInfo: boom/);
    });

    test('2.6 a skipped test is reported skipped, with the constraint in the output of that test', async () => {
      const env = await setup();
      await load(env, 'suite.test');
      const run = await env.ctrl.run([env.ctrl.file('suite.test')]);
      assert.ok(run.entry('skip-5.1', 'skipped'));
      assert.match(run.text, /skip-5\.1: skipped \(needsMainframe\)\r?\n/);
    });

    test('2.7 the raw output is appended with CRLF line ends only', async () => {
      const env = await setup();
      await load(env, 'suite.test');
      const run = await env.ctrl.run([env.ctrl.file('suite.test')]);
      assert.match(run.text, /---- double-1\.1 start\r\n\+\+\+\+ double-1\.1 PASSED\r\n/);
      assert.ok(!/[^\r]\n/.test(run.text), 'a bare LF in the output');
    });

    test('2.8 single tests: only the selected ones run (-match), the others keep no status', async () => {
      const env = await setup();
      await load(env, 'suite.test');
      const pick = ['list 3.1', 'glob*chars[1]', 'error-4.1'].map((n) => env.ctrl.child('suite.test', n));
      const run = await env.ctrl.run(pick);
      assert.deepStrictEqual(statuses(run), { 'list 3.1': 'passed', 'glob*chars[1]': 'passed', 'error-4.1': 'failed' });
      assert.deepStrictEqual(run.entries.filter((e) => e.status === 'enqueued').map((e) => e.item.label).sort(),
        ['error-4.1', 'glob*chars[1]', 'list 3.1']);
    });

    test('2.9 a file selected together with one of its tests runs the whole file', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      const run = await env.ctrl.run([env.ctrl.child('probe.test', 'probe-1.1'), env.ctrl.file('probe.test')]);
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'passed', 'probe-1.2': 'passed' });
    });

    test('2.10 no `include` runs everything, each file in its own directory', async () => {
      const env = await setup();
      const run = await env.ctrl.run(undefined, {});
      const res = statuses(run);
      assert.strictEqual(res['math-1.1'], 'passed');
      assert.strictEqual(res['math-1.2'], 'passed');
      assert.strictEqual(res['double-1.2'], 'failed');
      assert.strictEqual(res['probe-1.1'], 'passed');
      assert.strictEqual(res['crash-1.1'], 'passed');
    }).timeout(120000);

    test('2.11 `exclude` removes a file or a single test from the run', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      await load(env, 'suite.test');
      const run = await env.ctrl.run([env.ctrl.file('probe.test'), env.ctrl.file('suite.test')], {
        exclude: [env.ctrl.file('suite.test')],
      });
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'passed', 'probe-1.2': 'passed' });
      const run2 = await env.ctrl.run([env.ctrl.file('probe.test')], { exclude: [env.ctrl.child('probe.test', 'probe-1.2')] });
      assert.deepStrictEqual(statuses(run2), { 'probe-1.1': 'passed' });
      const run3 = await env.ctrl.run([env.ctrl.child('probe.test', 'probe-1.1')], { exclude: [env.ctrl.file('probe.test')] });
      assert.deepStrictEqual(statuses(run3), {});
    });

    test('2.12 command line: cwd = directory of the file, `-match` only for a subset, one `-verbose` argument, no tcl.run.args', async () => {
      const marker = path.join(os.tmpdir(), `marker-${process.pid}-${Date.now()}.txt`);
      tmpDirs.push(marker);
      process.env.TCLTEST_MARKER = marker;
      const env = await setup({ 'run.args': ['--bogus'] });
      await load(env, 'probe.test');
      await env.ctrl.run([env.ctrl.file('probe.test')]);
      const lines = fileLines(fs.readFileSync(marker, 'utf8'));
      assert.strictEqual(fs.realpathSync.native(lines[0]), fs.realpathSync.native(env.ws));
      assert.deepStrictEqual(lines.slice(1, 4), ['2', '-verbose', 'pass skip start error']);

      // math.tcl lives in tests/: its cwd is that directory
      fs.rmSync(marker);
      await load(env, 'math.tcl');
      const math = await env.ctrl.run([env.ctrl.file('math.tcl')]);
      assert.deepStrictEqual(statuses(math), { 'math-1.1': 'passed', 'math-1.2': 'passed' });
    });

    test('2.12b command line of a subset: `-match <names>` before the one `-verbose` argument', async () => {
      const marker = path.join(os.tmpdir(), `markerb-${process.pid}-${Date.now()}.txt`);
      tmpDirs.push(marker);
      process.env.TCLTEST_MARKER = marker;
      const env = await setup();
      await load(env, 'probe.test');
      await env.ctrl.run([env.ctrl.child('probe.test', 'probe-1.1')]);
      const lines = fileLines(fs.readFileSync(marker, 'utf8'));
      assert.deepStrictEqual(lines.slice(1, 6), ['4', '-match', 'probe-1.1', '-verbose', 'pass skip start error']);
    });

    test('2.13 names with spaces and glob characters reach tclsh as one escaped -match element', async () => {
      const env = await setup();
      await load(env, 'suite.test');
      // `glob*chars[1]` must select that test only, not `globXchars1`-like names
      const run = await env.ctrl.run([env.ctrl.child('suite.test', 'glob*chars[1]'), env.ctrl.child('suite.test', 'list 3.1')]);
      assert.deepStrictEqual(statuses(run), { 'glob*chars[1]': 'passed', 'list 3.1': 'passed' });
    });

    test('2.14 tcl.tclshPath is used when set', async () => {
      const env = await setup({ tclshPath: tclsh });
      await load(env, 'probe.test');
      const run = await env.ctrl.run([env.ctrl.file('probe.test')]);
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'passed', 'probe-1.2': 'passed' });
    });

    test('2.15 unsaved editors of the file are saved first (and only with tcl.run.saveBeforeRun)', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      const doc = env.state.addDocument(path.join(env.ws, 'probe.test'),
        'package require tcltest\nnamespace import ::tcltest::*\ntest saved-1 {x} -body {return 1} -result 1\ncleanupTests\n', true);
      const run = await env.ctrl.run([env.ctrl.file('probe.test')]);
      assert.strictEqual(doc.saved, 1);
      assert.deepStrictEqual(statuses(run), { 'saved-1': 'passed' }, 'the run uses the saved text and the new children');

      const env2 = await setup({ 'run.saveBeforeRun': false });
      await load(env2, 'probe.test');
      const doc2 = env2.state.addDocument(path.join(env2.ws, 'probe.test'), 'x', true);
      await env2.ctrl.run([env2.ctrl.file('probe.test')]);
      assert.strictEqual(doc2.saved, 0);
    });

    test('2.16 files run one after the other, in the order of the request', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      await load(env, 'math.tcl');
      const run = await env.ctrl.run([env.ctrl.file('probe.test'), env.ctrl.file('math.tcl')]);
      const started = run.entries.filter((e) => e.status === 'started').map((e) => e.item.label);
      assert.deepStrictEqual(started, ['probe-1.1', 'probe-1.2', 'math-1.1', 'math-1.2']);
    });

    test('2.17 a process that exits in the middle of a test: the tests left are errors with the exit code', async () => {
      const env = await setup();
      await load(env, 'crash.test');
      const run = await env.ctrl.run([env.ctrl.file('crash.test')]);
      assert.deepStrictEqual(statuses(run), { 'crash-1.1': 'passed', 'crash-1.2': 'errored', 'crash-1.3': 'errored' });
      assert.match(run.entry('crash-1.3', 'errored')!.message!.message, /stopped before its end \(exit code 3\)/);
      assert.ok(run.entry('crash-1.2', 'started'));
      assert.ok(!run.entry('crash-1.3', 'started'));
      assert.ok(run.ended);
    });

    const runFile = async (lines: string[]): Promise<RecordedRun> => {
      const env = await setup();
      fs.writeFileSync(path.join(env.ws, 'stop.test'),
        ['package require tcltest', 'namespace import ::tcltest::*', ...lines, ''].join('\n'));
      env.state.watchers[0].created.fire(Uri.file(path.join(env.ws, 'stop.test')));
      await load(env, 'stop.test');
      return env.ctrl.run([env.ctrl.file('stop.test')]);
    };

    test('2.17b an error between tests: the tests left are errors with the message, also after a failure', async () => {
      const run = await runFile([
        'test s-1 {ok} -body {return 1} -result 1', 'test s-2 {ko} -body {return 1} -result 2',
        'nosuchcommand', 'test s-3 {never reached} -body {return 1} -result 1', 'cleanupTests']);
      assert.deepStrictEqual(statuses(run), { 's-1': 'passed', 's-2': 'failed', 's-3': 'errored' });
      assert.match(run.entry('s-3', 'errored')!.message!.message, /invalid command name "nosuchcommand"/);
    });

    test('2.17c an error after the last test is shown on the file', async () => {
      const run = await runFile(['test s-1 {ok} -body {return 1} -result 1', 'nosuchcommand']);
      assert.deepStrictEqual(statuses(run), { 's-1': 'passed', 'stop.test': 'errored' });
    });

    test('2.17d a file that ends with `exit 1` because a test failed did not stop early', async () => {
      const run = await runFile([
        'test s-1 {ko} -body {return 1} -result 2', 'if {0} {', '    test s-2 {never runs} -body {return 1} -result 1', '}',
        'set n $::tcltest::numTests(Failed)', 'cleanupTests', 'exit [expr {$n > 0}]']);
      assert.deepStrictEqual(statuses(run), { 's-1': 'failed' });
    });

    test('2.18 a test that the file never runs (inside `if {0}`) is not an error: it stays without status', async () => {
      const env = await setup();
      fs.writeFileSync(path.join(env.ws, 'hidden.test'), [
        'package require tcltest', 'namespace import ::tcltest::*',
        'test shown-1 {runs} -body {return 1} -result 1',
        'if {0} {',
        '    test hidden-1 {never runs} -body {return 1} -result 1',
        '}', 'cleanupTests', '',
      ].join('\n'));
      env.state.watchers[0].created.fire(Uri.file(path.join(env.ws, 'hidden.test')));
      const item = await load(env, 'hidden.test');
      assert.deepStrictEqual(labels(item), ['shown-1', 'hidden-1']);
      const run = await env.ctrl.run([env.ctrl.child('hidden.test', 'hidden-1')]);
      assert.deepStrictEqual(statuses(run), {});
      assert.ok(!run.entries.some((e) => e.status === 'errored'));
    });
  });

  // ---------------------------------------------------- 4. Cancel / errors

  suite('4. Cancellation and errors', () => {
    test('4.1 cancelling kills tclsh; reported tests keep their status, the others stay without', async () => {
      const pidfile = path.join(os.tmpdir(), `pid-${process.pid}-${Date.now()}.txt`);
      tmpDirs.push(pidfile);
      process.env.TCLTEST_PIDFILE = pidfile;
      const env = await setup();
      await load(env, 'slow.test');
      const src = new CancellationTokenSource();
      const started = Date.now();
      const running = env.ctrl.run([env.ctrl.file('slow.test')], { token: src.token });
      await until(() => fs.existsSync(pidfile) && fs.readFileSync(pidfile, 'utf8').trim() !== '', 15000, 'slow test start');
      const pid = Number(fs.readFileSync(pidfile, 'utf8').trim());
      assert.ok(alive(pid));
      // The pid file may be seen before the output of the first test, which comes through a pipe.
      await until(() => statuses(env.ctrl.runs[0])['slow-1.1'] === 'passed', 15000, 'the result of slow-1.1');
      src.cancel();
      const run = await running;
      assert.ok(Date.now() - started < 30000, 'the run ends without waiting for the sleep');
      await until(() => !alive(pid), 5000, 'tclsh to die');
      assert.deepStrictEqual(statuses(run), { 'slow-1.1': 'passed' });
      assert.ok(!run.entries.some((e) => e.status === 'errored'), 'cancellation is not an error');
      assert.ok(run.ended);
    });

    test('4.2 a run cancelled before it starts spawns nothing', async () => {
      const marker = path.join(os.tmpdir(), `marker3-${process.pid}-${Date.now()}.txt`);
      tmpDirs.push(marker);
      process.env.TCLTEST_MARKER = marker;
      const env = await setup();
      await load(env, 'probe.test');
      const src = new CancellationTokenSource();
      src.cancel();
      const run = await env.ctrl.run([env.ctrl.file('probe.test')], { token: src.token });
      assert.ok(!fs.existsSync(marker));
      assert.deepStrictEqual(statuses(run), {});
      assert.ok(run.ended);
    });

    test('4.3 tclsh not found: nothing is spawned, every requested test is errored with the documented message', async () => {
      const marker = path.join(os.tmpdir(), `marker4-${process.pid}-${Date.now()}.txt`);
      tmpDirs.push(marker);
      process.env.TCLTEST_MARKER = marker;
      const env = await setup({ tclshPath: path.join(os.tmpdir(), 'no-such-dir', 'tclsh-missing') });
      await load(env, 'probe.test');
      const run = await env.ctrl.run([env.ctrl.file('probe.test')]);
      assert.ok(!fs.existsSync(marker), 'no process was started');
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'errored', 'probe-1.2': 'errored' });
      for (const e of run.entries.filter((x) => x.status === 'errored')) {
        assert.strictEqual(e.message!.message, NOT_FOUND);
      }
      assert.strictEqual(env.state.errorMessages.length, 1, 'the usual "interpreter missing" notification is shown');
      assert.ok(run.ended);
    });

    test('4.4 tclsh not found with a subset: only the requested tests are errored', async () => {
      const env = await setup({ tclshPath: path.join(os.tmpdir(), 'no-such-dir', 'tclsh-missing') });
      await load(env, 'probe.test');
      const run = await env.ctrl.run([env.ctrl.child('probe.test', 'probe-1.2')]);
      assert.deepStrictEqual(statuses(run), { 'probe-1.2': 'errored' });
    });

    test('4.5 tclsh not found with several files: every file is errored (the notification is shown per file)', async () => {
      const env = await setup({ tclshPath: path.join(os.tmpdir(), 'no-such-dir', 'tclsh-missing') });
      await load(env, 'probe.test');
      await load(env, 'math.tcl');
      const run = await env.ctrl.run([env.ctrl.file('probe.test'), env.ctrl.file('math.tcl')]);
      assert.deepStrictEqual(statuses(run), {
        'probe-1.1': 'errored', 'probe-1.2': 'errored', 'math-1.1': 'errored', 'math-1.2': 'errored',
      });
    });

    test('4.5b the "interpreter missing" notification is not awaited and shown once per run', async () => {
      const env = await setup({ tclshPath: path.join(os.tmpdir(), 'no-such-dir', 'tclsh-missing') });
      env.state.holdErrorMessages = true;
      await load(env, 'probe.test');
      await load(env, 'math.tcl');
      const run = await env.ctrl.run([env.ctrl.file('probe.test'), env.ctrl.file('math.tcl')]);
      assert.ok(run.ended, 'the run ends although the notification is still open');
      assert.strictEqual(statuses(run)['math-1.1'], 'errored');
      assert.strictEqual(env.state.errorMessages.length, 1);
    });

    test('4.6 a process that cannot be spawned: tests are errored with the system message', async () => {
      const env = await setup();
      const fake = path.join(env.ws, 'not-executable.exe');
      fs.writeFileSync(fake, 'x');
      fs.chmodSync(fake, 0o644);
      env.state.settings.tclshPath = fake;
      await load(env, 'probe.test');
      const run = await env.ctrl.run([env.ctrl.file('probe.test')]);
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'errored', 'probe-1.2': 'errored' });
      const msg = run.entry('probe-1.1', 'errored')!.message!.message;
      assert.match(msg, process.platform === 'win32' ? /^spawn UNKNOWN/ : /EACCES/);
      assert.notStrictEqual(msg, NOT_FOUND);
    });
  });

  // -------------------------------------------------------------- 3. Debug

  suite('3. Debug', () => {
    function output(send: (m: unknown) => void, text: string, category = 'stdout'): void {
      send({ type: 'event', event: 'output', body: { category, output: text } });
    }

    test('3.1 starts one `tcl` launch session per file with program and args; -match only for a subset', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      await load(env, 'math.tcl');
      await env.ctrl.run([env.ctrl.file('probe.test'), env.ctrl.child('math.tcl', 'math-1.2')], { debug: true });
      assert.strictEqual(env.state.debugCalls.length, 2);
      const [a, b] = env.state.debugCalls.map((c) => c.config);
      assert.strictEqual(a.type, 'tcl');
      assert.strictEqual(a.request, 'launch');
      assert.strictEqual(a.program, path.join(env.ws, 'probe.test'));
      assert.deepStrictEqual(a.args, ['-verbose', 'pass skip start error']);
      assert.strictEqual(b.program, path.join(env.ws, 'tests', 'math.tcl'));
      assert.deepStrictEqual(b.args, ['-match', 'math-1.2', '-verbose', 'pass skip start error']);
    });

    test('3.2 statuses come from the adapter `output` events (stdout / stderr, not console); the run ends when the session terminates', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      env.state.debugScript = async (_s, send, end) => {
        output(send, '---- probe-1.1 start\r\n++++ probe-1.1 PASSED\r\n---- probe-1.2 st');
        output(send, 'art\r\n==== probe-1.2 wrong FAILED\r\n---- Result was:\r\n1\r\n', 'stderr');
        output(send, '---- Result should have been (exact matching):\r\n2\r\n==== probe-1.2 FAILED\r\n');
        output(send, '++++ probe-1.1 SKIPPED: console-only\r\n', 'console');
        end();
      };
      const run = await env.ctrl.run([env.ctrl.file('probe.test')], { debug: true });
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'passed', 'probe-1.2': 'failed' });
      assert.strictEqual(run.entry('probe-1.2', 'failed')!.message!.expectedOutput, '2');
      assert.ok(run.ended);
    });

    test('3.2b a debugged file that stops on an error: the tests left are errors', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      env.state.debugScript = async (_s, send, end) => {
        output(send, '++++ probe-1.1 PASSED\r\n');
        output(send, 'invalid command name "nosuch"\n', 'stderr');
        send({ type: 'event', event: 'exited', body: { exitCode: 1 } });
        end();
      };
      const run = await env.ctrl.run([env.ctrl.file('probe.test')], { debug: true });
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'passed', 'probe-1.2': 'errored' });
      assert.match(run.entry('probe-1.2', 'errored')!.message!.message, /exit code 1\).*\ninvalid command name "nosuch"/);
    });

    test('3.3 sessions are sequential: the second starts after the first terminated', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      await load(env, 'math.tcl');
      let open = 0;
      let maxOpen = 0;
      env.state.debugScript = async (_s, _send, end) => {
        maxOpen = Math.max(maxOpen, ++open);
        await new Promise((r) => setTimeout(r, 30));
        open--;
        end();
      };
      await env.ctrl.run([env.ctrl.file('probe.test'), env.ctrl.file('math.tcl')], { debug: true });
      assert.strictEqual(env.state.debugCalls.length, 2);
      assert.strictEqual(maxOpen, 1);
    });

    test('3.4 a debug session that does not start errors the requested tests', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      env.state.debugScript = () => false;
      const run = await env.ctrl.run([env.ctrl.file('probe.test')], { debug: true });
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'errored', 'probe-1.2': 'errored' });
      assert.strictEqual(run.entry('probe-1.1', 'errored')!.message!.message, 'The debug session did not start.');
    });

    test('3.5 cancelling a debug run stops the session; unreported tests stay without status', async () => {
      const env = await setup();
      await load(env, 'probe.test');
      const src = new CancellationTokenSource();
      env.state.debugScript = async (_s, send) => {
        output(send, '---- probe-1.1 start\r\n++++ probe-1.1 PASSED\r\n');
        setTimeout(() => src.cancel(), 20);
      };
      const run = await env.ctrl.run([env.ctrl.file('probe.test')], { debug: true, token: src.token });
      assert.strictEqual(env.state.stopped.length, 1);
      assert.deepStrictEqual(statuses(run), { 'probe-1.1': 'passed' });
      assert.ok(!run.entries.some((e) => e.status === 'errored'));
      assert.ok(run.ended);
    });
  });
});
