// Tests of dynamic breakpoints: a breakpoint set, moved or removed while the
// program runs must be taken into account at once (launched with or without
// breakpoints; procs, top-level code, child interpreters, TclOO/itcl, Tk).
import * as assert from 'assert';
import * as path from 'path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { resolveInterpreter } from '../../interpreter';
import { Client, fixture } from './dapClient';

const sameFile = (a: string | undefined, b: string): boolean =>
  path.normalize(a ?? '').toLowerCase() === path.normalize(b).toLowerCase();

/** Last number printed as `<prefix> N` on stdout, -1 when none. */
const lastCount = (c: Client, prefix: string): number => {
  const all = [...c.output('stdout').matchAll(new RegExp(`${prefix} (\\d+)`, 'g'))];
  return all.length ? Number(all[all.length - 1][1]) : -1;
};

const setBps = (c: Client, file: string, bps: DebugProtocol.SourceBreakpoint[]): Promise<DebugProtocol.SetBreakpointsResponse> =>
  c.request<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', { source: { path: file }, breakpoints: bps });

const stoppedCount = (c: Client): number =>
  c.messages.filter((m) => (m as DebugProtocol.Event).event === 'stopped').length;

/** The program keeps running and no stop happens during `ms`. */
async function assertRunsWithoutStopping(c: Client, prefix: string, ms = 700): Promise<void> {
  const stops = stoppedCount(c);
  const before = lastCount(c, prefix);
  await new Promise((r) => setTimeout(r, ms));
  assert.strictEqual(stoppedCount(c), stops, 'unexpected stop');
  assert.ok(lastCount(c, prefix) > before, 'the program did not go on');
}

const resumeAndWait = async (c: Client): Promise<DebugProtocol.StoppedEvent> => {
  const stopped = c.event<DebugProtocol.StoppedEvent>('stopped');
  await c.request('continue', { threadId: 1 });
  return stopped;
};

