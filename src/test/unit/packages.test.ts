import * as assert from 'assert';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LspConnection } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const fixture = path.join(root, 'test', 'fixtures', 'packages');

interface Cmd {
  name: string;
  kind: string;
  args: Array<{ name: string; default?: string }>;
  subcommands: Cmd[];
  options: string[];
  methods?: Array<{ name: string; args: Array<{ name: string; default?: string }> }>;
  constructor?: Array<{ name: string; default?: string }>;
  superclasses?: string[];
}
interface PackageInfo {
  name: string;
  requested: string;
  status: string;
  source: string;
  error: string;
  locations: Array<{ uri: string; line: number; character: number }>;
  signature: { package: string; version: string; truncated?: boolean; commands: Cmd[] } | null;
}
interface PackagesResult {
  scanning: boolean;
  packages: PackageInfo[];
}

const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
const wish = resolveInterpreter('wish', { configured: process.env.WISH });
const tmpDirs: string[] = [];
/** Itcl is not part of every Tcl installation. */
const hasItcl = !!tclsh && spawnSync(tclsh, [], { input: 'if {[catch {package require Itcl}]} {exit 1}', encoding: 'utf8' }).status === 0;

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `tcl-pkg-${prefix}-`));
  tmpDirs.push(d);
  return d;
}

/** A temp workspace holding main.tcl and copies of the given fixture packages under lib/. */
function workspace(mainText: string, libs: string[]): string {
  const ws = tmp('ws');
  fs.mkdirSync(path.join(ws, 'lib'));
  for (const l of libs) {
    fs.cpSync(path.join(fixture, 'lib', l), path.join(ws, 'lib', l), { recursive: true });
  }
  fs.writeFileSync(path.join(ws, 'main.tcl'), mainText);
  return ws;
}

class Session {
  conn = new LspConnection();
  private count = 0;
  private waiters: Array<{ n: number; resolve: () => void }> = [];
  notifications: Array<{ method: string; params: any }> = [];

  async start(ws: string, options: Record<string, unknown> = {}): Promise<this> {
    this.conn.on('notification', (method: string, params: any) => {
      this.notifications.push({ method, params });
      if (method === 'tcl/packagesIndexed') {
        this.count++;
        this.waiters.filter((w) => w.n <= this.count).forEach((w) => w.resolve());
        this.waiters = this.waiters.filter((w) => w.n > this.count);
      }
    });
    this.conn.start({ interpreter: tclsh!, serverPath: path.join(root, 'lsp', 'server.tcl') });
    const uri = pathToFileURL(ws).toString();
    await this.conn.request('initialize', {
      processId: process.pid,
      rootUri: uri,
      workspaceFolders: [{ uri, name: 'ws' }],
      capabilities: {},
      initializationOptions: { tclshPath: tclsh, packagesCacheDir: tmp('cache'), ...options },
    });
    this.conn.notify('initialized', {});
    await this.indexed(1);
    return this;
  }

  /** Resolves when the n-th tcl/packagesIndexed notification has been received. */
  indexed(n: number, timeoutMs = 30000): Promise<void> {
    if (this.count >= n) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no tcl/packagesIndexed #${n}`)), timeoutMs);
      this.waiters.push({ n, resolve: () => { clearTimeout(t); resolve(); } });
    });
  }

  async packages(): Promise<Map<string, PackageInfo>> {
    const res = await this.conn.request<PackagesResult>('tcl/packages', {});
    return new Map(res.packages.map((p) => [p.name, p]));
  }

  stop(): Promise<void> {
    return this.conn.stop();
  }
}

async function withSession<T>(ws: string, options: Record<string, unknown>, fn: (s: Session) => Promise<T>): Promise<T> {
  const s = await new Session().start(ws, options);
  try {
    return await fn(s);
  } finally {
    await s.stop();
  }
}

function cmdOf(info: PackageInfo | undefined, name: string): Cmd {
  assert.ok(info, 'package missing');
  assert.strictEqual(info!.status, 'ok', `package ${info!.name}: ${info!.error}`);
  const c = info!.signature!.commands.find((x) => x.name === name);
  assert.ok(c, `command ${name} missing in ${info!.signature!.commands.map((x) => x.name).join(', ')}`);
  return c!;
}

const names = (l: Array<{ name: string }>) => l.map((x) => x.name).sort();
const strip = (s: string) => s.replace(/^::/, '');

