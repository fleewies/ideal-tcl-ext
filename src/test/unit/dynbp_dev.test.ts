import * as assert from 'assert';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { Client, fixture, resolveInterpreter } from './dapClient';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

suite('Dynamic breakpoints (dev)', function () {
  this.timeout(30000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let client: Client;
  setup(function () {
    if (!tclsh) {
      this.skip();
    }
    client = new Client();
  });
  teardown(async () => {
    await client.request('disconnect', {}).catch(() => undefined);
    client.session.dispose();
    client.terminal?.kill();
  });

  const bps = (file: string, lines: DebugProtocol.SourceBreakpoint[]) =>
    client.request('setBreakpoints', { source: { path: file }, breakpoints: lines });

  const cases: Array<[string, string, number, string, string, DebugProtocol.SourceBreakpoint[]?]> = [
    ['global loop', 'dyn_global.tcl', 5, '(global)', '$i'],
    ['proc loop', 'dyn_proc.tcl', 6, '::worker', '$i'],
    ['event callback', 'dyn_events.tcl', 6, '::tick', '$n'],
    ['proc called repeatedly', 'dyn_calls.tcl', 3, '::step1', '$i'],
    ['TclOO method', 'dyn_oo.tcl', 12, '::Worker tick', '$n'],
    ['namespace proc', 'dyn_ns.tcl', 4, '::app::work', '$i'],
    ['sourced file', 'dyn_src_lib.tcl', 7, '::runLoop', '$i'],
  ];
  for (const [name, fx, line, frame, expr] of cases) {
    test(`no breakpoint at launch, then added: ${name}`, async () => {
      const file = fixture(fx);
      const prog = fx === 'dyn_src_lib.tcl' ? fixture('dyn_src.tcl') : file;
      await client.start({ program: prog, interpreterPath: tclsh });
      await wait(400);
      const stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 5000);
      await bps(file, [{ line }]);
      assert.strictEqual((await stopped).body.reason, 'breakpoint');
      const top = (await client.top())[0];
      assert.deepStrictEqual([top.name, top.line], [frame, line]);
      assert.ok(Number(await client.eval(expr)) > 0);
    });
    test(`breakpoint elsewhere at launch, then added: ${name}`, async () => {
      // (After the end of the file: goes to its last command, and never stops there.)
      const elsewhere = { line: 2000, condition: '0' };
      const file = fixture(fx);
      const prog = fx === 'dyn_src_lib.tcl' ? fixture('dyn_src.tcl') : file;
      await client.start({ program: prog, interpreterPath: tclsh }, { [file]: [elsewhere] });
      await wait(400);
      const stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 5000);
      await bps(file, [elsewhere, { line }]);
      assert.strictEqual((await stopped).body.reason, 'breakpoint');
    });
    test(`conditional added while running: ${name}`, async () => {
      const file = fixture(fx);
      const prog = fx === 'dyn_src_lib.tcl' ? fixture('dyn_src.tcl') : file;
      await client.start({ program: prog, interpreterPath: tclsh });
      await wait(400);
      const stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 5000);
      await bps(file, [{ line, condition: `${expr} > 50` }]);
      await stopped;
      assert.ok(Number(await client.eval(expr)) > 50);
    });
    test(`logpoint added while running: ${name}`, async () => {
      const file = fixture(fx);
      const prog = fx === 'dyn_src_lib.tcl' ? fixture('dyn_src.tcl') : file;
      await client.start({ program: prog, interpreterPath: tclsh });
      await wait(400);
      await bps(file, [{ line, logMessage: `LOG ${expr}=${expr}` }]);
      await client.waitOutput(() => /LOG/.test(client.output()), 5000);
    });
    test(`breakpoint removed while running: ${name}`, async () => {
      const file = fixture(fx);
      const prog = fx === 'dyn_src_lib.tcl' ? fixture('dyn_src.tcl') : file;
      const stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 5000);
      await client.start({ program: prog, interpreterPath: tclsh }, { [file]: [{ line }] });
      await stopped;
      await bps(file, []);
      await client.request('continue', { threadId: 1 });
      const again = client.event('stopped', 1500).then(() => true, () => false);
      assert.strictEqual(await again, false, 'stopped again after removal');
    });
  }
});

suite('Dynamic breakpoints, wish (dev)', function () {
  this.timeout(30000);
  const wish = resolveInterpreter('wish', { configured: process.env.WISH });
  const noDisplay = process.platform === 'linux' && !process.env.DISPLAY;
  let client: Client;
  setup(function () {
    if (!wish || noDisplay) {
      this.skip();
    }
    client = new Client();
  });
  teardown(async () => {
    await client.request('disconnect', {}).catch(() => undefined);
    client.session.dispose();
    client.terminal?.kill();
  });
  test('Tk callback: breakpoint added while the app runs, no breakpoint at launch', async () => {
    const file = fixture('dyn_tk.tcl');
    await client.start({ program: file, interpreter: 'wish', interpreterPath: wish });
    await wait(700);
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 5000);
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 7 }] });
    assert.strictEqual((await stopped).body.reason, 'breakpoint');
    assert.deepStrictEqual([(await client.top())[0].name, (await client.top())[0].line], ['::onTick', 7]);
  });
});
