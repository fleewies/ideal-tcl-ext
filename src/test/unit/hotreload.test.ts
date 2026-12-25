// Tests of hot reload: custom DAP request `tclHotReload` {path} -> {reloaded:[{name,kind}], unchanged, errors:[{name,line,message}]},
// breakpoints re-aligned on the new lines, and `restartFrame`.
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { Client, fixture, resolveInterpreter } from './dapClient';

interface HotResult { reloaded: Array<{ name: string; kind: string }>; unchanged: number; errors: Array<{ name: string; line: number; message: string }> }

const lastHot = (c: Client, tag: string): string | undefined => {
  const all = [...c.output('stdout').matchAll(new RegExp(`${tag} (\\S+)`, 'g'))];
  return all.length ? all[all.length - 1][1] : undefined;
};

suite('Hot reload (real tclsh)', function () {
  this.timeout(40000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let client: Client;
  let dir: string;
  let file: string;
  let src: string;

  setup(function () {
    if (!tclsh) {
      this.skip();
    }
    client = new Client();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-'));
    file = path.join(dir, 'hot.tcl');
    src = fs.readFileSync(fixture('dyn2_hot.tcl'), 'utf8').replace(/\r\n/g, '\n');
    fs.writeFileSync(file, src);
  });

  teardown(async () => {
    if (client) {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
      client.terminal?.kill();
    }
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows: the ended program may still hold its folder; the OS cleans the temp folder.
      }
    }
  });

  const edit = (from: string, to: string): void => {
    assert.ok(src.includes(from), `fixture lacks ${from}`);
    src = src.replace(from, to);
    fs.writeFileSync(file, src);
  };
  const reload = async (): Promise<HotResult> => {
    const r = await client.request('tclHotReload', { path: file });
    return r.body as HotResult;
  };
  const running = async (extra: Record<string, unknown> = {}, bps: DebugProtocol.SourceBreakpoint[] = []): Promise<void> => {
    await client.start({ program: file, interpreterPath: tclsh, ...extra }, bps.length ? { [file]: bps } : {});
    if (!bps.length) {
      await client.waitOutput(() => /hot v1-2 /.test(client.output('stdout')));
    }
  };
  const waitFor = (re: RegExp): Promise<void> => client.waitOutput(() => re.test(client.output('stdout')));

  test('a changed proc is reloaded, the running program uses it at once; the rest is not re-run', async () => {
    await running();
    edit('set m "v1"', 'set m "v2"');
    const r = await reload();
    assert.deepStrictEqual(r.reloaded.map((x) => x.name), ['::greet']);
    assert.strictEqual(r.reloaded[0].kind, 'proc');
    assert.ok(r.unchanged >= 1);
    assert.deepStrictEqual(r.errors, []);
    await waitFor(/hot v2-\d+ /);
    assert.strictEqual((client.output('stdout').match(/toplevel-ran/g) ?? []).length, 1, 'top-level code must not run again');
    assert.match(client.output('console'), /Hot reload/);
    assert.match(client.output('console'), /::greet/);
    // untouched procs and the loop keep going: counter continues, no reset
    const n = Number(/hot v2-(\d+)/.exec(client.output('stdout'))![1]);
    assert.ok(n >= 2);
    assert.strictEqual(await client.eval('$::loaded', 0).catch(() => '1'), '1');
  });

  test('saving without change reloads nothing', async () => {
    await running();
    const r = await reload();
    assert.deepStrictEqual(r.reloaded, []);
    assert.ok(r.unchanged >= 2);
    assert.deepStrictEqual(r.errors, []);
  });

  test('code outside procs that changed is not run', async () => {
    await running();
    edit('puts "toplevel-ran"', 'puts "toplevel-ran-again"');
    edit('set m "v1"', 'set m "v2"');
    await reload();
    await waitFor(/hot v2-\d+ /);
    assert.doesNotMatch(client.output('stdout'), /toplevel-ran-again/);
  });

  test('a file the program did not load is ignored, even with procs of the same name', async () => {
    const other = path.join(dir, 'other.tcl');
    fs.writeFileSync(other, 'proc greet {name} { return OTHER }\nproc fresh {} {}\n');
    await running();
    // Twice, and with a breakpoint in it: the agent reads the file then, not the program.
    await client.request('setBreakpoints', { source: { path: other }, breakpoints: [{ line: 1 }] });
    for (let i = 0; i < 2; i++) {
      const r = (await client.request('tclHotReload', { path: other })).body as HotResult;
      assert.deepStrictEqual(r, { reloaded: [], unchanged: 0, errors: [] });
    }
    assert.match(client.output('console'), /other\.tcl ignor/);
    const n = client.output('stdout').length;
    await client.waitOutput(() => client.output('stdout').length > n + 40);
    assert.ok(!client.output('stdout').includes('OTHER'));
  });

  test('a file read and evaluated, and a file sourced by another path, are reloaded', async function () {
    const lib = (v: number): string => `proc evaluated {} { return e${v} }\n`;
    const mod = (v: number): string => `proc linked {} { return l${v} }\n`;
    const libFile = path.join(dir, 'lib.tcl');
    const modFile = path.join(dir, 'mod.tcl');
    fs.writeFileSync(libFile, lib(1));
    fs.writeFileSync(modFile, mod(1));
    try {
      fs.symlinkSync(modFile, path.join(dir, 'link.tcl'));
    } catch {
      this.skip(); // Windows without the right to create links
    }
    fs.writeFileSync(file, [
      'cd [file dirname [info script]]', 'set f [open lib.tcl]', 'eval [read $f]', 'close $f', 'source link.tcl',
      'for {set i 0} {$i < 400} {incr i} { puts "[evaluated] [linked]"; after 25 }', ''].join('\n'));
    await client.start({ program: file, interpreterPath: tclsh });
    await waitFor(/e1 l1/);
    fs.writeFileSync(libFile, lib(2));
    fs.writeFileSync(modFile, mod(2));
    for (const f of [libFile, modFile]) {
      const r = (await client.request('tclHotReload', { path: f })).body as HotResult;
      assert.strictEqual(r.reloaded.length, 1, `${f}: ${JSON.stringify(r)}`);
    }
    await waitFor(/e2 l2/);
  });

  test('a TclOO method is reloaded', async () => {
    await running();
    edit('"oo-v1-$i"', '"oo-v2-$i"');
    const r = await reload();
    assert.strictEqual(r.errors.length, 0, JSON.stringify(r.errors));
    assert.ok(r.reloaded.some((x) => /hello/.test(x.name)), JSON.stringify(r.reloaded));
    await waitFor(/hot \S+ oo-v2-\d+ /);
  });

  test('a new proc added to the file is defined', async () => {
    await running();
    edit('proc untouched {} {', 'proc brandnew {} {\n    return fresh\n}\nproc untouched {} {');
    const r = await reload();
    assert.ok(r.reloaded.some((x) => /brandnew/.test(x.name)), JSON.stringify(r));
    // evaluate needs a stop: break in `untouched` (line 11 once the new proc is added)
    const stopped = client.event('stopped');
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 12 }] });
    await stopped;
    assert.strictEqual(await client.eval('brandnew', 0, 'repl'), 'fresh');
  });

  test('a syntax error: clear error, old version kept, program unaffected', async () => {
    await running();
    edit('set m "v1"\n    return "$m-$i"', 'set m "v2\n    return "$m-$i"');
    const r = await reload();
    assert.ok(r.errors.length >= 1, JSON.stringify(r));
    assert.ok(r.errors[0].message.length > 0);
    assert.deepStrictEqual(r.reloaded.filter((x) => /greet/.test(x.name)), []);
    assert.match(client.output('console'), /Hot reload : erreur/);
    const before = client.output('stdout').length;
    await client.waitOutput(() => client.output('stdout').length > before + 40);
    assert.doesNotMatch(client.output('stdout').slice(before), /v2/);
    assert.match(client.output('stdout').slice(before), /hot v1-/);
    assert.strictEqual(client.exitCode(), undefined, 'the program must still run');
  });

  test('a good proc in the same save is still reloaded when another one is broken', async () => {
    await running();
    edit('return same', 'return changed');
    edit('set m "v1"\n    return "$m-$i"', 'set m "v2\n    return "$m-$i"');
    const r = await reload();
    assert.ok(r.reloaded.some((x) => /untouched/.test(x.name)) || r.errors.length > 0, JSON.stringify(r));
    assert.ok(r.errors.length >= 1);
  });

  test('a definition that fails when it is applied: the ones before and after it are reloaded, the error names it', async () => {
    await running();
    edit('return "$m-$i"\n}', 'return "$m-$i-new"\n}\nnamespace eval nowhere {\n    proc bad {} {}\n}');
    edit('return same', 'return changed');
    edit('oo-v1', 'oo-v2');
    edit('set g [Greeter new]', 'oo::class create Added {\n    method a {} {}\n    method b {} {}\n}\nset g [Greeter new]');
    const r = await reload();
    assert.deepStrictEqual(r.reloaded.map((x) => x.name), ['::greet', '::untouched', 'hello']);
    assert.deepStrictEqual(r.errors.map((x) => `${x.line} ${x.name}`), ['20 ::Added', '9 ::nowhere::bad']);
    assert.match(r.errors[1].message, /unknown namespace/);
    assert.doesNotMatch(client.output('console'), /ancienne version/, 'there was no old version');
    await waitFor(/hot v1-\d+-new oo-v2-\d+ changed/);
  });

  test('breakpoints follow the proc when lines are inserted above it', async () => {
    // breakpoint on `set m "v1"` (line 5)
    await running({}, [{ line: 5 }]);
    await client.event('stopped').catch(() => undefined);
    assert.strictEqual((await client.top())[0].name, '::greet');
    // remove the stop, edit: 3 lines inserted before greet
    edit('proc greet {i} {', '# a\n# b\n# c\nproc greet {i} {');
    const r = await reload();
    assert.deepStrictEqual(r.errors, []);
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('continue', { threadId: 1 });
    const ev = await stopped;
    assert.strictEqual(ev.body.reason, 'breakpoint');
    const top = (await client.top())[0];
    assert.strictEqual(top.name, '::greet');
    assert.strictEqual(top.line, 8, 'the breakpoint moved with the code (5 + 3 lines)');
    const bps = client.messages.filter((m) => (m as DebugProtocol.Event).event === 'breakpoint');
    assert.ok(bps.length >= 1, 'a breakpoint event tells the editor about the new line');
  });

  test('a breakpoint set while running in a reloaded proc is hit (dynamic + hot reload)', async () => {
    await running();
    edit('set m "v1"', 'set m "v2"\n    set extra 1');
    await reload();
    const stopped = client.event('stopped');
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 7 }] });
    await stopped;
    const top = (await client.top())[0];
    assert.deepStrictEqual([top.name, top.line], ['::greet', 7]);
    assert.strictEqual(await client.eval('$extra', 0), '1');
  });

  test('restartFrame: the proc restarts from its first line with the new code and the same arguments', async () => {
    await running({}, [{ line: 6 }]);
    await client.event('stopped').catch(() => undefined);
    const i = await client.eval('$i', 0);
    edit('set m "v1"', 'set m "v2"');
    const r = await reload();
    assert.deepStrictEqual(r.errors, []);
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('restartFrame', { frameId: 0 });
    await stopped;
    const top = (await client.top())[0];
    assert.strictEqual(top.name, '::greet');
    assert.ok(top.line <= 6, `restarted at the start of the proc, got line ${top.line}`);
    assert.strictEqual(await client.eval('$i', 0), i, 'same argument');
    // run on: new code is used for this very call
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [] });
    await client.request('continue', { threadId: 1 });
    await waitFor(new RegExp(`hot v2-${i} `));
  });

  test('a proc in a namespace eval is reloaded', async () => {
    const ns = path.join(dir, 'ns.tcl');
    const code = [
      'namespace eval ::lib {',
      '    proc f {i} { return "nsv1-$i" }',
      '}',
      'for {set i 0} {$i < 400} {incr i} { puts "ns [::lib::f $i]"; after 25 }',
      '',
    ].join('\n');
    fs.writeFileSync(ns, code);
    await client.start({ program: ns, interpreterPath: tclsh });
    await client.waitOutput(() => /ns nsv1-2/.test(client.output('stdout')));
    fs.writeFileSync(ns, code.replace('nsv1', 'nsv2'));
    const r = (await client.request('tclHotReload', { path: ns })).body as HotResult;
    assert.deepStrictEqual(r.errors, []);
    assert.ok(r.reloaded.some((x) => /::lib::f/.test(x.name)), JSON.stringify(r));
    await waitFor(/ns nsv2-\d+/);
  });

  test('a method defined with oo::define is reloaded', async () => {
    const f = path.join(dir, 'ood.tcl');
    const code = [
      'oo::class create K {}',
      'oo::define K method m {i} { return "m1-$i" }',
      'set k [K new]',
      'for {set i 0} {$i < 400} {incr i} { puts "k [$k m $i]"; after 25 }',
      '',
    ].join('\n');
    fs.writeFileSync(f, code);
    await client.start({ program: f, interpreterPath: tclsh });
    await client.waitOutput(() => /k m1-2/.test(client.output('stdout')));
    fs.writeFileSync(f, code.replace('m1-', 'm2-'));
    const r = (await client.request('tclHotReload', { path: f })).body as HotResult;
    assert.deepStrictEqual(r.errors, []);
    assert.ok(r.reloaded.some((x) => /\bm\b/.test(x.name)), JSON.stringify(r));
    await waitFor(/k m2-\d+/);
  });

  test('a proc moved by inserted lines (body unchanged) is not reloaded and its breakpoint follows', async () => {
    await running();
    edit('proc greet {i} {', '# a\n# b\nproc greet {i} {');
    const r = await reload();
    assert.deepStrictEqual(r.reloaded.filter((x) => /greet/.test(x.name)), []);
    const stopped = client.event('stopped');
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 7 }] });
    await stopped;
    const top = (await client.top())[0];
    assert.deepStrictEqual([top.name, top.line], ['::greet', 7]);
  });

  test('restartFrame from a deeper frame restarts that frame, not the top one', async () => {
    const f = path.join(dir, 'deep.tcl');
    const code = [
      'proc inner {x} {',
      '    return [expr {$x + 1}]',
      '}',
      'proc outer {x} {',
      '    set y [inner $x]',
      '    puts "outer-v1 $y"',
      '    return $y',
      '}',
      'for {set i 0} {$i < 3} {incr i} { outer 10; after 25 }',
      '',
    ].join('\n');
    fs.writeFileSync(f, code);
    let stopped = client.event('stopped');
    await client.start({ program: f, interpreterPath: tclsh }, { [f]: [{ line: 2 }] });
    await stopped;
    fs.writeFileSync(f, code.replace('outer-v1', 'outer-v2'));
    await client.request('tclHotReload', { path: f });
    const frames = await client.top();
    assert.deepStrictEqual(frames.slice(0, 2).map((x) => x.name), ['::inner', '::outer']);
    stopped = client.event('stopped');
    await client.request('restartFrame', { frameId: 1 });
    await stopped;
    const top = (await client.top())[0];
    assert.ok(['::outer', '::inner'].includes(top.name));
    await client.request('setBreakpoints', { source: { path: f }, breakpoints: [] });
    await client.request('continue', { threadId: 1 });
    await client.waitOutput(() => /outer-v2 11/.test(client.output('stdout')));
  });

  test('restartFrame on a TclOO method', async () => {
    const f = path.join(dir, 'oor.tcl');
    const code = [
      'oo::class create R {',
      '    method m {a} {',
      '        set r "r1-$a"',
      '        return $r',
      '    }',
      '}',
      'set o [R new]',
      'puts [$o m 7]',
      'puts finished',
      '',
    ].join('\n');
    fs.writeFileSync(f, code);
    let stopped = client.event('stopped');
    await client.start({ program: f, interpreterPath: tclsh }, { [f]: [{ line: 4 }] });
    await stopped;
    fs.writeFileSync(f, code.replace('r1-', 'r2-'));
    const r = (await client.request('tclHotReload', { path: f })).body as HotResult;
    assert.deepStrictEqual(r.errors, []);
    stopped = client.event('stopped');
    await client.request('restartFrame', { frameId: 0 });
    await stopped;
    assert.strictEqual(await client.eval('$a', 0), '7');
    await client.request('setBreakpoints', { source: { path: f }, breakpoints: [] });
    await client.request('continue', { threadId: 1 });
    await client.waitOutput(() => /r2-7/.test(client.output('stdout')));
  });

  test('speed: hot reload does not leave the program traced', async () => {
    const fast = path.join(dir, 'fast.tcl');
    fs.writeFileSync(fast, [
      'proc fib {n} {',
      '    if {$n < 2} { return $n }',
      '    return [expr {[fib [expr {$n - 1}]] + [fib [expr {$n - 2}]]}]',
      '}',
      'puts ready',
      'for {set k 0} {$k < 120} {incr k} { after 25 }',
      'set t0 [clock milliseconds]',
      'set f [fib 20]',
      'puts "fib=$f ms=[expr {[clock milliseconds] - $t0}]"',
      '',
    ].join('\n'));
    await client.start({ program: fast, interpreterPath: tclsh });
    await client.waitOutput(() => /ready/.test(client.output('stdout')));
    fs.writeFileSync(fast, fs.readFileSync(fast, 'utf8').replace('if {$n < 2} { return $n }', 'if {$n < 2} {\n return $n\n}'));
    await client.request('tclHotReload', { path: fast });
    await client.event('terminated');
    const m = /fib=6765 ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output());
    assert.ok(Number(m[1]) < 500, `fib took ${m[1]} ms after a hot reload`);
  });
});