// Smoke test; the full coverage follows docs/specs/package-analysis.md.
suite('Tcl package analysis', function () {
  this.timeout(60000);
  let conn: LspConnection;
  let indexed: Promise<void>;

  suiteSetup(async function () {
    if (!tclsh) {
      this.skip();
    }
    conn = new LspConnection();
    indexed = new Promise((resolve) => {
      conn.on('notification', (method: string) => {
        if (method === 'tcl/packagesIndexed') {
          resolve();
        }
      });
    });
    conn.start({ interpreter: tclsh!, serverPath: path.join(root, 'lsp', 'server.tcl') });
    const uri = pathToFileURL(fixture).toString();
    await conn.request('initialize', {
      processId: process.pid,
      rootUri: uri,
      workspaceFolders: [{ uri, name: 'packages' }],
      capabilities: {},
      initializationOptions: { packagesCacheDir: path.join(os.tmpdir(), `tcl-packages-test-${process.pid}`), tclshPath: tclsh },
    });
    conn.notify('initialized', {});
    await indexed;
  });

  suiteTeardown(async () => {
    await conn?.stop();
    for (const d of tmpDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('introspects a package of the workspace and reports a missing one', async () => {
    const res = await conn.request<{ packages: PackageInfo[] }>('tcl/packages', {});
    const by = new Map(res.packages.map((p) => [p.name, p]));
    const demo = by.get('demo')!;
    assert.strictEqual(demo.status, 'ok');
    assert.strictEqual(demo.source, 'introspect');
    assert.strictEqual(demo.signature!.version, '1.2');
    const kinds = new Map(demo.signature!.commands.map((c) => [c.name, c.kind]));
    assert.strictEqual(kinds.get('demo'), 'ensemble');
    assert.strictEqual(kinds.get('demo::add'), 'proc');
    assert.strictEqual(kinds.get('demo::Counter'), 'oo-class');
    assert.strictEqual(by.get('nonexistent_pkg')!.status, 'failed');
  });
});

function needTcl(ctx: Mocha.Context): void {
  if (!tclsh) {
    ctx.skip();
  }
}

suite('Tcl package analysis: detection', function () {
  this.timeout(60000);
  suiteSetup(function () {
    needTcl(this);
  });

  const lines = [
    'package require det_plain', // 0
    'package require det_ver 1.2', // 1
    'package require -exact det_exact 2.5', // 2
    'if {1} {package require det_if}', // 3
    'catch {package require det_catch 3.0}', // 4
    'set x [package require det_sub]', // 5
    '# package require det_comment', // 6
    '    # package require det_comment2', // 7
    'package require $dyn', // 8
    'package require "det_quoted"', // 9
    'package require [string cat a b]', // 10
    'package require {det_brace}', // 11
    'package require Tcl 8.6', // 12
    'package require det_range 1.0-2.0', // 13
    '    package require det_indent', // 14
    'package require det_ver 1.10', // 15
  ];

  test('finds literal package require forms and ignores the others', async () => {
    const ws = workspace(lines.join('\n') + '\n', []);
    await withSession(ws, {}, async (s) => {
      const by = await s.packages();
      for (const n of ['det_plain', 'det_ver', 'det_exact', 'det_if', 'det_catch', 'det_sub', 'det_range', 'det_indent']) {
        assert.ok(by.has(n), `${n} should be detected`);
      }
      assert.deepStrictEqual([...by.keys()].filter((k) => !k.startsWith('det_')), [], 'only det_* packages expected');
      for (const n of ['det_comment', 'det_comment2', 'det_quoted', 'det_brace']) {
        assert.ok(!by.has(n), `${n} should be ignored`);
      }
      assert.strictEqual(by.size, 8);
      assert.strictEqual(by.get('det_plain')!.requested, '');
      assert.strictEqual(by.get('det_exact')!.requested, '2.5');
      assert.strictEqual(by.get('det_catch')!.requested, '3.0');
      assert.strictEqual(by.get('det_range')!.requested, '1.0-2.0');
    });
  });

  test('reports line and character of the package name, and the highest requested version', async () => {
    const ws = workspace(lines.join('\n') + '\n', []);
    await withSession(ws, {}, async (s) => {
      const by = await s.packages();
      const check = (name: string, line: number) => {
        const locs = by.get(name)!.locations.filter((l) => l.uri.endsWith('main.tcl'));
        const hit = locs.find((l) => l.line === line);
        assert.ok(hit, `${name} at line ${line}: ${JSON.stringify(locs)}`);
        assert.strictEqual(hit!.character, lines[line].indexOf(name), `${name} character`);
      };
      check('det_plain', 0);
      check('det_ver', 1);
      check('det_exact', 2);
      check('det_if', 3);
      check('det_catch', 4);
      check('det_sub', 5);
      check('det_indent', 14);
      check('det_ver', 15);
      assert.strictEqual(by.get('det_ver')!.locations.length, 2);
      assert.strictEqual(by.get('det_ver')!.requested, '1.10', 'highest version text');
    });
  });

  test('a document opened in the editor and then changed adds a package', async () => {
    const ws = workspace('package require det_first\n', []);
    await withSession(ws, {}, async (s) => {
      const uri = pathToFileURL(path.join(ws, 'extra.tcl')).toString();
      s.conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text: '# nothing\n' } });
      s.conn.notify('textDocument/didChange', {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text: 'set a 1\npackage require det_added 4.0\n' }],
      });
      let info: PackageInfo | undefined;
      for (let i = 0; i < 40 && !info; i++) {
        await new Promise((r) => setTimeout(r, 250));
        info = (await s.packages()).get('det_added');
      }
      assert.ok(info, 'det_added detected after the change');
      assert.strictEqual(info!.requested, '4.0');
      assert.ok(info!.locations.some((l) => l.uri === uri && l.line === 1 && l.character === 'package require '.length));
    });
  });
});