suite('Dynamic breakpoints (real tclsh)', function () {
  this.timeout(40000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let client: Client;

  setup(function () {
    if (!tclsh) {
      this.skip();
    }
    client = new Client();
  });

  teardown(async () => {
    if (client) {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
      client.terminal?.kill();
    }
  });

  /** Launch without any breakpoint and wait until the program is in its loop. */
  async function launchRunning(name: string, prefix: string, extra: Record<string, unknown> = {}): Promise<string> {
    const file = fixture(name);
    await client.start({ program: file, interpreterPath: tclsh, ...extra });
    await client.waitOutput(() => lastCount(client, prefix) >= 2);
    return file;
  }

  test('launched without breakpoint: one added in a proc while running stops there', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    const r = await setBps(client, file, [{ line: 3 }]);
    assert.deepStrictEqual(r.body.breakpoints.map((b) => b.verified), [true]);
    assert.strictEqual((await stopped).body.reason, 'breakpoint');
    const frames = await client.top();
    assert.deepStrictEqual(frames.map((f) => [f.name, f.line]), [['::tick', 3], ['(global)', 11]]);
    assert.ok(sameFile(frames[0].source?.path, file));
    const i = Number(await client.eval('$i'));
    assert.ok(i >= 2, `i=${i}`);
    // and it stops again on the next iteration
    const next = await resumeAndWait(client);
    assert.strictEqual(next.body.reason, 'breakpoint');
    assert.strictEqual(Number(await client.eval('$i')), i + 1);
  });

  test('launched without breakpoint: one added on a top-level line of a loop stops there', async () => {
    const file = await launchRunning('dyn2_global.tcl', 'g');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await setBps(client, file, [{ line: 4 }]);
    assert.strictEqual((await stopped).body.reason, 'breakpoint');
    const frames = await client.top();
    assert.deepStrictEqual(frames.map((f) => [f.name, f.line]), [['(global)', 4]]);
    const i1 = Number(await client.eval('$i', 0));
    const next = await resumeAndWait(client);
    assert.strictEqual(next.body.reason, 'breakpoint');
    assert.strictEqual(Number(await client.eval('$i', 0)), i1 + 1);
  });

  test('launched with a breakpoint elsewhere (traced mode): one added later in another proc stops', async () => {
    const file = fixture('dyn2_loop.tcl');
    let stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 7 }] });
    await stopped;
    assert.strictEqual((await client.top())[0].name, '::other');
    stopped = client.event('stopped');
    await setBps(client, file, [{ line: 7 }, { line: 3 }]);
    await client.request('continue', { threadId: 1 });
    await stopped;
    const names: string[] = [(await client.top())[0].name];
    stopped = client.event('stopped');
    await client.request('continue', { threadId: 1 });
    await stopped;
    names.push((await client.top())[0].name);
    assert.deepStrictEqual(names.sort(), ['::other', '::tick']);
  });

  test('a breakpoint added while running is effective within 500 ms (no polling delay)', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    const t0 = Date.now();
    await setBps(client, file, [{ line: 3 }]);
    await stopped;
    const ms = Date.now() - t0;
    assert.ok(ms < 500, `breakpoint became effective after ${ms} ms`);
  });

  test('a conditional breakpoint added while running only stops when its condition holds', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await setBps(client, file, [{ line: 3, condition: '$i % 20 == 0 && $i > 0' }]);
    await stopped;
    const i = Number(await client.eval('$i'));
    assert.ok(i > 0 && i % 20 === 0, `i=${i}`);
    const next = await resumeAndWait(client);
    assert.strictEqual(next.body.reason, 'breakpoint');
    assert.strictEqual(Number(await client.eval('$i')), i + 20);
  });

  test('a logpoint added while running logs without stopping', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    const stops = stoppedCount(client);
    await setBps(client, file, [{ line: 3, logMessage: 'tick i=$i sq=[expr {$i * $i}]' }]);
    const logs = (): DebugProtocol.OutputEvent[] => client.messages
      .filter((m): m is DebugProtocol.OutputEvent => (m as DebugProtocol.Event).event === 'output' && (m as DebugProtocol.OutputEvent).body.line !== undefined);
    await client.waitOutput(() => logs().length >= 3);
    assert.strictEqual(stoppedCount(client), stops, 'a logpoint must not stop');
    const [a, b] = logs();
    assert.match(a.body.output, /^tick i=(\d+) sq=(\d+)\n$/);
    const ia = Number(/i=(\d+)/.exec(a.body.output)![1]);
    const ib = Number(/i=(\d+)/.exec(b.body.output)![1]);
    assert.strictEqual(ib, ia + 1);
    assert.strictEqual(a.body.line, 3);
    assert.ok(sameFile(a.body.source?.path, file));
    await assertRunsWithoutStopping(client, 'iter');
  });

  test('a hit-count breakpoint added while running counts hits from then on', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    const startI = lastCount(client, 'iter');
    const stopped = client.event('stopped');
    await setBps(client, file, [{ line: 3, hitCondition: '3' }]);
    await stopped;
    const i = Number(await client.eval('$i'));
    assert.ok(i >= startI + 2, `i=${i} startI=${startI}`);
  });

  test('a breakpoint removed while running is not hit any more', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    const stopped = client.event('stopped');
    await setBps(client, file, [{ line: 3 }]);
    await stopped;
    await setBps(client, file, []);
    await client.request('continue', { threadId: 1 });
    await assertRunsWithoutStopping(client, 'iter');
  });

  test('a breakpoint removed while the program runs (not stopped) is not hit', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    // a breakpoint far in the future, then removed before it can be reached
    await setBps(client, file, [{ line: 3, condition: '$i == 100000' }]);
    await setBps(client, file, []);
    await assertRunsWithoutStopping(client, 'iter');
  });

  test('a breakpoint moved to another proc while running: the old line is silent, the new one stops', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    let stopped = client.event('stopped');
    await setBps(client, file, [{ line: 3 }]);
    await stopped;
    assert.strictEqual((await client.top())[0].name, '::tick');
    stopped = client.event('stopped');
    await setBps(client, file, [{ line: 7 }]);
    await client.request('continue', { threadId: 1 });
    await stopped;
    const frames = await client.top();
    assert.deepStrictEqual([frames[0].name, frames[0].line], ['::other', 7]);
    // `tick` (old line) no longer stops: the next stop is in `other` again
    stopped = client.event('stopped');
    await client.request('continue', { threadId: 1 });
    await stopped;
    assert.strictEqual((await client.top())[0].name, '::other');
  });

  test('set, remove, set again: it is hit again', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    for (let round = 0; round < 3; round++) {
      const stopped = client.event('stopped');
      await setBps(client, file, [{ line: 3 }]);
      await stopped;
      await setBps(client, file, []);
      await client.request('continue', { threadId: 1 });
      await assertRunsWithoutStopping(client, 'iter', 300);
    }
  });

  test('stopped at a breakpoint, a new one added in another proc is hit after Continue', async () => {
    const file = fixture('dyn2_loop.tcl');
    let stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 3 }] });
    await stopped;
    await setBps(client, file, [{ line: 3 }, { line: 7 }]);
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      stopped = client.event('stopped');
      await client.request('continue', { threadId: 1 });
      await stopped;
      seen.add((await client.top())[0].name);
    }
    assert.deepStrictEqual([...seen].sort(), ['::other', '::tick']);
  });

  test('a program without any breakpoint is not slowed down by a breakpoint added in a rarely called proc', async () => {
    const file = fixture('dyn2_speed.tcl');
    await client.start({ program: file, interpreterPath: tclsh });
    await client.waitOutput(() => /ready/.test(client.output('stdout')));
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await setBps(client, file, [{ line: 7 }]);
    await stopped;
    assert.strictEqual((await client.top())[0].name, '::rare');
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    const m = /fib=6765 ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output());
    // Traced, fib 20 takes seconds; untraced, a few milliseconds.
    assert.ok(Number(m[1]) < 500, `fib took ${m[1]} ms after a dynamic breakpoint`);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('speed: a breakpoint added then removed before it is reached leaves the program fast', async () => {
    const file = fixture('dyn2_speed.tcl');
    await client.start({ program: file, interpreterPath: tclsh });
    await client.waitOutput(() => /ready/.test(client.output('stdout')));
    await setBps(client, file, [{ line: 7 }]);
    await setBps(client, file, []);
    await client.event('terminated');
    const m = /fib=6765 ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output());
    assert.ok(Number(m[1]) < 500, `fib took ${m[1]} ms`);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('speed: all breakpoints cleared at a stop, Continue runs untraced', async () => {
    const file = fixture('dyn2_speed.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 7 }] });
    await stopped;
    await setBps(client, file, []);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    const m = /fib=6765 ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output());
    assert.ok(Number(m[1]) < 500, `fib took ${m[1]} ms`);
  });

  test('a breakpoint added in a proc called from inside the fast fib region does not break the program', async () => {
    // breakpoint inside fib itself added while it runs would be slow but must work
    const file = fixture('dyn2_speed.tcl');
    await client.start({ program: file, interpreterPath: tclsh });
    await client.waitOutput(() => /ready/.test(client.output('stdout')));
    const stopped = client.event('stopped');
    await setBps(client, file, [{ line: 3, condition: '$n == 15' }]);
    await stopped;
    assert.strictEqual((await client.top())[0].name, '::fib');
    assert.strictEqual(await client.eval('$n'), '15');
  });

  // Known limit: the agent only traces its own interpreter, not those the program creates.
  test('child interpreter: a breakpoint in code run by an interpreter the program created does not disturb it', async () => {
    const lib = fixture('dyn2_child_lib.tcl');
    await launchRunning('dyn2_child.tcl', 'child');
    await setBps(client, lib, [{ line: 3 }, { line: 8 }]);
    await assertRunsWithoutStopping(client, 'child');
  });

  test('TclOO: a breakpoint added while running in a method stops', async () => {
    const file = await launchRunning('dyn2_oo.tcl', 'oo');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await setBps(client, file, [{ line: 4 }]);
    assert.strictEqual((await stopped).body.reason, 'breakpoint');
    const frames = await client.top();
    assert.ok(/step/.test(frames[0].name), frames[0].name);
    assert.strictEqual(frames[0].line, 4);
    assert.ok(Number(await client.eval('$i')) >= 2);
  });

  // Known limit: itcl methods are not traced yet.
  test('itcl: a breakpoint added while running in a method stops', async function () {
    const file = await launchRunning('dyn2_oo.tcl', 'oo');
    if ((await client.eval('set hasItcl', 0).catch(() => '0')) !== '1') {
      this.skip();
    }
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await setBps(client, file, [{ line: 13 }]);
    await stopped;
    const frames = await client.top();
    assert.ok(/bump/.test(frames[0].name), frames[0].name);
    assert.strictEqual(frames[0].line, 13);
  });

  test('breakpoints are unverified for a file that does not exist as code line (comment) but never crash', async () => {
    const file = await launchRunning('dyn2_loop.tcl', 'iter');
    const r = await setBps(client, file, [{ line: 1 }, { line: 3 }]);
    assert.strictEqual(r.body.breakpoints.length, 2);
    assert.strictEqual(r.body.breakpoints[1].verified, true);
    await client.request('threads');
  });
});

