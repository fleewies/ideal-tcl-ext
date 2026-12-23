import * as assert from 'assert';
import * as path from 'path';
import {
  candidateNames,
  getPatchLevel,
  isSupportedVersion,
  resolveInterpreter,
  wellKnownDirs,
} from '../../interpreter';

suite('interpreter resolution', () => {
  test('Windows candidates prefer the 8.6 threaded build', () => {
    assert.deepStrictEqual(candidateNames('tclsh', 'win32'), ['tclsh86t.exe', 'tclsh86.exe', 'tclsh.exe']);
    assert.deepStrictEqual(candidateNames('wish', 'win32'), ['wish86t.exe', 'wish86.exe', 'wish.exe']);
  });

  test('Windows well-known dirs include Program Files\\Tcl\\bin', () => {
    const dirs = wellKnownDirs('win32', { ProgramFiles: 'C:\\Program Files' });
    assert.ok(dirs.includes('C:\\Tcl\\bin'));
    assert.ok(dirs.includes('C:\\Program Files\\Tcl\\bin'));
  });

  test('finds tclsh86t.exe on PATH before tclsh.exe', () => {
    const files = new Set(['C:\\Tcl\\bin\\tclsh.exe', 'C:\\Tcl\\bin\\tclsh86t.exe']);
    const found = resolveInterpreter('tclsh', {
      platform: 'win32',
      env: { PATH: 'C:\\Windows;C:\\Tcl\\bin' },
      isFile: (p) => files.has(p),
    });
    assert.strictEqual(found, 'C:\\Tcl\\bin\\tclsh86t.exe');
  });

  test('falls back to Program Files when PATH has no Tcl', () => {
    const exe = 'C:\\Program Files\\Tcl\\bin\\wish.exe';
    const found = resolveInterpreter('wish', {
      platform: 'win32',
      env: { PATH: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      isFile: (p) => p === exe,
    });
    assert.strictEqual(found, exe);
  });

  test('configured absolute path wins, and must exist', () => {
    const exe = 'D:\\tools\\tcl\\tclsh.exe';
    const opts = { platform: 'win32' as const, env: { PATH: '' }, isFile: (p: string) => p === exe };
    assert.strictEqual(resolveInterpreter('tclsh', { ...opts, configured: exe }), exe);
    assert.strictEqual(resolveInterpreter('tclsh', { ...opts, configured: 'D:\\missing\\tclsh.exe' }), undefined);
  });

  test('configured bare name is looked up on PATH with .exe', () => {
    const found = resolveInterpreter('tclsh', {
      platform: 'win32',
      configured: 'tclsh86t',
      env: { Path: 'C:\\Tcl\\bin' },
      isFile: (p) => p === 'C:\\Tcl\\bin\\tclsh86t.exe',
    });
    assert.strictEqual(found, 'C:\\Tcl\\bin\\tclsh86t.exe');
  });

  test('returns undefined when nothing is installed', () => {
    assert.strictEqual(
      resolveInterpreter('tclsh', { platform: 'win32', env: { PATH: 'C:\\Windows' }, isFile: () => false }),
      undefined,
    );
  });

  test('version check accepts only 8.6.x', () => {
    assert.ok(isSupportedVersion('8.6.14'));
    assert.ok(isSupportedVersion('8.6'));
    assert.ok(!isSupportedVersion('8.5.19'));
    assert.ok(!isSupportedVersion('9.0.1'));
  });
});

// Runs against the real interpreter of this machine (CI installs Tcl 8.6).
suite('real tclsh', function () {
  this.timeout(20000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });

  test('a Tcl 8.6 interpreter is installed', function () {
    if (!tclsh && !process.env.CI) {
      this.skip();
    }
    assert.ok(tclsh, 'tclsh not found: set TCLSH or install Tcl 8.6');
  });

  test('reports an 8.6 patch level', async function () {
    if (!tclsh) {
      this.skip();
    }
    const level = await getPatchLevel(tclsh!);
    assert.ok(isSupportedVersion(level), `unexpected version ${level}`);
  });

  test('sqlite3 package works (fixture script)', async function () {
    if (!tclsh) {
      this.skip();
    }
    const { execFileSync } = await import('child_process');
    const fixture = path.join(__dirname, '..', '..', '..', 'test', 'fixtures', 'sqlite_demo.tcl');
    const out = execFileSync(tclsh!, [fixture], { encoding: 'utf8' }).trim();
    assert.strictEqual(out, 'users=2 who=bob');
  });

  test('Tk 8.6 loads and opens a window (fixture script)', async function () {
    if (!tclsh || (process.platform === 'linux' && !process.env.DISPLAY)) {
      this.skip();
    }
    const { execFileSync } = await import('child_process');
    const fixture = path.join(__dirname, '..', '..', '..', 'test', 'fixtures', 'tk_smoke.tcl');
    const out = execFileSync(tclsh!, [fixture], { encoding: 'utf8' }).trim();
    assert.ok(isSupportedVersion(out), `unexpected Tk version ${out}`);
  });
});