suite('Tcl package analysis: introspection', function () {
  this.timeout(60000);
  suiteSetup(function () {
    needTcl(this);
  });

  const all = ['tpkg_procs', 'tpkg_ens', 'tpkg_oo', 'tpkg_probe', 'tpkg_deny', 'demo', 'tpkg_itcl'];
  let by: Map<string, PackageInfo>;
  let ws: string;
  let notifications: Session['notifications'];

  suiteSetup(async function () {
    if (!tclsh) {
      return;
    }
    ws = workspace(all.map((n) => `package require ${n}`).join('\n') + '\n', all);
    await withSession(ws, {}, async (s) => {
      by = await s.packages();
      notifications = s.notifications;
    });
  });

  test('every package of the fixture is introspected', () => {
    for (const n of all.filter((x) => hasItcl || x !== 'tpkg_itcl')) {
      assert.strictEqual(by.get(n)!.status, 'ok', `${n}: ${by.get(n)!.error}`);
      assert.strictEqual(by.get(n)!.source, 'introspect', n);
    }
    assert.ok(notifications.some((x) => x.method === 'tcl/packagesIndexed'));
  });

  test('procs: args, defaults, commands created outside the package namespace, sorted names', () => {
    const sig = by.get('tpkg_procs')!.signature!;
    assert.strictEqual(sig.version, '2.0');
    const f = cmdOf(by.get('tpkg_procs'), 'tpkg_procs::f');
    assert.strictEqual(f.kind, 'proc');
    assert.deepStrictEqual(f.args, [{ name: 'x' }, { name: 'y', default: 'a b' }, { name: 'args' }]);
    const g = cmdOf(by.get('tpkg_procs'), 'tpkg_procs_global');
    assert.deepStrictEqual(g.args, [{ name: 'p' }, { name: 'q', default: '5' }]);
    const ns = sig.commands.map((c) => c.name);
    assert.deepStrictEqual(ns, [...ns].sort(), 'commands sorted by name');
    assert.ok(ns.every((n) => !n.startsWith('::')), 'no leading ::');
    for (const c of sig.commands) {
      for (const k of ['name', 'kind', 'args', 'subcommands', 'options']) {
        assert.ok(k in c, `${c.name} has ${k}`);
      }
    }
  });

  test('ensemble from -map: sub-commands with the args of their proc targets', () => {
    const e = cmdOf(by.get('tpkg_ens'), 'tpkg_ens');
    assert.strictEqual(e.kind, 'ensemble');
    assert.deepStrictEqual(names(e.subcommands), ['alpha', 'beta']);
    assert.deepStrictEqual(e.subcommands.find((x) => x.name === 'alpha')!.args, [{ name: 'a' }, { name: 'b', default: '2' }]);
  });

  test('ensemble from -subcommands and from exported procs', () => {
    const e2 = cmdOf(by.get('tpkg_ens'), 'tpkg_ens2');
    assert.strictEqual(e2.kind, 'ensemble');
    assert.deepStrictEqual(names(e2.subcommands), ['one', 'two']);
    const e3 = cmdOf(by.get('tpkg_ens'), 'tpkg_ens3');
    assert.deepStrictEqual(names(e3.subcommands), ['down', 'up']);
    assert.deepStrictEqual(e3.subcommands.find((x) => x.name === 'down')!.args, [{ name: 'n' }, { name: 'm', default: '1' }]);
    const demo = cmdOf(by.get('demo'), 'demo');
    assert.deepStrictEqual(names(demo.subcommands), ['add', 'sub']);
  });

  test('TclOO class: methods with args, constructor, superclasses', () => {
    const child = cmdOf(by.get('tpkg_oo'), 'tpkg_oo::Child');
    assert.strictEqual(child.kind, 'oo-class');
    const run = child.methods!.find((m) => m.name === 'run')!;
    assert.deepStrictEqual(run.args, [{ name: 'x' }]);
    assert.ok(child.methods!.some((m) => m.name === 'stop'));
    assert.deepStrictEqual((child as any).constructor, [{ name: 'a' }, { name: 'b', default: '2' }]);
    assert.deepStrictEqual((child.superclasses ?? []).map(strip), ['tpkg_oo::Base']);
    const base = cmdOf(by.get('tpkg_oo'), 'tpkg_oo::Base');
    assert.deepStrictEqual(base.methods!.find((m) => m.name === 'hello')!.args, [{ name: 'name' }, { name: 'greeting', default: 'hi' }]);
  });

  test('Itcl classes: methods and inheritance, and the process survives probing', function () {
    if (!hasItcl) {
      this.skip();
    }
    const p = by.get('tpkg_itcl')!;
    assert.strictEqual(p.status, 'ok', p.error);
    const derived = cmdOf(p, 'tpkg_itcl::Derived');
    assert.strictEqual(derived.kind, 'itcl-class');
    assert.strictEqual(cmdOf(p, 'tpkg_itcl::Base').kind, 'itcl-class');
    assert.deepStrictEqual((derived.superclasses ?? []).map(strip), ['tpkg_itcl::Base']);
    assert.ok(derived.methods!.some((m) => m.name === 'extra'));
    // Optional arguments keep their name and default, as for procs (Itcl 4 reports ?greeting? in -args)
    const hello = cmdOf(p, 'tpkg_itcl::Base').methods!.find((m) => m.name === 'hello')!;
    assert.deepStrictEqual(hello.args, [{ name: 'greeting', default: 'hi' }]);
    const mixed = cmdOf(p, 'tpkg_itcl::Base').methods!.find((m) => m.name === 'mixed')!;
    assert.deepStrictEqual(mixed.args, [{ name: 'a' }, { name: 'b', default: '2' }, { name: 'c', default: 'x' }, { name: 'args' }]);
    assert.deepStrictEqual((derived as any).constructor, [{ name: 'p' }, { name: 'q' }], 'own constructor, not the parent one');
    const configure = derived.methods!.find((m) => m.name === 'configure');
    if (configure) {
      assert.ok(configure.args.every((a) => /^[A-Za-z_]\w*$/.test(a.name)), JSON.stringify(configure.args));
    }
    assert.deepStrictEqual((cmdOf(p, 'tpkg_itcl::Base') as any).constructor, [{ name: 'n' }]);
    assert.strictEqual(p.source, 'introspect', 'no crash: the first, probing run gave the result');
  });

  test('C-like command probed through "bad option" errors, with a depth limit of 2', () => {
    const c = cmdOf(by.get('tpkg_probe'), 'cmd_option');
    assert.strictEqual(c.kind, 'command');
    assert.deepStrictEqual([...c.options].sort(), ['-alpha', '-beta']);
    assert.deepStrictEqual(names(c.subcommands), ['alpha', 'beta', 'delta', 'get']);
    const get = c.subcommands.find((x) => x.name === 'get')!;
    assert.deepStrictEqual(names(get.subcommands), ['x', 'y', 'z']);
    const z = get.subcommands.find((x) => x.name === 'z')!;
    assert.deepStrictEqual(z.subcommands, [], 'third level is not probed');
  });

  test('"bad subcommand", "unknown or ambiguous subcommand", "unknown subcommand" and "should be one of" forms', () => {
    const p = by.get('tpkg_probe');
    assert.deepStrictEqual(names(cmdOf(p, 'cmd_bad_sub').subcommands), ['one', 'three', 'two']);
    assert.deepStrictEqual(names(cmdOf(p, 'cmd_ambig').subcommands), ['blue', 'green', 'red']);
    assert.deepStrictEqual(names(cmdOf(p, 'cmd_unknown').subcommands), ['left', 'right']);
    const o = cmdOf(p, 'cmd_oneof');
    assert.deepStrictEqual(o.options, ['-fast']);
    assert.deepStrictEqual(names(o.subcommands), ['medium', 'slow']);
  });

  test('deny-listed names are described but never called', () => {
    const dir = path.join(ws, 'lib', 'tpkg_deny');
    const called = fs.readdirSync(dir).filter((f) => f.startsWith('called_'));
    assert.deepStrictEqual(called, [], 'a deny-listed command was called');
    const d = by.get('tpkg_deny');
    cmdOf(d, 'kill');
    cmdOf(d, 'destroy');
    const safe = cmdOf(d, 'safe_cmd');
    assert.deepStrictEqual(names(safe.subcommands), ['delete', 'get', 'list']);
  });

  test('packages that fail, are empty or call exit do not stop the others', async () => {
    const libs = ['tpkg_fail', 'tpkg_empty', 'tpkg_exit', 'tpkg_procs'];
    const w = workspace(libs.map((n) => `package require ${n}`).join('\n') + '\n', libs);
    await withSession(w, {}, async (s) => {
      const r = await s.packages();
      const fail = r.get('tpkg_fail')!;
      assert.strictEqual(fail.status, 'failed');
      assert.match(fail.error, /boom_load_failure/);
      assert.strictEqual(fail.signature, null);
      const empty = r.get('tpkg_empty')!;
      assert.strictEqual(empty.status, 'failed', 'no commands found by any means counts as a failure');
      assert.ok(empty.error.length > 0);
      const ex = r.get('tpkg_exit')!;
      assert.strictEqual(ex.status, 'failed');
      assert.ok(ex.error.length > 0);
      assert.strictEqual(r.get('tpkg_procs')!.status, 'ok');
    });
  });

  test('a package slower than 10 s is killed and reported as a timeout', async function () {
    this.timeout(40000);
    const w = workspace('package require tpkg_slow\npackage require tpkg_procs\n', ['tpkg_slow', 'tpkg_procs']);
    const t0 = Date.now();
    await withSession(w, {}, async (s) => {
      const r = await s.packages();
      const slow = r.get('tpkg_slow')!;
      assert.strictEqual(slow.status, 'failed');
      assert.match(slow.error, /^timeout/);
      assert.ok(Date.now() - t0 < 30000, 'killed, not waited for the full 30 s');
      assert.strictEqual(r.get('tpkg_procs')!.status, 'ok', 'the queue goes on');
    });
  });

  test('Tk widgets are described (needs wish and a display)', async function () {
    if (!wish || (process.platform !== 'win32' && !process.env.DISPLAY)) {
      this.skip();
    }
    const w = workspace('package require Tk\n', []);
    await withSession(w, { wishPath: wish }, async (s) => {
      const tk = (await s.packages()).get('Tk')!;
      if (tk.status !== 'ok') {
        assert.fail(`Tk not introspected: ${tk.error}`);
      }
      const button = cmdOf(tk, 'button');
      assert.strictEqual(button.kind, 'widget');
      assert.ok(button.options.includes('-text'), 'options come from configure');
      assert.ok(button.subcommands.some((x) => x.name === 'invoke'));
    });
  });
});