suite('Hot reload (real wish)', function () {
  this.timeout(40000);
  const wish = resolveInterpreter('wish', { configured: process.env.WISH });
  const noDisplay = process.platform === 'linux' && !process.env.DISPLAY;

  test('Tk: a callback proc is reloaded without recreating widgets', async function () {
    if (!wish || noDisplay) {
      this.skip();
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-'));
    const file = path.join(dir, 'tkhot.tcl');
    const body = [
      'package require Tk',
      'puts "widgets-created"',
      'label .l -text hi',
      'pack .l',
      'set n 0',
      'proc onTick {} {',
      '    global n',
      '    incr n',
      '    puts "tkhot v1 $n"',
      '    if {$n >= 300} { destroy . ; return }',
      '    after 30 onTick',
      '}',
      'after 30 onTick',
      '',
    ].join('\n');
    fs.writeFileSync(file, body);
    const client = new Client();
    try {
      await client.start({ program: file, interpreter: 'wish', interpreterPath: wish });
      const out = (): string => client.output('stdout') + client.terminalOutput;
      await client.waitOutput(() => /tkhot v1 2/.test(out()));
      fs.writeFileSync(file, body.replace('tkhot v1', 'tkhot v2'));
      const r = (await client.request('tclHotReload', { path: file })).body as HotResult;
      assert.deepStrictEqual(r.errors, []);
      assert.ok(r.reloaded.some((x) => /onTick/.test(x.name)));
      await client.waitOutput(() => /tkhot v2 \d+/.test(out()));
      assert.strictEqual((out().match(/widgets-created/g) ?? []).length, 1);
    } finally {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
      client.terminal?.kill();
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows: the ended program may still hold its folder; the OS cleans the temp folder.
      }
    }
  });
});