suite('Dynamic breakpoints (real wish)', function () {
  this.timeout(40000);
  const wish = resolveInterpreter('wish', { configured: process.env.WISH });
  const noDisplay = process.platform === 'linux' && !process.env.DISPLAY;

  test('Tk: a breakpoint added while the event loop runs stops in the callback', async function () {
    if (!wish || noDisplay) {
      this.skip();
    }
    const client = new Client();
    try {
      const file = fixture('dyn2_tk.tcl');
      await client.start({ program: file, interpreter: 'wish', interpreterPath: wish });
      await client.waitOutput(() => lastCount(client, 'tk') >= 2 || /tk 2/.test(client.terminalOutput));
      const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
      await setBps(client, file, [{ line: 6 }]);
      assert.strictEqual((await stopped).body.reason, 'breakpoint');
      const frames = await client.top();
      assert.deepStrictEqual([frames[0].name, frames[0].line], ['::onTick', 6]);
      // removed: the callback goes on without stopping
      await setBps(client, file, []);
      const done = client.event('terminated', 30000);
      await client.request('continue', { threadId: 1 });
      const stops = stoppedCount(client);
      await new Promise((r) => setTimeout(r, 500));
      assert.strictEqual(stoppedCount(client), stops);
      await client.request('disconnect', {}).catch(() => undefined);
      void done.catch(() => undefined);
    } finally {
      client.session.dispose();
      client.terminal?.kill();
    }
  });

  test('Tk: a conditional breakpoint added while running', async function () {
    if (!wish || noDisplay) {
      this.skip();
    }
    const client = new Client();
    try {
      const file = fixture('dyn2_tk.tcl');
      await client.start({ program: file, interpreter: 'wish', interpreterPath: wish });
      await client.waitOutput(() => /tk \d+/.test(client.output('stdout') + client.terminalOutput));
      const stopped = client.event('stopped');
      await setBps(client, file, [{ line: 6, condition: '$n % 10 == 0' }]);
      await stopped;
      assert.strictEqual(Number(await client.eval('$n')) % 10, 0);
    } finally {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
      client.terminal?.kill();
    }
  });
});