suite('Tcl package analysis: static fallback', function () {
  this.timeout(60000);
  suiteSetup(function () {
    needTcl(this);
  });

  test('with tcl.packages.introspect=false: procs, ensembles and classes come from the sources', async () => {
    const libs = ['tpkg_procs', 'tpkg_ens', 'tpkg_oo', 'demo', 'tpkg_empty'];
    const w = workspace(libs.map((n) => `package require ${n}`).join('\n') + '\n', libs);
    await withSession(w, { packagesIntrospect: false }, async (s) => {
      const r = await s.packages();
      for (const n of ['tpkg_procs', 'tpkg_ens', 'tpkg_oo', 'demo']) {
        assert.strictEqual(r.get(n)!.status, 'ok', `${n}: ${r.get(n)!.error}`);
        assert.strictEqual(r.get(n)!.source, 'static', n);
      }
      assert.deepStrictEqual(cmdOf(r.get('tpkg_procs'), 'tpkg_procs::f').args, [{ name: 'x' }, { name: 'y', default: 'a b' }, { name: 'args' }]);
      assert.strictEqual(cmdOf(r.get('tpkg_procs'), 'tpkg_procs::f').kind, 'proc');
      const e = cmdOf(r.get('tpkg_ens'), 'tpkg_ens');
      assert.strictEqual(e.kind, 'ensemble');
      assert.deepStrictEqual(names(e.subcommands), ['alpha', 'beta']);
      assert.deepStrictEqual(names(cmdOf(r.get('tpkg_ens'), 'tpkg_ens2').subcommands), ['one', 'two']);
      assert.deepStrictEqual(names(cmdOf(r.get('tpkg_ens'), 'tpkg_ens3').subcommands), ['down', 'up']);
      assert.deepStrictEqual(names(cmdOf(r.get('demo'), 'demo').subcommands), ['add', 'sub']);
      const child = cmdOf(r.get('tpkg_oo'), 'tpkg_oo::Child');
      assert.strictEqual(child.kind, 'oo-class');
      assert.deepStrictEqual(child.methods!.find((m) => m.name === 'run')!.args, [{ name: 'x' }]);
      assert.strictEqual(r.get('tpkg_empty')!.status, 'failed', 'a package without sources gives a failure');
      assert.ok(r.get('tpkg_empty')!.error.length > 0);
      assert.deepStrictEqual((child as any).constructor, [{ name: 'a' }, { name: 'b', default: '2' }], 'static constructor args');
    });
  });

  test('with tcl.packages.introspect=installed: a package of the workspace is read, not run, unless autoPath names it', async () => {
    const libs = ['tpkg_procs', 'demo'];
    const w = workspace(['tpkg_procs', 'demo', 'msgcat'].map((n) => `package require ${n}`).join('\n') + '\n', libs);
    await withSession(w, { packagesIntrospect: 'installed' }, async (s) => {
      const r = await s.packages();
      assert.deepStrictEqual(['tpkg_procs', 'demo', 'msgcat'].map((n) => r.get(n)!.source), ['static', 'static', 'introspect']);
      assert.deepStrictEqual(names(cmdOf(r.get('demo'), 'demo').subcommands), ['add', 'sub']);
    });
    await withSession(w, { packagesIntrospect: 'installed', packagesAutoPath: ['lib'] }, async (s) => {
      assert.strictEqual((await s.packages()).get('demo')!.source, 'introspect');
    });
  });

  test('falls back to the sources after a failed introspection and keeps the introspection error', async () => {
    const w = workspace('package require tpkg_partial\n', ['tpkg_partial']);
    await withSession(w, {}, async (s) => {
      const p = (await s.packages()).get('tpkg_partial')!;
      assert.strictEqual(p.status, 'ok');
      assert.strictEqual(p.source, 'static');
      assert.match(p.error, /late_failure/);
      assert.deepStrictEqual(cmdOf(p, 'tpkg_partial::ok').args, [{ name: 'a' }, { name: 'b', default: '1' }]);
    });
  });
});

