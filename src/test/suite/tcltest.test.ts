// tcltest in the Test Explorer, inside a real VS Code (docs/specs/tcltest-explorer.md). The workspace is
// test/fixtures. The extension does not expose its TestController, so the tests observe what the run does to the
// outside: the processes it starts (command line, directory, kill), through files written by the fixtures
// `tcltest/probe.test` and `tcltest/slow.test` (TCLTEST_MARKER / TCLTEST_PIDFILE). Statuses, diffs and the
// notification are covered with a fake `vscode` in src/test/unit/tcltest_controller.test.ts.
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const fixtures = path.join(root, 'test', 'fixtures');
const EXT_ID = 'fleewies.vscode-tcl-tk';

async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error(`timeout waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

function fileLines(text: string): string[] {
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

suite('tcltest in the Test Explorer (VS Code host)', function () {
  this.timeout(90000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tcltest-host-'));
  const marker = path.join(tmp, 'marker.txt');
  const pidfile = path.join(tmp, 'pid.txt');
  const settingsDir = path.join(fixtures, '.vscode');
  const hadSettingsDir = fs.existsSync(settingsDir);
  const tcl = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('tcl');

  suiteSetup(async function () {
    if (!resolveInterpreter('tclsh')) {
      this.skip();
    }
    await vscode.extensions.getExtension(EXT_ID)!.activate();
    process.env.TCLTEST_MARKER = marker;
    process.env.TCLTEST_PIDFILE = pidfile;
  });

  setup(() => {
    fs.rmSync(marker, { force: true });
    fs.rmSync(pidfile, { force: true });
  });

  suiteTeardown(async () => {
    delete process.env.TCLTEST_MARKER;
    delete process.env.TCLTEST_PIDFILE;
    for (const key of ['test.include', 'tclshPath']) {
      await tcl().update(key, undefined, vscode.ConfigurationTarget.Workspace);
    }
    if (!hadSettingsDir) {
      fs.rmSync(settingsDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  /** Restricts the tree to one file and waits until the controller shows exactly that file. */
  async function only(glob: string): Promise<void> {
    await tcl().update('test.include', [glob], vscode.ConfigurationTarget.Workspace);
    const ctrl = (vscode.extensions.getExtension(EXT_ID)!.exports as { testController?: vscode.TestController }).testController;
    assert.ok(ctrl, 'the extension exposes its TestController');
    const labels = (): string[] => {
      const out: string[] = [];
      ctrl.items.forEach((i) => out.push(i.label));
      return out;
    };
    await until(() => labels().join() === path.basename(glob), 30000, `the tree to show only ${glob}`);
  }

  test('2. Run: runAll starts tclsh in the directory of the file with `-verbose {pass skip start error}`', async () => {
    await only('tcltest/probe.test');
    await vscode.commands.executeCommand('testing.runAll');
    await until(() => fs.existsSync(marker), 30000, 'the probe test to run');
    await until(() => fileLines(fs.readFileSync(marker, 'utf8')).length >= 4, 10000, 'the marker content');
    const lines = fileLines(fs.readFileSync(marker, 'utf8'));
    // realpath.native normalizes the case of the drive letter on Windows (D:\ / d:\)
    assert.strictEqual(fs.realpathSync.native(lines[0]), fs.realpathSync.native(path.join(fixtures, 'tcltest')));
    assert.deepStrictEqual(lines.slice(1, 4), ['2', '-verbose', 'pass skip start error'], 'no -match for a whole file');
  });

  test('4. Cancellation: testing.cancelRun kills the tclsh of the run', async () => {
    await only('tcltest/slow.test');
    // runAll only returns when the run is over: do not wait for it before cancelling
    const running = Promise.resolve(vscode.commands.executeCommand('testing.runAll'));
    await until(() => fs.existsSync(pidfile) && fs.readFileSync(pidfile, 'utf8').trim() !== '', 60000, 'the slow test to start');
    const content = fs.readFileSync(pidfile, 'utf8');
    const pid = parseInt(content.trim(), 10);
    assert.ok(Number.isInteger(pid) && pid > 0, `pid file content ${JSON.stringify(content)}`);
    assert.ok(alive(pid), `tclsh is running (pid ${pid})`);
    await vscode.commands.executeCommand('testing.cancelRun');
    await until(() => !alive(pid), 10000, 'tclsh to be killed');
    await running;
  });

  test('4. tclsh not found: no process is started', async () => {
    await only('tcltest/probe.test');
    await tcl().update('tclshPath', path.join(tmp, 'missing', 'tclsh'), vscode.ConfigurationTarget.Workspace);
    try {
      const running = Promise.resolve(vscode.commands.executeCommand('testing.runAll'));
      await new Promise((r) => setTimeout(r, 8000));
      await vscode.commands.executeCommand('testing.cancelRun');
      await running;
      assert.ok(!fs.existsSync(marker), 'tclsh was started although it was not found');
    } finally {
      await tcl().update('tclshPath', undefined, vscode.ConfigurationTarget.Workspace);
    }
  });

  test('3. Debug: testing.debugAll launches the extension debugger with the same arguments', async () => {
    await only('tcltest/probe.test');
    // like runAll, debugAll returns when the session is over
    const debugging = Promise.resolve(vscode.commands.executeCommand('testing.debugAll'));
    await until(() => fs.existsSync(marker) && fileLines(fs.readFileSync(marker, 'utf8')).length >= 4, 40000,
      'the probe test to run under the debugger');
    const lines = fileLines(fs.readFileSync(marker, 'utf8'));
    assert.deepStrictEqual(lines.slice(2, 4), ['-verbose', 'pass skip start error']);
    try {
      await until(() => vscode.debug.activeDebugSession === undefined, 20000, 'the debug session to end');
    } finally {
      if (vscode.debug.activeDebugSession) {
        await vscode.commands.executeCommand('workbench.action.debug.stop');
      }
      await debugging;
    }
  });
});