suite('Tcl package analysis: cache', function () {
  this.timeout(60000);
  suiteSetup(function () {
    needTcl(this);
  });

  const main = 'package require demo\n';

  test('a second server with the same cache directory reads the cache', async () => {
    const w = workspace(main, ['demo']);
    const cache = tmp('cache');
    await withSession(w, { packagesCacheDir: cache }, async (s) => {
      assert.strictEqual((await s.packages()).get('demo')!.source, 'introspect');
    });
    const file = path.join(cache, 'demo@1.2.json');
    assert.ok(fs.existsSync(file), 'cache file <name>@<version>.json');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).package, 'demo');
    await withSession(w, { packagesCacheDir: cache }, async (s) => {
      const d = (await s.packages()).get('demo')!;
      assert.strictEqual(d.status, 'ok');
      assert.strictEqual(d.source, 'cache');
      assert.strictEqual(d.signature!.version, '1.2');
      assert.strictEqual(cmdOf(d, 'demo::add').kind, 'proc');
    });
  });

  test('a new version of the package uses a new cache file', async () => {
    const w = workspace(main, ['demo']);
    const cache = tmp('cache');
    await withSession(w, { packagesCacheDir: cache }, async () => undefined);
    const dir = path.join(w, 'lib', 'demo');
    for (const f of ['demo.tcl', 'pkgIndex.tcl']) {
      fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(dir, f), 'utf8').replace('1.2', '1.3'));
    }
    await withSession(w, { packagesCacheDir: cache }, async (s) => {
      const d = (await s.packages()).get('demo')!;
      assert.strictEqual(d.source, 'introspect', 'the 1.2 cache must not be used for 1.3');
      assert.strictEqual(d.signature!.version, '1.3');
    });
    assert.deepStrictEqual(fs.readdirSync(cache).filter((f) => f.startsWith('demo@')).sort(), ['demo@1.2.json', 'demo@1.3.json']);
  });

  test('failures and static results are not cached', async () => {
    const w = workspace('package require tpkg_partial\npackage require tpkg_fail\n', ['tpkg_partial', 'tpkg_fail']);
    const cache = tmp('cache');
    await withSession(w, { packagesCacheDir: cache }, async () => undefined);
    assert.deepStrictEqual(fs.readdirSync(cache), []);
  });

  test('tcl/packages/refresh clears the cache of the required packages and rescans', async () => {
    const w = workspace(main, ['demo']);
    const cache = tmp('cache');
    await withSession(w, { packagesCacheDir: cache }, async () => undefined);
    await withSession(w, { packagesCacheDir: cache }, async (s) => {
      assert.strictEqual((await s.packages()).get('demo')!.source, 'cache');
      const res = await s.conn.request('tcl/packages/refresh', {});
      assert.strictEqual(res, null);
      await s.indexed(2);
      const d = (await s.packages()).get('demo')!;
      assert.strictEqual(d.status, 'ok');
      assert.strictEqual(d.source, 'introspect', 'cache was cleared, the package ran again');
    });
  });
});

suite('Tcl package analysis: API and settings', function () {
  this.timeout(60000);
  suiteSetup(function () {
    needTcl(this);
  });

  test('tcl/packages result shape and tcl/packagesIndexed notification', async () => {
    const w = workspace('package require demo 1.2\npackage require nonexistent_pkg\n', ['demo']);
    await withSession(w, {}, async (s) => {
      const res = await s.conn.request<PackagesResult>('tcl/packages', {});
      assert.strictEqual(res.scanning, false);
      assert.deepStrictEqual(res.packages.map((p) => p.name), ['demo', 'nonexistent_pkg']);
      const demo = res.packages[0];
      assert.deepStrictEqual(Object.keys(demo).sort(), ['error', 'locations', 'name', 'requested', 'signature', 'source', 'status']);
      assert.strictEqual(demo.requested, '1.2');
      assert.strictEqual(demo.status, 'ok');
      assert.strictEqual(demo.source, 'introspect');
      assert.strictEqual(demo.error, '');
      assert.strictEqual(demo.locations.length, 1);
      assert.ok(demo.locations[0].uri.startsWith('file://') && demo.locations[0].uri.endsWith('main.tcl'));
      assert.strictEqual(demo.locations[0].line, 0);
      assert.strictEqual(demo.locations[0].character, 'package require '.length);
      assert.strictEqual(demo.signature!.package, 'demo');
      assert.strictEqual(demo.signature!.version, '1.2');
      const missing = res.packages[1];
      assert.strictEqual(missing.status, 'failed');
      assert.ok(missing.error.length > 0);
      assert.strictEqual(missing.signature, null);
      const n = s.notifications.find((x) => x.method === 'tcl/packagesIndexed')!;
      assert.strictEqual(typeof n.params.count, 'number');
    });
  });

  test('packagesAutoPath: relative to the first workspace folder and ${workspaceFolder}', async () => {
    const w = workspace('package require tpkg_ext1\npackage require tpkg_ext2\n', []);
    const mkpkg = (rel: string, name: string) => {
      const d = path.join(w, rel, name);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'pkgIndex.tcl'), `package ifneeded ${name} 1.0 [list source [file join $dir ${name}.tcl]]\n`);
      fs.writeFileSync(path.join(d, `${name}.tcl`), `package provide ${name} 1.0\nproc ${name}_cmd {a} {}\n`);
    };
    mkpkg('a/b/c/extlib', 'tpkg_ext1');
    mkpkg('x/y/z/other', 'tpkg_ext2');
    await withSession(w, {}, async (s) => {
      const r = await s.packages();
      assert.strictEqual(r.get('tpkg_ext1')!.status, 'failed', 'not found without the setting');
      assert.strictEqual(r.get('tpkg_ext2')!.status, 'failed');
    });
    await withSession(w, { packagesAutoPath: ['a/b/c/extlib', '${workspaceFolder}/x/y/z/other'] }, async (s) => {
      const r = await s.packages();
      assert.strictEqual(r.get('tpkg_ext1')!.status, 'ok', r.get('tpkg_ext1')!.error);
      assert.strictEqual(r.get('tpkg_ext1')!.source, 'introspect');
      assert.strictEqual(r.get('tpkg_ext2')!.status, 'ok', r.get('tpkg_ext2')!.error);
      cmdOf(r.get('tpkg_ext2'), 'tpkg_ext2_cmd');
    });
  });
});

suite('Tcl package analysis: resources/introspect.tcl', function () {
  this.timeout(60000);
  suiteSetup(function () {
    needTcl(this);
  });

  const script = path.join(root, 'resources', 'introspect.tcl');
  const lib = path.join(fixture, 'lib').replace(/\\/g, '/');

  function run(args: string[]): { stdout: string; status: number } {
    try {
      const stdout = execFileSync(tclsh!, [script, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, cwd: root });
      return { stdout, status: 0 };
    } catch (e: any) {
      return { stdout: String(e.stdout ?? ''), status: e.status ?? -1 };
    }
  }
  function toFile(args: string[]): any {
    const out = path.join(tmp('out'), 'r.json');
    run([...args, out]);
    return fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : undefined;
  }

  test('writes the JSON to the output file: arguments name version exact autoPathList probe outFile', () => {
    const j = toFile(['demo', '1.2', '0', lib, '1']);
    assert.strictEqual(j.package, 'demo');
    assert.strictEqual(j.version, '1.2');
    assert.strictEqual(j.truncated, false);
    const ns = j.commands.map((c: Cmd) => c.name);
    assert.deepStrictEqual(ns, [...ns].sort());
    assert.ok(ns.includes('demo') && ns.includes('demo::add') && ns.includes('demo::Counter'));
    for (const c of j.commands as Cmd[]) {
      assert.ok(Array.isArray(c.args) && Array.isArray(c.subcommands) && Array.isArray(c.options), c.name);
      assert.strictEqual('methods' in c, c.kind === 'oo-class' || c.kind === 'itcl-class', c.name);
    }
    const add = j.commands.find((c: Cmd) => c.name === 'demo::add');
    assert.deepStrictEqual(add.args, [{ name: 'a' }, { name: 'b', default: '1' }]);
    const counter = j.commands.find((c: Cmd) => c.name === 'demo::Counter');
    assert.deepStrictEqual(counter.constructor, [{ name: 'start' }, { name: 'args' }]);
    assert.ok(counter.methods.some((m: any) => m.name === 'inc' && m.args[0].default === '1'));
  });

  test('without an output file the result is one @@TCLLS@@ line on stdout', () => {
    const r = run(['demo', '1.2', '0', lib, '1']);
    const l = r.stdout.split('\n').filter((x) => x.startsWith('@@TCLLS@@ '));
    assert.strictEqual(l.length, 1);
    assert.strictEqual(JSON.parse(l[0].slice('@@TCLLS@@ '.length)).package, 'demo');
  });

  test('exact requirement: ok for the existing version, error for another one', () => {
    assert.strictEqual(toFile(['demo', '1.2', '1', lib, '1']).package, 'demo');
    const bad = toFile(['demo', '9.9', '1', lib, '1']);
    assert.ok(typeof bad.error === 'string' && bad.error.length > 0);
  });

  test('a failing package gives {"error": ...}; a package without commands gives an empty list', () => {
    const f = toFile(['tpkg_fail', '', '0', lib, '1']);
    assert.match(f.error, /boom_load_failure/);
    assert.ok(!('commands' in f));
    const e = toFile(['tpkg_empty', '', '0', lib, '1']);
    assert.deepStrictEqual(e.commands, []);
  });

  test('a package calling exit only ends the child, without a result', () => {
    const out = path.join(tmp('out'), 'r.json');
    const r = run(['tpkg_exit', '', '0', lib, '1', out]);
    assert.ok(!r.stdout.includes('@@TCLLS@@'));
    assert.ok(!fs.existsSync(out) || fs.readFileSync(out, 'utf8').trim() === '', 'no result is written');
  });

  test('probing is done with probe=1 and skipped with probe=0', () => {
    const on = toFile(['tpkg_probe', '', '0', lib, '1']).commands.find((c: Cmd) => c.name === 'cmd_option');
    assert.deepStrictEqual(on.subcommands.map((x: Cmd) => x.name).sort(), ['alpha', 'beta', 'delta', 'get']);
    const j = toFile(['tpkg_probe', '', '0', lib, '0']);
    const off = j.commands.find((c: Cmd) => c.name === 'cmd_option');
    assert.strictEqual(off.kind, 'command');
    assert.deepStrictEqual(off.subcommands, []);
    assert.deepStrictEqual(off.options, []);
    const oo = toFile(['tpkg_oo', '', '0', lib, '0']).commands.find((c: Cmd) => c.name === 'tpkg_oo::Child');
    assert.strictEqual(oo.kind, 'oo-class', 'classes are still described without probing');
  });
});
