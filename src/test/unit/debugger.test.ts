import * as assert from 'assert';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { tclList, tclQuote } from '../../debugger/agent';
import { TclDebugSession } from '../../debugger/session';
import { evalTcl, resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const agentPath = path.join(root, 'debugger', 'agent.tcl');
const fixture = (name: string): string => path.join(root, 'test', 'fixtures', 'debug', name);

/** 1 when the sqlite3 package loads in this tclsh. */
const hasSqlite = async (tclsh: string): Promise<boolean> =>
  (await evalTcl(tclsh, 'puts -nonewline [expr {![catch {package require sqlite3}]}]').catch(() => '0')) === '1';

suite('Tcl list quoting', () => {
  test('plain words stay as is, specials are escaped', () => {
    assert.strictEqual(tclQuote('abc'), 'abc');
    assert.strictEqual(tclQuote(''), '{}');
    assert.strictEqual(tclQuote('a b'), 'a\\ b');
    assert.strictEqual(tclQuote('C:\\Tcl\\x.tcl'), 'C:\\\\Tcl\\\\x.tcl');
    assert.strictEqual(tclQuote('l1\nl2'), 'l1\\nl2');
    assert.strictEqual(tclQuote('$x [y] {z}'), '\\$x\\ \\[y\\]\\ \\{z\\}');
  });

  test('round-trips through a real tclsh', async function () {
    const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
    if (!tclsh) {
      this.skip();
    }
    const words = ['a b', 'C:\\x y\\z.tcl', 'l1\nl2', '$x [y] {z', '#c', '', '"q";'];
    const nested = [[3, ''], [5, '$x > 1']];
    const script = `set l [list ${tclList(words)}]\n` +
      `set n [list ${tclList(nested)}]\n` +
      'fconfigure stdout -encoding utf-8 -translation lf\n' +
      'puts -nonewline [join [concat $l [list [lindex $n 1 1] [llength [lindex $n 0]]]] \\x01]';
    const out = await evalTcl(tclsh!, script);
    assert.deepStrictEqual(out.split('\x01'), [...words.map((w) => w.trim()), '$x > 1', '2']);
  });
});

/** Minimal DAP client around the in-process session. */
class Client {
  private seq = 1;
  readonly messages: DebugProtocol.ProtocolMessage[] = [];
  private waiters: Array<(m: DebugProtocol.ProtocolMessage) => boolean> = [];
  readonly session = new TclDebugSession(agentPath);

  /** Process started for a runInTerminal request (stands for VS Code's terminal). */
  terminal?: ChildProcess;
  terminalOutput = '';

  constructor() {
    this.session.onDidSendMessage((m) => {
      this.messages.push(m);
      if (m.type === 'request' && (m as DebugProtocol.Request).command === 'runInTerminal') {
        this.runInTerminal(m as DebugProtocol.RunInTerminalRequest);
      }
      this.waiters = this.waiters.filter((w) => !w(m));
    });
  }

  private runInTerminal(req: DebugProtocol.RunInTerminalRequest): void {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(req.arguments.env ?? {})) {
      if (v === null) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
    const [cmd, ...args] = req.arguments.args;
    const child = spawn(cmd, args, { cwd: req.arguments.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s: string) => { this.terminalOutput += s; });
    this.terminal = child;
    this.session.handleMessage({
      type: 'response', seq: 0, request_seq: req.seq, success: true, command: 'runInTerminal', body: { processId: child.pid },
    } as DebugProtocol.Response);
  }

  /** Resolves once `predicate` holds for the output so far. */
  async waitOutput(predicate: () => boolean, timeoutMs = 15000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > end) {
        throw new Error(`timeout waiting for output; got: ${this.output()}${this.terminalOutput}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  request<T extends DebugProtocol.Response = DebugProtocol.Response>(command: string, args?: unknown): Promise<T> {
    const seq = this.seq++;
    const p = new Promise<T>((resolve, reject) => {
      this.waiters.push((m) => {
        const r = m as DebugProtocol.Response;
        if (r.type === 'response' && r.request_seq === seq) {
          if (r.success) {
            resolve(r as T);
          } else {
            reject(new Error(r.message));
          }
          return true;
        }
        return false;
      });
    });
    this.session.handleMessage({ type: 'request', seq, command, arguments: args } as DebugProtocol.Request);
    return p;
  }

  event<T extends DebugProtocol.Event = DebugProtocol.Event>(name: string, timeoutMs = 15000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${name}`)), timeoutMs);
      this.waiters.push((m) => {
        if (m.type === 'event' && (m as DebugProtocol.Event).event === name) {
          clearTimeout(timer);
          resolve(m as T);
          return true;
        }
        return false;
      });
    });
  }

  output(category?: string): string {
    return this.messages
      .filter((m): m is DebugProtocol.OutputEvent => m.type === 'event' && (m as DebugProtocol.Event).event === 'output')
      .filter((m) => !category || m.body.category === category)
      .map((m) => m.body.output)
      .join('');
  }

  /** initialize + launch + breakpoints + configurationDone; resolves on the first stop (if expected). */
  async start(
    args: Record<string, unknown>,
    breakpoints: Record<string, DebugProtocol.SourceBreakpoint[]> = {},
    exceptionFilters?: string[],
    initArgs: Record<string, unknown> = {},
  ): Promise<void> {
    await this.request('initialize', { adapterID: 'tcl', ...initArgs });
    await this.request('launch', args);
    for (const [file, bps] of Object.entries(breakpoints)) {
      await this.request('setBreakpoints', { source: { path: file }, breakpoints: bps });
    }
    if (exceptionFilters) {
      await this.request('setExceptionBreakpoints', { filters: exceptionFilters });
    }
    await this.request('configurationDone');
  }

  async eval(expression: string, frameId = 0, context = 'watch'): Promise<string> {
    const r = await this.request<DebugProtocol.EvaluateResponse>('evaluate', { expression, frameId, context });
    return r.body.result;
  }

  exitCode(): number | undefined {
    const exited = this.messages.find((m) => (m as DebugProtocol.Event).event === 'exited') as DebugProtocol.ExitedEvent | undefined;
    return exited?.body.exitCode;
  }

  async top(): Promise<DebugProtocol.StackFrame[]> {
    const r = await this.request<DebugProtocol.StackTraceResponse>('stackTrace', { threadId: 1, format: { parameters: false } });
    return r.body.stackFrames;
  }

  async vars(frameId: number, scopeName: string): Promise<Record<string, DebugProtocol.Variable>> {
    const s = await this.request<DebugProtocol.ScopesResponse>('scopes', { frameId });
    const scope = s.body.scopes.find((x) => x.name === scopeName);
    assert.ok(scope, `no scope ${scopeName}`);
    const v = await this.request<DebugProtocol.VariablesResponse>('variables', { variablesReference: scope.variablesReference });
    return Object.fromEntries(v.body.variables.map((x) => [x.name, x]));
  }

  async childVars(v: DebugProtocol.Variable): Promise<Record<string, DebugProtocol.Variable>> {
    assert.ok(v.variablesReference > 0, `${v.name} is not expandable`);
    const r = await this.request<DebugProtocol.VariablesResponse>('variables', { variablesReference: v.variablesReference });
    return Object.fromEntries(r.body.variables.map((x) => [x.name, x]));
  }

  async children(v: DebugProtocol.Variable): Promise<Record<string, string>> {
    const c = await this.childVars(v);
    return Object.fromEntries(Object.entries(c).map(([k, x]) => [k, x.value]));
  }

  async step(command: string): Promise<DebugProtocol.StackFrame[]> {
    const stopped = this.event('stopped');
    await this.request(command, { threadId: 1 });
    await stopped;
    return this.top();
  }
}

suite('Tcl debugger (real tclsh)', function () {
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
    if (client) {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
      client.terminal?.kill();
    }
  });

  test('breakpoint in a proc: stack, locals, globals, evaluate', async () => {
    const file = fixture('basic.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 5 }] });
    assert.strictEqual((await stopped).body.reason, 'breakpoint');

    const frames = await client.top();
    assert.deepStrictEqual(frames.map((f) => [f.name, f.line]), [['::double', 5], ['(global)', 10]]);
    assert.strictEqual(path.normalize(frames[0].source!.path!).toLowerCase(), path.normalize(file).toLowerCase());

    const locals = await client.vars(0, 'Locals');
    assert.deepStrictEqual(Object.keys(locals), ['x']);
    assert.strictEqual(locals.x.value, '1');

    const globals = await client.vars(1, 'Globals');
    assert.strictEqual(globals.greeting.value, 'hello');
    assert.strictEqual(globals.total.value, '0');
    assert.ok(globals.colors.variablesReference > 0, 'arrays are expandable');
    const colors = await client.request<DebugProtocol.VariablesResponse>('variables', { variablesReference: globals.colors.variablesReference });
    assert.deepStrictEqual(colors.body.variables.map((v) => [v.name, v.value]), [['green', '2'], ['red', '1']]);
    assert.ok(!('tcl_platform' in globals), 'Tcl internals are hidden');

    const hover = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$x', frameId: 0, context: 'hover' });
    assert.strictEqual(hover.body.result, '1');
    const repl = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: 'expr {$x + 41}', frameId: 0, context: 'repl' });
    assert.strictEqual(repl.body.result, '42');
    const caller = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: 'n', frameId: 1, context: 'watch' });
    assert.strictEqual(caller.body.result, '1');
    await assert.rejects(client.request('evaluate', { expression: 'set greeting', frameId: 0, context: 'hover' }), /not a variable/);
    await assert.rejects(client.request('evaluate', { expression: 'error oops', frameId: 0, context: 'repl' }), /oops/);
  });

  test('breakpoint in a loop body hits on every iteration; condition; continue to end', async () => {
    const file = fixture('basic.tcl');
    let stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 10 }] });
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      await stopped;
      const r = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$n', frameId: 0, context: 'watch' });
      seen.push(r.body.result);
      stopped = client.event('stopped');
      await client.request('continue', { threadId: 1 });
    }
    assert.deepStrictEqual(seen, ['1', '2', '3']);
    await client.event('terminated');
    assert.match(client.output('stdout'), /total=12/);
    assert.match(client.output('stderr'), /done/);
    const exited = client.messages.find((m) => (m as DebugProtocol.Event).event === 'exited') as DebugProtocol.ExitedEvent;
    assert.strictEqual(exited.body.exitCode, 0);
  });

  test('several breakpoints on one line: the one that always stops is used, later changes still work', async () => {
    const file = fixture('basic.tcl');
    const set = async (breakpoints: DebugProtocol.SourceBreakpoint[]): Promise<boolean[]> => {
      const r = await client.request<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', { source: { path: file }, breakpoints });
      return r.body.breakpoints.map((b) => b.verified);
    };
    await client.request('initialize', { adapterID: 'tcl' });
    await client.request('launch', { program: file, interpreterPath: tclsh });
    assert.deepStrictEqual(await set([{ line: 5, column: 5, condition: '$x == 3' }, { line: 5, column: 12 }]), [false, true]);
    assert.deepStrictEqual(await set([{ line: 5, condition: '$x == 2' }, { line: 5, column: 12, condition: '$x == 3' }]), [true, false]);
    let stopped = client.event('stopped');
    await client.request('configurationDone');
    await stopped;
    assert.strictEqual(await client.eval('x'), '2');
    assert.deepStrictEqual(await set([{ line: 12 }]), [true]);
    stopped = client.event('stopped');
    await client.request('continue', { threadId: 1 });
    await stopped;
    assert.strictEqual((await client.top())[0].line, 12);
  });

  test('conditional breakpoint', async () => {
    const file = fixture('basic.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 5, condition: '$x == 3' }] });
    await stopped;
    const r = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: 'x', frameId: 0, context: 'watch' });
    assert.strictEqual(r.body.result, '3');
  });

  test('logpoints write to the Debug Console without stopping; hit counts', async () => {
    const file = fixture('basic.tcl');
    let stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, {
      [file]: [
        { line: 5, logMessage: 'double x=$x twice=[expr {$x * 2}]' },
        { line: 10, hitCondition: '2' },
        { line: 17, logMessage: 'count=$count $nosuchvar' },
      ],
    });
    assert.strictEqual((await stopped).body.reason, 'breakpoint');
    assert.strictEqual(await client.eval('n'), '2', 'a plain number stops on that hit only');
    stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('continue', { threadId: 1 });
    await client.event('terminated');
    const logs = client.messages
      .filter((m): m is DebugProtocol.OutputEvent => (m as DebugProtocol.Event).event === 'output' && (m as DebugProtocol.OutputEvent).body.line !== undefined);
    assert.deepStrictEqual(logs.map((m) => [m.body.output, m.body.line]), [
      ['double x=1 twice=2\n', 5],
      ['double x=2 twice=4\n', 5],
      ['double x=3 twice=6\n', 5],
      ['count=$count $nosuchvar (error: can\'t read "nosuchvar": no such variable)\n', 17],
    ]);
    assert.strictEqual(logs[0].body.category, 'console');
    assert.strictEqual(path.normalize(logs[0].body.source!.path!).toLowerCase(), path.normalize(file).toLowerCase());
    assert.match(client.output('stdout'), /total=12/);
  });

  test('hit counts: >= N, % N, with a condition; invalid ones are not verified', async () => {
    const file = fixture('basic.tcl');
    const r = await (async () => {
      await client.request('initialize', { adapterID: 'tcl' });
      await client.request('launch', { program: file, interpreterPath: tclsh });
      return client.request<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', {
        source: { path: file },
        breakpoints: [{ line: 5, hitCondition: '>= 2' }, { line: 10, hitCondition: 'often' }, { line: 17, condition: '$count == 0', hitCondition: '%1' }],
      });
    })();
    assert.deepStrictEqual(r.body.breakpoints.map((b) => b.verified), [true, false, true]);
    let stopped = client.event('stopped');
    await client.request('configurationDone');
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      await stopped;
      const top = await client.top();
      seen.push(`${top[0].line}:${await client.eval(top[0].line === 5 ? 'x' : 'count')}`);
      stopped = client.event('stopped');
      await client.request('continue', { threadId: 1 });
    }
    assert.deepStrictEqual(seen, ['5:2', '5:3', '17:0']);
    await client.event('terminated');
  });

  test('data breakpoints: global, array element, namespace and local variables; condition, hit count, read', async () => {
    const file = fixture('watch.tcl');
    let stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 8, hitCondition: '1' }] });
    await stopped;

    // From the Variables view: a global linked with `global`, a local, an array element.
    const locals = await client.vars(0, 'Locals');
    const info = async (variablesReference: number, name: string): Promise<DebugProtocol.DataBreakpointInfoResponse['body']> =>
      (await client.request<DebugProtocol.DataBreakpointInfoResponse>('dataBreakpointInfo', { variablesReference, name })).body;
    const scopes = await client.request<DebugProtocol.ScopesResponse>('scopes', { frameId: 0 });
    const localRef = scopes.body.scopes.find((x) => x.name === 'Locals')!.variablesReference;
    const globalRef = scopes.body.scopes.find((x) => x.name === 'Globals')!.variablesReference;
    assert.ok('counter' in locals);
    const counter = await info(localRef, 'counter');
    assert.strictEqual(counter.dataId, '::counter');
    assert.strictEqual(counter.canPersist, true);
    const acc = await info(localRef, 'acc');
    assert.match(acc.dataId!, /^local \d+$/);
    assert.strictEqual(acc.description, 'acc (local of work)');
    const globals = await client.vars(0, 'Globals');
    const level = await info(globals.cfg.variablesReference, 'level');
    assert.strictEqual(level.dataId, '::cfg(level)');
    const state = (await client.request<DebugProtocol.DataBreakpointInfoResponse>('dataBreakpointInfo', { name: '$::app::state', frameId: 0 })).body;
    assert.strictEqual(state.dataId, '::app::state');
    assert.strictEqual((await info(globalRef, 'nosuch')).dataId, '::nosuch', 'a global that does not exist yet');

    const set = await client.request<DebugProtocol.SetDataBreakpointsResponse>('setDataBreakpoints', {
      breakpoints: [
        { dataId: acc.dataId, accessType: 'write', condition: '$acc >= 3' },
        { dataId: '::counter', accessType: 'write', hitCondition: '>= 4' },
        { dataId: '::cfg(level)' },
        { dataId: '::app::state', accessType: 'read' },
      ],
    });
    assert.deepStrictEqual(set.body.breakpoints.map((b) => b.verified), [true, true, true, true]);

    const go = async (): Promise<[string, number, string]> => {
      stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
      await client.request('continue', { threadId: 1 });
      const ev = await stopped;
      const top = await client.top();
      return [ev.body.reason, top[0].line, ev.body.text ?? ''];
    };
    // acc: 0 -> 1 -> 3 -> 6, the condition holds from 3.
    assert.deepStrictEqual(await go(), ['data breakpoint', 9, 'acc written: 3']);
    assert.strictEqual(await client.eval('i'), '2');
    assert.deepStrictEqual(await go(), ['data breakpoint', 9, 'acc written: 6']);
    assert.deepStrictEqual(await go(), ['data breakpoint', 12, '::cfg(level) written: 2']);
    // ::app::state is written, not read, in work; read by the last puts.
    // acc is gone with its proc; counter: unset, then written for the 4th time.
    assert.deepStrictEqual(await go(), ['data breakpoint', 19, '::counter written: 10']);
    assert.strictEqual((await client.top())[0].name, '(global)');
    assert.deepStrictEqual(await go(), ['data breakpoint', 20, '::app::state read: busy']);
    await client.request('continue', { threadId: 1 });
    await client.event('terminated');
    assert.match(client.output('stdout'), /acc=6/);
    assert.match(client.output('stdout'), /state=busy counter=10/);
  });

  test('data breakpoints set before the program starts (kept from an earlier session); Step Over after a stop', async () => {
    const file = fixture('watch.tcl');
    await client.request('initialize', { adapterID: 'tcl' });
    await client.request('launch', { program: file, interpreterPath: tclsh });
    const set = await client.request<DebugProtocol.SetDataBreakpointsResponse>('setDataBreakpoints', {
      breakpoints: [{ dataId: '::cfg(mode)', accessType: 'write' }, { dataId: 'local 99' }],
    });
    assert.deepStrictEqual(set.body.breakpoints.map((b) => b.verified), [true, false]);
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('configurationDone');
    const ev = await stopped;
    assert.strictEqual(ev.body.reason, 'data breakpoint');
    // Written first by `array set` (line 3), then on line 17.
    assert.strictEqual((await client.top())[0].line, 3);
    assert.strictEqual((await client.step('next'))[0].line, 4);
    await client.request('setDataBreakpoints', { breakpoints: [] });
    await client.request('continue', { threadId: 1 });
    await client.event('terminated');
  });

  test('stop on entry, step over, step in, step out, set variable', async () => {
    const file = fixture('basic.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh, stopOnEntry: true });
    assert.strictEqual((await stopped).body.reason, 'entry');
    assert.strictEqual((await client.top())[0].line, 2);

    assert.strictEqual((await client.step('next'))[0].line, 3);
    assert.strictEqual((await client.step('next'))[0].line, 4);
    assert.strictEqual((await client.step('next'))[0].line, 8);
    assert.strictEqual((await client.step('next'))[0].line, 9);
    assert.strictEqual((await client.step('next'))[0].line, 10);

    let frames = await client.step('stepIn');
    assert.deepStrictEqual(frames.map((f) => [f.name, f.line]), [['::double', 5], ['(global)', 10]]);

    const s = await client.request<DebugProtocol.ScopesResponse>('scopes', { frameId: 0 });
    const ref = s.body.scopes[0].variablesReference;
    const set = await client.request<DebugProtocol.SetVariableResponse>('setVariable', { variablesReference: ref, name: 'x', value: '10' });
    assert.strictEqual(set.body.value, '10');

    assert.strictEqual((await client.step('next'))[0].line, 6);
    frames = await client.step('stepOut');
    assert.deepStrictEqual(frames.map((f) => [f.name, f.line]), [['(global)', 10]]);
    const total = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$total', frameId: 0, context: 'watch' });
    assert.strictEqual(total.body.result, '20');

    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /total=30/);
  });

  test('Step Into to the end never stops in the agent\'s own files (agent.tcl and debugger/agent/)', async () => {
    const agentDir = path.join(root, 'debugger');
    const stopped = client.event('stopped');
    await client.start({ program: fixture('basic.tcl'), interpreterPath: tclsh, stopOnEntry: true });
    await stopped;
    const done = client.event('terminated');
    let ended = false;
    void done.then(() => { ended = true; });
    for (let i = 0; i < 100 && !ended; i++) {
      const frames = await client.top();
      for (const f of frames) {
        assert.ok(!(f.source?.path ?? '').startsWith(agentDir), `agent frame: ${f.name} ${f.source?.path}:${f.line}`);
      }
      const next = client.event('stopped');
      await client.request('stepIn', { threadId: 1 });
      await Promise.race([next, done]);
    }
    await done;
    assert.ok(ended, 'the program did not end within 100 steps');
    assert.match(client.output('stdout'), /total=12/);
  });

  test('namespace procs and set breakpoints while running', async () => {
    const file = fixture('basic.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 17 }] });
    await stopped;
    const frames = await client.top();
    assert.deepStrictEqual(frames.map((f) => [f.name, f.line]), [['::app::bump', 17], ['(global)', 21]]);
    const locals = await client.vars(0, 'Locals');
    assert.strictEqual(locals.count.value, '0');
  });

  test('pause a busy loop, then terminate', async () => {
    const file = fixture('busy.tcl');
    await client.start({ program: file, interpreterPath: tclsh });
    await new Promise((r) => setTimeout(r, 300));
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('pause', { threadId: 1 });
    assert.strictEqual((await stopped).body.reason, 'pause');
    const frames = await client.top();
    assert.ok([2, 3].includes(frames[0].line), `line ${frames[0].line}`);
    const terminated = client.event('terminated');
    await client.request('disconnect', {});
    await terminated;
  });

  // Stop / Restart with a transaction open (journal_mode MEMORY): the agent rolls
  // it back and closes the connections before the process ends. Killed instead,
  // the program would leave the database corrupt.
  // A program busy in an interpreter that it created (not the program's own) does
  // not read the request: it is killed, as before.
  for (const [where, how] of [['main', 'loop'], ['main', 'breakpoint'], ['main', 'wait'], ['interp', 'wait'], ['nested', 'wait']] as const) {
    test(`Stop rolls back and closes SQLite databases (${where} interpreter, program ${how})`, async function () {
      if (!(await hasSqlite(tclsh!))) {
        this.skip();
      }
      const file = fixture('sqlite_tx.tcl');
      const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tcldbg-')), 'tx.db');
      const bps = how === 'breakpoint' ? { [file]: [{ line: 27 }] } : {};
      const stopped = client.event('stopped');
      await client.start({ program: file, args: [db, where, how === 'wait' ? 'wait' : 'loop'], interpreterPath: tclsh }, bps);
      if (how === 'breakpoint') {
        await stopped;
      } else {
        await client.waitOutput(() => client.output('stdout').includes('ready'));
        await new Promise((r) => setTimeout(r, 200));
      }
      const terminated = client.event('terminated');
      const t0 = Date.now();
      await client.request('terminate', {});
      await terminated;
      assert.ok(Date.now() - t0 < 1500, `Stop took ${Date.now() - t0} ms`);
      assert.match(client.output('console'), /SQLite: 2 database\(s\) closed, 1 open transaction\(s\) rolled back\./);
      const check = await evalTcl(tclsh!, `package require sqlite3; sqlite3 db {${db}}; puts -nonewline "[db eval {PRAGMA integrity_check}] [db eval {SELECT DISTINCT x FROM t}]"`);
      assert.strictEqual(check, 'ok committed');
    });
  }

  test('uncaught error: error trace on stderr, exit code 1', async () => {
    await client.start({ program: fixture('failing.tcl'), interpreterPath: tclsh });
    await client.event('terminated');
    assert.match(client.output('stdout'), /before/);
    const err = client.output('stderr');
    assert.match(err, /boom/);
    assert.match(err, /procedure "broken"/);
    assert.doesNotMatch(err, /agent\.tcl|tcldbg/);
    const exited = client.messages.find((m) => (m as DebugProtocol.Event).event === 'exited') as DebugProtocol.ExitedEvent;
    assert.strictEqual(exited.body.exitCode, 1);
  });

  test('dicts, nested lists, arrays and namespace variables are expandable', async () => {
    const file = fixture('data.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 14 }] });
    await stopped;
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]), [['::inspect', 14], ['(global)', 16]]);

    const locals = await client.vars(0, 'Locals');
    assert.strictEqual(locals.local.type, 'dict');
    assert.deepStrictEqual(await client.children(locals.local), { k: 'v' });

    const g = await client.vars(1, 'Globals');
    assert.strictEqual(g.plain.value, 'hello world');
    assert.strictEqual(g.plain.variablesReference, 0, 'strings are not expandable');
    assert.strictEqual(g.emptyDict.variablesReference, 0, 'empty values are not expandable');

    assert.strictEqual(g.nums.type, 'list');
    assert.strictEqual(g.nums.value, 'list(3) 1 2 3');
    assert.strictEqual(g.nums.indexedVariables, 3);
    assert.deepStrictEqual(await client.children(g.nums), { '[0]': '1', '[1]': '2', '[2]': '3' });

    const matrix = await client.childVars(g.matrix);
    assert.strictEqual(matrix['[1]'].type, 'list');
    assert.deepStrictEqual(await client.children(matrix['[1]']), { '[0]': '3', '[1]': '4' });

    assert.strictEqual(g.person.type, 'dict');
    assert.strictEqual(g.person.namedVariables, 3);
    assert.match(g.person.value, /^dict\(3\) name Ada langs \{tcl c\} address/);
    const person = await client.childVars(g.person);
    assert.deepStrictEqual(Object.keys(person), ['name', 'langs', 'address'], 'dict keys keep their order');
    assert.strictEqual(person.name.value, 'Ada');
    assert.deepStrictEqual(await client.children(person.langs), { '[0]': 'tcl', '[1]': 'c' });
    assert.deepStrictEqual(await client.children(person.address), { city: 'Paris', zip: '75001' });

    assert.strictEqual(g.config.value, 'array(3)');
    const config = await client.childVars(g.config);
    assert.deepStrictEqual(Object.keys(config), ['host', 'port', 'tags']);
    assert.strictEqual(config.port.value, '8080');
    assert.deepStrictEqual(await client.children(config.tags), { '[0]': 'a', '[1]': 'b' });

    // Hover / watch on a dict gives an expandable result; namespace variables by qualified name.
    const hover = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$person', frameId: 1, context: 'hover' });
    assert.ok(hover.body.variablesReference > 0);
    const watch = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '::store::items', frameId: 0, context: 'watch' });
    assert.strictEqual(watch.body.result, 'dict(2) apple 3 pear 5');
    const items = await client.request<DebugProtocol.VariablesResponse>('variables', { variablesReference: watch.body.variablesReference });
    assert.deepStrictEqual(items.body.variables.map((v) => [v.name, v.value]), [['apple', '3'], ['pear', '5']]);

    // Inspecting must not change the program's values (no shimmering to strings).
    const rep = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: 'tcl::unsupported::representation $person', frameId: 1, context: 'repl' });
    assert.match(rep.body.result, /value is a dict/);

    // Add to Watch / Copy as Expression on a nested element: a Tcl command.
    const address = await client.childVars(person.address);
    assert.strictEqual(address.city.evaluateName, 'dict get [dict get $person address] city');
    assert.strictEqual(await client.eval(address.city.evaluateName!, 1), 'Paris');
    assert.strictEqual(config.port.evaluateName, '$config(port)');
    assert.strictEqual((await client.childVars(matrix['[1]']))['[0]'].evaluateName, 'lindex [lindex $matrix 1] 0');

    // Nested values can be changed in the Variables view; the dict stays a dict.
    const set = await client.request<DebugProtocol.SetVariableResponse>('setVariable', { variablesReference: person.address.variablesReference, name: 'city', value: 'Lyon' });
    assert.strictEqual(set.body.value, 'Lyon');
    assert.strictEqual(await client.eval('dict get $person address city', 1, 'repl'), 'Lyon');
    await client.request('setVariable', { variablesReference: matrix['[1]'].variablesReference, name: '[0]', value: '30' });
    assert.strictEqual(await client.eval('set matrix', 1, 'repl'), '{1 2} {30 4}');
    await client.request('setVariable', { variablesReference: config.tags.variablesReference, name: '[1]', value: 'z' });
    assert.strictEqual(await client.eval('set config(tags)', 1, 'repl'), 'a z');
    const rep2 = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: 'tcl::unsupported::representation $person', frameId: 1, context: 'repl' });
    assert.match(rep2.body.result, /value is a dict/);

    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /end/);
  });

  test('upvar, global and namespace variables: read and write through links', async () => {
    const file = fixture('upvar.tcl');
    let stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 6 }, { line: 18 }, { line: 25 }] });

    // upvar 1 into the caller's variable.
    await stopped;
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]), [['::bump', 6], ['(global)', 28]]);
    let locals = await client.vars(0, 'Locals');
    assert.strictEqual(locals.varName.value, 'counter');
    assert.strictEqual(locals.v.value, '10');
    const s0 = await client.request<DebugProtocol.ScopesResponse>('scopes', { frameId: 0 });
    await client.request('setVariable', { variablesReference: s0.body.scopes[0].variablesReference, name: 'v', value: '41' });
    let ev = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$counter', frameId: 1, context: 'watch' });
    assert.strictEqual(ev.body.result, '41', 'setting the linked variable changes the global');

    // Two levels deep: upvar 1, upvar #0, upvar to an array element, global.
    stopped = client.event('stopped');
    await client.request('continue', { threadId: 1 });
    await stopped;
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]), [['::inner', 18], ['::outer', 10], ['(global)', 29]]);
    locals = await client.vars(0, 'Locals');
    assert.deepStrictEqual(Object.keys(locals), ['c', 'h', 'stats', 't']);
    assert.strictEqual(locals.t.value, '1');
    assert.strictEqual(locals.c.value, '42');
    assert.strictEqual(locals.h.value, '0');
    assert.strictEqual(locals.stats.value, 'array(1)');
    const outerLocals = await client.vars(1, 'Locals');
    assert.strictEqual(outerLocals.total.value, '1');
    ev = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$t', frameId: 0, context: 'hover' });
    assert.strictEqual(ev.body.result, '1');
    ev = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: 'total', frameId: 1, context: 'watch' });
    assert.strictEqual(ev.body.result, '1');

    const s1 = await client.request<DebugProtocol.ScopesResponse>('scopes', { frameId: 0 });
    await client.request('setVariable', { variablesReference: s1.body.scopes[0].variablesReference, name: 'h', value: '5' });
    ev = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$stats(hits)', frameId: 2, context: 'watch' });
    assert.strictEqual(ev.body.result, '5', 'upvar to an array element writes the element');
    const statsLocal = (await client.vars(0, 'Locals')).stats;
    await client.request('setVariable', { variablesReference: statsLocal.variablesReference, name: 'hits', value: '6' });
    ev = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: 'h', frameId: 0, context: 'watch' });
    assert.strictEqual(ev.body.result, '6', 'array element set through the global link');
    const globals = await client.vars(0, 'Globals');
    assert.strictEqual(globals.counter.value, '42');
    assert.ok(!('t' in globals) && !('total' in globals));

    // Namespace variable linked with `variable`.
    stopped = client.event('stopped');
    await client.request('continue', { threadId: 1 });
    await stopped;
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]), [['::app::setLevel', 25], ['(global)', 30]]);
    locals = await client.vars(0, 'Locals');
    assert.strictEqual(locals.level.value, '0');
    assert.strictEqual(locals.n.value, '7');
    ev = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$::app::level', frameId: 1, context: 'watch' });
    assert.strictEqual(ev.body.result, '0');

    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /counter=42 result=2 level=7 hits=6/);
  });

  test('a breakpoint in a proc leaves the rest of the program untraced', async () => {
    const file = fixture('fast.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 7 }] });
    await stopped;
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]), [['::first', 7], ['(global)', 13]]);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    const m = /fib=6765 ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output());
    // Traced, fib 20 takes seconds; untraced, a few milliseconds.
    assert.ok(Number(m[1]) < 500, `fib took ${m[1]} ms`);
  });

  test('step out of a proc into untraced code, step over, then continue', async () => {
    const file = fixture('fast.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 7 }] });
    await stopped;
    assert.deepStrictEqual((await client.step('stepOut')).map((f) => [f.name, f.line]), [['(global)', 14]]);
    assert.deepStrictEqual((await client.step('next')).map((f) => [f.name, f.line]), [['(global)', 15]]);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /fib=6765/);
  });

  test('breakpoint set in a proc that is running, then removed', async () => {
    const file = fixture('events.tcl');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 3 }] });
    await new Promise((r) => setTimeout(r, 300));
    const stopped = client.event('stopped');
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 3 }, { line: 9 }] });
    await stopped;
    assert.deepStrictEqual((await client.top())[0].name, '::worker');
    assert.strictEqual((await client.top())[0].line, 9);
    const i = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$i', frameId: 0, context: 'watch' });
    assert.ok(Number(i.body.result) > 0, `i=${i.body.result}`);
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 3 }] });
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /marker=399/);
  });

  test('pause in the event loop with breakpoints elsewhere', async () => {
    const file = fixture('events.tcl');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 3 }] });
    await new Promise((r) => setTimeout(r, 300));
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('pause', { threadId: 1 });
    assert.strictEqual((await stopped).body.reason, 'pause');
    const top = (await client.top())[0];
    assert.strictEqual(top.name, '::worker');
    assert.ok(top.line >= 6 && top.line <= 9, `line ${top.line}`);
    const terminated = client.event('terminated');
    await client.request('disconnect', {});
    await terminated;
  });

  test('pause a pure loop while a breakpoint is set elsewhere; breakpoint added in the running loop', async () => {
    const file = fixture('spin.tcl');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 3 }] });
    await new Promise((r) => setTimeout(r, 300));
    let stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 5000);
    await client.request('pause', { threadId: 1 });
    assert.strictEqual((await stopped).body.reason, 'pause');
    let top = (await client.top())[0];
    assert.strictEqual(top.name, '::spin');
    assert.ok([7, 8].includes(top.line), `line ${top.line}`);
    const i1 = Number(await client.eval('$i'));
    assert.ok(i1 > 0, `i=${i1}`);

    await client.request('continue', { threadId: 1 });
    await new Promise((r) => setTimeout(r, 200));
    stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 5000);
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [{ line: 3 }, { line: 8 }] });
    assert.strictEqual((await stopped).body.reason, 'breakpoint');
    top = (await client.top())[0];
    assert.deepStrictEqual([top.name, top.line], ['::spin', 8]);
    assert.ok(Number(await client.eval('$i')) > i1, 'the loop went on between the stops');
  });

  test('without breakpoints the program runs untraced', async () => {
    const file = fixture('fast.tcl');
    await client.start({ program: file, interpreterPath: tclsh });
    await client.event('terminated');
    const m = /fib=6765 ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output());
    assert.ok(Number(m[1]) < 500, `fib took ${m[1]} ms`);
  });

  test('interpreters created by the program have no command limit (interp create / interp eval)', async () => {
    const file = fixture('interps.tcl');
    // Untraced run, then with a breakpoint in a TclOO method (traced code
    // that creates and runs interpreters).
    await client.start({ program: file, interpreterPath: tclsh });
    await client.event('terminated');
    assert.doesNotMatch(client.output('stderr'), /limit exceeded/);
    assert.match(client.output('stdout'), /config=40000 safe=199990000 nested=20000/);
    assert.strictEqual(client.exitCode(), 0);

    await client.request('disconnect', {}).catch(() => undefined);
    client.session.dispose();
    client = new Client();
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 11 }] });
    await stopped;
    const terminated = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await terminated;
    assert.doesNotMatch(client.output('stderr'), /limit exceeded/);
    assert.match(client.output('stdout'), /config=40000 safe=199990000 nested=20000/);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('Uncaught Errors: stops where the error is raised, not on caught errors', async () => {
    const file = fixture('errors.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, {}, ['uncaught']);
    const ev = await stopped;
    assert.strictEqual(ev.body.reason, 'exception');
    assert.match(ev.body.description ?? '', /divide by zero/);
    assert.match(client.output('stdout'), /caught: divide by zero[\s\S]*try caught/);
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]), [['::inner', 4], ['::outer', 13], ['(global)', 15]]);
    const locals = await client.vars(0, 'Locals');
    assert.strictEqual(locals.x.value, '3');
    assert.strictEqual(locals.y.value, '6');
    assert.strictEqual(await client.eval('$x + 1', 0, 'repl').catch((e: Error) => e.message), 'invalid command name "3"');
    assert.strictEqual(await client.eval('expr {$x + 1}', 0, 'repl'), '4');

    const info = await client.request<DebugProtocol.ExceptionInfoResponse>('exceptionInfo', { threadId: 1 });
    assert.strictEqual(info.body.breakMode, 'unhandled');
    assert.strictEqual(info.body.exceptionId, 'ARITH DIVZERO {divide by zero}');
    assert.strictEqual(info.body.description, 'divide by zero');
    assert.match(info.body.details?.stackTrace ?? '', /while executing\n"expr \{\$x \/ 0\}"/);

    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    // (Windows: stderr lines end with \r\n.)
    const err = client.output('stderr').replace(/\r\n/g, '\n');
    // The error is reported as without the debugger, line numbers included.
    assert.match(err, /divide by zero\n    while executing\n"expr \{\$x \/ 0\}"\n    \(procedure "inner" line 3\)\n    invoked from within\n"inner 3"\n    \(procedure "outer" line 8\)/);
    assert.strictEqual(client.exitCode(), 1);
  });

  test('All Errors: also stops on caught errors', async () => {
    const file = fixture('errors.tcl');
    let stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, {}, ['uncaught', 'raised']);
    const seen: Array<[string, number, string]> = [];
    for (;;) {
      const ev = await Promise.race([stopped, client.event('terminated').then(() => undefined)]);
      if (!ev) {
        break;
      }
      const frames = await client.top();
      const outer = frames.find((f) => f.name === '::outer');
      const info = await client.request<DebugProtocol.ExceptionInfoResponse>('exceptionInfo', { threadId: 1 });
      seen.push([frames[0].name, outer?.line ?? 0, info.body.breakMode]);
      stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
      await client.request('continue', { threadId: 1 });
    }
    assert.deepStrictEqual(seen, [
      ['::inner', 7, 'always'],
      ['::inner', 8, 'always'],
      ['::inner', 10, 'always'],
      ['::outer', 12, 'always'],
      ['::inner', 13, 'unhandled'],
    ]);
  });

  test('Uncaught Errors: top-level code and event handlers', async () => {
    const file = fixture('toplevel_error.tcl');
    let stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, {}, ['uncaught']);
    assert.strictEqual((await stopped).body.reason, 'exception');
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]), [['::handler', 6], ['(global)', 10]]);
    assert.strictEqual(await client.eval('$where'), 'handler');
    stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('continue', { threadId: 1 });
    assert.match((await stopped).body.description ?? '', /divide by zero/);
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]), [['(global)', 12]]);
    assert.strictEqual(await client.eval('$count'), '4');
    assert.match(client.output('stdout'), /after event/);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stderr').replace(/\r\n/g, '\n'), /"no_such_command \$where"\n    \(procedure "handler" line 3\)/);
    assert.match(client.output('stderr'), /toplevel_error\.tcl" line 12\)/);
    assert.strictEqual(client.exitCode(), 1);
  });

  // Runs a program written in a temporary folder and continues at each stop.
  // The stops: name:line of the frames.
  const runAll = async (files: Record<string, string>, breakpoints: Record<string, number[]>, filters: string[],
    next = 'continue'): Promise<string[]> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcldbg-'));
    try {
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
      }
      const bps: Record<string, Array<{ line: number }>> = {};
      for (const [name, lines] of Object.entries(breakpoints)) {
        bps[path.join(dir, name)] = lines.map((line) => ({ line }));
      }
      const stops: string[] = [];
      const done = client.event('terminated').then(() => undefined);
      let stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
      await client.start({ program: path.join(dir, 'main.tcl'), interpreterPath: tclsh }, bps, filters);
      while (await Promise.race([stopped, done])) {
        stops.push((await client.top()).slice(0, 2).map((f) => `${path.basename(f.source?.path ?? '')}:${f.line}`).join(' < '));
        stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
        await client.request(next, { threadId: 1 });
      }
      return stops;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test('Uncaught Errors: errors caught in the top-level code of a sourced file or a package do not stop', async () => {
    const source = 'source [file join [file dirname [info script]] inc.tcl]';
    const stops = await runAll({
      'main.tcl': `${source}\nproc load {} {\n    ${source}\n}\nload\n`
        + 'lappend auto_path [file join [file dirname [info script]] lib]\npackage require mypkg\n'
        + 'catch {source [file join [file dirname [info script]] bad.tcl]}\nputs "end $n"\n',
      'inc.tcl': 'set a 1\ncatch {nosuch1 $a}\nif {[catch {\n    nosuch2 $a\n} e]} {incr n}\n'
        + 'namespace eval q {\n    catch {nosuch3}\n}\nforeach i {1 2} {catch {nosuch4 $i}}\n'
        + 'proc go {} {\n    catch {nosuch5}\n}\ngo\ncatch {package require nosuchpackage}\n',
      'bad.tcl': 'set b 1\nnosuch6 $b\n',
      'lib/pkgIndex.tcl': 'package ifneeded mypkg 1.0 [list source [file join $dir mypkg.tcl]]\n',
      'lib/mypkg.tcl': 'package provide mypkg 1.0\ncatch {nosuch7}\nif {[catch {nosuch8}]} {incr n}\n',
    }, {}, ['uncaught']);
    assert.deepStrictEqual(stops, []);
    assert.match(client.output('stdout'), /end 2/);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('Uncaught Errors: an error in the top-level code of a sourced file stops at its line', async () => {
    const stops = await runAll({
      'main.tcl': 'proc load {f} {\n    source $f\n}\nload [file join [file dirname [info script]] inc.tcl]\n',
      'inc.tcl': 'set a 1\ncatch {other}\n\nnosuch $a\n',
    }, {}, ['uncaught']);
    assert.deepStrictEqual(stops, ['inc.tcl:4 < main.tcl:4']);
    assert.match(client.output('stderr'), /inc\.tcl" line 4\)/);
    assert.strictEqual(client.exitCode(), 1);
  });

  test('Uncaught Errors: a sourced file with the same command caught and not caught', async () => {
    const stops = await runAll({
      'main.tcl': 'source [file join [file dirname [info script]] inc.tcl]\n',
      'inc.tcl': 'catch {nosuch}\nset a 1\nnosuch\n',
    }, {}, ['uncaught']);
    assert.deepStrictEqual(stops, ['inc.tcl:3']);
  });

  test('a proc that deletes or defines itself again while it runs does not crash Tcl', async () => {
    // (As Itcl does when it loads. Without the agent's care, Tcl's
    // [info frame] reads the freed command.)
    const main = [
      'namespace eval ::lib {', '    proc init {} {', '        rename init {}', '        foreach i {1 2 3 4 5 6 7 8} {',
      '            if {![catch {uplevel #0 [list source nofile$i]}]} {return}', '        }', '    }', '}',
      'set def {proc again {} {return 3}}', 'proc again {} {', '    eval $::def', '    eval $::def',
      '    for {set i 0} {$i < 20} {incr i} {', '        catch {nosuch $i}', '    }', '    return [again]', '}',
      'trace add variable ::go write {::lib::init ;#}', 'set ::go 1',
      'trace add variable ::go2 write {again ;#}', 'set ::go2 1', 'puts "end [again]"', ''].join('\n');
    assert.deepStrictEqual(await runAll({ 'main.tcl': main }, {}, ['uncaught']), []);
    assert.match(client.output('stdout'), /end 3/);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('a breakpoint outside procs and one in a proc that loads a package do not crash Tcl', async () => {
    const stops = await runAll({
      'main.tcl': 'lappend auto_path [file join [file dirname [info script]] lib]\nproc p {} {\n    set x 1\n'
        + '    catch {package require nosuch}\n    return done\n}\nputs [p]\nputs end\n',
      'lib/pkgIndex.tcl': 'if {1} {\n    proc ::pkgidx {dir} {\n        set all [list]\n        return\n    }\n}\n::pkgidx $dir\n',
    }, { 'main.tcl': [3], 'lib/pkgIndex.tcl': [3] }, []);
    assert.deepStrictEqual(stops, ['main.tcl:3 < main.tcl:7', 'pkgIndex.tcl:3 < pkgIndex.tcl:7']);
    assert.match(client.output('stdout'), /done\s+end/);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('removing the breakpoint of a calling proc while stopped does not crash Tcl', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcldbg-'));
    try {
      const file = path.join(dir, 'main.tcl');
      fs.writeFileSync(file, 'proc p {} {\n    set a 1\n    q\n    set b 2\n}\nproc q {} {\n    set c 3\n    return\n}\np\np\nputs end\n');
      const set = (lines: number[]) => client.request('setBreakpoints', { source: { path: file }, breakpoints: lines.map((line) => ({ line })) });
      const done = client.event('terminated').then(() => undefined);
      let stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
      await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 2 }, { line: 7 }] });
      const stops: number[] = [];
      while (await Promise.race([stopped, done])) {
        stops.push((await client.top())[0].line);
        if (stops.length === 2) {
          await set([7]);
        } else if (stops.length === 3) {
          // Both removed, one put back before the program goes on.
          await set([]);
          await set([4]);
        }
        stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
        await client.request('continue', { threadId: 1 });
      }
      assert.deepStrictEqual(stops, [2, 7, 7, 4]);
      assert.match(client.output('stdout'), /end/);
      assert.strictEqual(client.exitCode(), 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Debug Console input goes to the program\'s stdin while it runs', async () => {
    const file = fixture('stdin.tcl');
    await client.start({ program: file, interpreterPath: tclsh });
    await client.waitOutput(() => client.output('stdout').includes('Name? '));
    const done = client.event('terminated');
    for (const line of ['Ada', 'one', 'two', 'end']) {
      await client.request('evaluate', { expression: line, context: 'repl' });
    }
    await done;
    assert.match(client.output('stdout'), /Hello Ada, 2 lines/);
  });

  test('console integratedTerminal: the program runs in a terminal (runInTerminal)', async () => {
    const file = fixture('stdin.tcl');
    await client.start({ program: file, interpreterPath: tclsh, console: 'integratedTerminal' }, {}, undefined, { supportsRunInTerminalRequest: true });
    assert.ok(client.terminal, 'runInTerminal was requested');
    await client.waitOutput(() => client.terminalOutput.includes('Name? '));
    const done = client.event('terminated');
    client.terminal!.stdin!.write('Bob\nx\n');
    client.terminal!.stdin!.end();
    await done;
    assert.match(client.terminalOutput, /Hello Bob, 1 lines/);
    assert.doesNotMatch(client.output('stdout'), /Hello/, 'output goes to the terminal, not the Debug Console');
  });

  test('just my code: breakpoint in a TclOO method, library calls are not traced', async () => {
    const file = fixture('oo_lib.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 12 }] }, ['uncaught']);
    await stopped;
    const frames = await client.top();
    assert.strictEqual(frames[0].line, 12);
    assert.match(frames[0].name, /report/);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    const m = /n=13368870180 ms=(\d+) c=8095656 small=3105/.exec(client.output('stdout'));
    assert.ok(m, client.output('stdout'));
    // 2000 calls into a package outside the workspace: ~25 ms natively,
    // ~23 s when the package code was traced.
    assert.ok(Number(m[1]) < 2000, `loop took ${m[1]} ms`);
  });

  test('just my code: Step Over a library call runs it untraced, Step Into does not enter it', async function () {
    // The breakpoint is in top-level code, so the 2000 method calls before it run
    // traced: 11 to 14 s on Linux, more on Windows (what is measured is the Step Over).
    this.timeout(90000);
    const file = fixture('oo_lib.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 75000);
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 22 }] });
    await stopped;
    assert.strictEqual((await client.step('next'))[0].line, 23);
    const t0 = Date.now();
    assert.strictEqual((await client.step('next'))[0].line, 24);
    assert.ok(Date.now() - t0 < 5000, `step over took ${Date.now() - t0} ms`);
    const frames = await client.step('stepIn');
    assert.deepStrictEqual([frames[0].line, frames[0].source?.path], [25, file]);
  });

  test('justMyCode false: Step Into enters library code', async () => {
    const file = fixture('lib_error.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh, justMyCode: false }, { [file]: [{ line: 5 }] });
    await stopped;
    const frames = await client.step('stepIn');
    assert.match(frames[0].source?.path ?? '', /vendorlib\.tcl$/);
  });

  test('just my code: an error raised in a library stops in the program\'s code', async () => {
    const file = fixture('lib_error.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, {}, ['uncaught']);
    const ev = await stopped;
    assert.strictEqual(ev.body.reason, 'exception');
    assert.match(ev.body.description ?? '', /vendor: oops/);
    assert.deepStrictEqual((await client.top()).map((f) => [f.name, f.line]).slice(0, 2), [['::run', 5], ['(global)', 8]]);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.strictEqual(client.exitCode(), 1);
  });

  test('just my code: breakpoint in a mixin method after a library call (library code is not traced)', async () => {
    const file = fixture('oo_mixin.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    const t0 = Date.now();
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 8 }] });
    await stopped;
    const ms = Date.now() - t0;
    const frames = await client.top();
    assert.strictEqual(frames[0].line, 8);
    assert.match(frames[0].name, /log/);
    // checksum of 30000 characters: ~25 ms natively, ~20 s when traced.
    assert.ok(ms < 5000, `first stop after ${ms} ms`);
    const locals = await client.vars(0, 'Locals');
    assert.strictEqual(locals.c.value, '6966936');
    // Big values are cut in the Variables view, control characters escaped.
    assert.match(locals.big.value, /^\x1b\[31mred\x1b\[0m /);
    assert.match(locals.big.value, /… \(65000 characters\)$/);
    assert.ok(locals.big.value.length < 2100);
    assert.strictEqual((await client.eval('string length $big', 0, 'repl')), '65000');
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /done 6966936/);
  });

  const frames = (f: DebugProtocol.StackFrame[]) => f.map((x) => `${x.name}:${x.line}`).join(' < ');

  test('stepping: Step Into procs, TclOO methods and mixins, uplevel', async () => {
    const file = fixture('stepping.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 27 }] });
    await stopped;
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      seen.push(frames(await client.step('stepIn')));
    }
    assert.deepStrictEqual(seen, [
      '::Obj calc:16 < (global):27',
      '::add:5 < ::Obj calc:16 < (global):27',
      '::add:6 < ::Obj calc:16 < (global):27',
      '::Obj calc:17 < (global):27',
      '::Mix greet:10 < ::Obj calc:17 < (global):27',
      '::Mix greet:11 < ::Obj calc:17 < (global):27',
      '::Obj calc:18 < (global):27',
      '(global):28',
      '(global):29',
      '::viaUplevel:22 < (global):29',
      '(global):22',
      '::viaUplevel:23 < (global):29',
    ]);
  });

  test('script arguments: Step Into enters the body of db eval, db transaction and procs / methods that run a script', async function () {
    if (!(await hasSqlite(tclsh!))) {
      this.skip();
    }
    const file = fixture('scriptargs.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 15 }] });
    await stopped;
    assert.strictEqual(frames(await client.top()), '::work:15 < (global):36');
    const seen: string[] = [];
    for (let i = 0; i < 17; i++) {
      seen.push(frames(await client.step('stepIn')));
      if (i === 0) {
        // The row's columns are variables of the proc.
        assert.strictEqual(await client.eval('$a'), '1');
      }
    }
    assert.deepStrictEqual(seen, [
      '::work:16 < (global):36',
      '::work:17 < (global):36',
      '::work:16 < (global):36',
      '::work:17 < (global):36',
      '::work:19 < (global):36',
      '::work:20 < (global):36',
      '::work:22 < (global):36',
      '::withTx:6 < ::work:22 < (global):36',
      '::work:23 < (global):36',
      '::work:25 < (global):36',
      '::work:26 < (global):36',
      '::Runner run:10 < ::work:26 < (global):36',
      '::work:27 < (global):36',
      '::work:29 < (global):36',
      '::work:30 < (global):36',
      '::work:31 < (global):36',
      '::work:30 < (global):36',
    ]);
  });

  test('script arguments: Step Over walks the body of db eval line by line, runs procs that run a script; Step Out leaves it; breakpoints in it', async function () {
    if (!(await hasSqlite(tclsh!))) {
      this.skip();
    }
    const file = fixture('scriptargs.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 15 }, { line: 31 }] });
    await stopped;
    const seen: string[] = [];
    for (const cmd of ['next', 'next', 'next', 'next', 'next', 'next', 'next', 'next', 'next', 'next', 'next',
      'stepOut', 'next', 'stepOut', 'stepOut']) {
      seen.push(`${cmd} ${frames(await client.step(cmd))}`);
    }
    assert.deepStrictEqual(seen, [
      // db eval: each line of the body, on every row.
      'next ::work:16 < (global):36',
      'next ::work:17 < (global):36',
      'next ::work:16 < (global):36',
      'next ::work:17 < (global):36',
      // db transaction.
      'next ::work:19 < (global):36',
      'next ::work:20 < (global):36',
      // A proc or a method that runs its script argument with `uplevel` runs
      // all of it at full speed, as any call stepped over.
      'next ::work:22 < (global):36',
      'next ::work:25 < (global):36',
      'next ::work:26 < (global):36',
      'next ::work:29 < (global):36',
      'next ::work:30 < (global):36',
      // The breakpoint in the nested script is hit (each row).
      'stepOut ::work:31 < (global):36',
      'next ::work:30 < (global):36',
      'stepOut ::work:31 < (global):36',
      // Step Out of both scripts: the line after `db eval`.
      'stepOut ::work:34 < (global):36',
    ]);
    assert.strictEqual(await client.eval('$sum'), '3');
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /sum=3/);
  });

  test('script arguments in a TclOO method and in top-level code: Step Over, Step Into and Step Out as in a proc body', async function () {
    if (!(await hasSqlite(tclsh!))) {
      this.skip();
    }
    const file = fixture('scriptargs_oo.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 14 }] });
    await stopped;
    assert.strictEqual(frames(await client.top()), '::Repo sum:14 < (global):24');
    const seen: string[] = [];
    for (const cmd of ['next', 'next', 'next', 'next', 'next', 'stepIn', 'stepIn', 'stepIn', 'stepOut', 'stepOut',
      'stepIn', 'stepIn', 'stepIn', 'stepIn', 'stepIn', 'next', 'next']) {
      seen.push(`${cmd} ${frames(await client.step(cmd))}`);
    }
    assert.deepStrictEqual(seen, [
      // `$db eval` in a method: Step Over walks the body, row after row.
      'next ::Repo sum:15 < (global):24',
      'next ::Repo sum:16 < (global):24',
      'next ::Repo sum:17 < (global):24',
      'next ::Repo sum:15 < (global):24',
      'next ::Repo sum:16 < (global):24',
      // Step Into enters a method that the body calls, then comes back to the body.
      'stepIn ::Repo add:9 < ::Repo sum:16 < (global):24',
      'stepIn ::Repo add:10 < ::Repo sum:16 < (global):24',
      'stepIn ::Repo sum:17 < (global):24',
      // Step Out of the body: the line after `db eval`.
      'stepOut ::Repo sum:19 < (global):24',
      'stepOut (global):25',
      // db eval in top-level code: Step Into stops on each line of the body
      // (it went to the first method called), the caller's line is that of the body.
      'stepIn (global):26',
      'stepIn (global):27',
      'stepIn ::Repo add:9 < (global):27',
      'stepIn ::Repo add:10 < (global):27',
      'stepIn (global):26',
      'next (global):27',
      'next (global):29',
    ]);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /s=3/);
  });

  test('script arguments with comments, if blocks and continued lines, in a method of another file and in top-level code (Uncaught Errors on)', async function () {
    if (!(await hasSqlite(tclsh!))) {
      this.skip();
    }
    const main = fixture('sa_main.tcl');
    const lib = fixture(path.join('sa', 'repo.tcl'));
    const m = (l: number) => `::Repo load:${l} < (global):7`;
    const note = (l: number, from: string) => `::Repo note:${l} < ${from}`;
    const runs: Array<[Record<string, Array<{ line: number }>>, string, string[]]> = [
      // Step Over in the body of `$db eval ... row {...}` in a method: every line, the
      // line inside the `if` (2nd row), the line after a continued line.
      [{ [lib]: [{ line: 14 }] }, 'next', [m(16), m(18), m(21), m(23), m(16), m(18), m(19), m(21), m(23), m(25), m(26), '(global):8']],
      // Step Into: the same lines, and the method that a line calls.
      [{ [lib]: [{ line: 14 }] }, 'stepIn', [m(16), m(18), m(21), note(9, m(21)), note(10, m(21)), m(23),
        m(16), m(18), m(19), m(21), note(9, m(21)), note(10, m(21)), m(23), m(25), m(26), '(global):8']],
      // db eval in top-level code.
      [{ [main]: [{ line: 9 }] }, 'next', ['(global):11', '(global):13', '(global):16', '(global):18',
        '(global):11', '(global):13', '(global):14', '(global):16', '(global):18', '(global):20']],
      [{ [main]: [{ line: 9 }] }, 'stepIn', ['(global):11', '(global):13', '(global):16', '(global):18',
        note(9, '(global):18'), note(10, '(global):18'), '(global):11', '(global):13', '(global):14', '(global):16',
        '(global):18', note(9, '(global):18'), note(10, '(global):18'), '(global):20']],
    ];
    for (const [bps, cmd, expected] of runs) {
      const c = new Client();
      try {
        const stopped = c.event('stopped');
        await c.start({ program: main, interpreterPath: tclsh }, bps, ['uncaught']);
        await stopped;
        const seen: string[] = [];
        for (let i = 0; i < expected.length; i++) {
          seen.push(frames(await c.step(cmd)));
        }
        assert.deepStrictEqual(seen, expected, cmd);
        const done = c.event('terminated');
        await c.request('continue', { threadId: 1 });
        await done;
        assert.match(c.output('stdout'), /s=1 2 total=3/);
      } finally {
        await c.request('disconnect', {}).catch(() => undefined);
        c.session.dispose();
        c.terminal?.kill();
      }
    }
  });

  test('Step Over a method call that runs a deep recursive walk (methods with breakpoints in the classes): full speed, no command limit error', async () => {
    const file = fixture('walk.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    // A breakpoint in a method of the walked class (never hit), so that its methods go through the debugger's filter.
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 40 }, { line: 26 }] }, ['uncaught']);
    const reason = (await stopped).body;
    assert.strictEqual(frames(await client.top()), '::Store fillStoreArea:40 < (global):46', JSON.stringify(reason) + client.output());
    const t0 = Date.now();
    assert.strictEqual(frames(await client.step('next')), '::Store fillStoreArea:41 < (global):46');
    const took = Date.now() - t0;
    assert.strictEqual(await client.eval('join $r ,'), '16383,16383');
    assert.ok(took < 5000, `Step Over took ${took} ms`);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /areas=16383 16383/);
    assert.doesNotMatch(client.output('stderr'), /limit/);
  });

  test('Continue and Step Over reach a method with a breakpoint after the recursive walk it runs: full speed', async () => {
    const file = fixture('walk_bp.tcl');
    const where = (line: number) => `::Topology walk:${line} < ::Area createAreas:37 < ::Store fillStoreArea:43 < (global):49`;
    // Continue to a breakpoint after the walk, in the method that runs it.
    let stopped = client.event('stopped');
    const t0 = Date.now();
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 26 }] }, ['uncaught']);
    await stopped;
    const took = Date.now() - t0;
    assert.strictEqual(frames(await client.top()), where(26));
    assert.ok(took < 5000, `Continue took ${took} ms`);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /areas=16383 16383/);
  });

  test('Step Over the recursive walk in a method with a breakpoint: full speed', async () => {
    const file = fixture('walk_bp.tcl');
    const where = (line: number) => `::Topology walk:${line} < ::Area createAreas:37 < ::Store fillStoreArea:43 < (global):49`;
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 25 }] }, ['uncaught']);
    await stopped;
    assert.strictEqual(frames(await client.top()), where(25));
    const t0 = Date.now();
    assert.strictEqual(frames(await client.step('next')), where(26));
    const took = Date.now() - t0;
    assert.ok(took < 5000, `Step Over took ${took} ms`);
  });

  test('Step Over stops on a breakpoint in a method that the call reaches, as Continue does', async () => {
    const file = fixture('walk_bp.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 43 }, { line: 7 }] }, ['uncaught']);
    await stopped;
    assert.strictEqual(frames(await client.top()), '::Store fillStoreArea:43 < (global):49');
    assert.strictEqual(frames(await client.step('next')), '::Topology WalkRec:7 < ::Topology walk:25 < ::Area createAreas:37 < ::Store fillStoreArea:43 < (global):49');
  });

  test('stepping: Step Over stops once per line (puts, uplevel, library calls, interp eval)', async () => {
    const file = fixture('stepping.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 27 }] }, ['uncaught']);
    await stopped;
    const seen: string[] = [];
    for (let i = 0; i < 7; i++) {
      seen.push(frames(await client.step('next')));
    }
    assert.deepStrictEqual(seen, ['(global):28', '(global):29', '(global):30', '(global):31', '(global):32', '(global):33', '(global):34']);
    const done = client.event('terminated');
    await client.request('next', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /2 hello 3105 ok 1 42 5/);
  });

  test('stepping: Step Out of a mixin method and of a proc', async () => {
    const file = fixture('stepping.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 10 }, { line: 5 }] });
    await stopped;
    assert.strictEqual(frames(await client.top()), '::add:5 < ::Obj calc:16 < (global):27');
    assert.strictEqual(frames(await client.step('stepOut')), '::Obj calc:17 < (global):27');
    assert.strictEqual(frames(await client.step('continue')), '::Mix greet:10 < ::Obj calc:17 < (global):27');
    assert.strictEqual(frames(await client.step('stepOut')), '::Obj calc:18 < (global):27');
    assert.strictEqual(frames(await client.step('stepOut')), '(global):28');
  });

  test('stepping: an error raised in a library during Step Over stops where the program called it', async () => {
    const file = fixture('lib_error.tcl');
    let stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 5 }] }, ['uncaught']);
    await stopped;
    stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('next', { threadId: 1 });
    assert.strictEqual((await stopped).body.reason, 'exception');
    assert.strictEqual(frames(await client.top()), '::run:5 < (global):8');
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.strictEqual(client.exitCode(), 1);
  });

  test('procs defined by a script without a file (package init script) are not taken for the program\'s', async () => {
    const file = fixture('eval_pkg.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    // Breakpoint outside procs (global trace on) on the line before `package require`.
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 3 }] }, ['uncaught']);
    await stopped;
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.deepStrictEqual(client.messages.filter((m) => (m as DebugProtocol.Event).event === 'stopped').length, 1);
    assert.match(client.output('stdout'), /find=fallback/, `stderr: ${client.output('stderr')} console: ${client.output('console')} exit: ${client.exitCode()}`);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('Continue: package require runs untraced; breakpoints after it, in its procs and in its files are still hit', async () => {
    const file = fixture('pkg_skip.tcl');
    const pkg = fixture(path.join('pkgs', 'skipdemo', 'skipdemo.tcl'));
    const lines: string[] = [];
    const stopsUntilEnd = async (): Promise<void> => {
      const done = client.event('terminated');
      for (;;) {
        const next = Promise.race([client.event<DebugProtocol.StoppedEvent>('stopped').then(() => 's', () => 'x'), done.then(() => 't')]);
        if (lines.length) {
          await client.request('continue', { threadId: 1 });
        }
        if ((await next) === 't') {
          break;
        }
        const st = await client.request<DebugProtocol.StackTraceResponse>('stackTrace', { threadId: 1 });
        const top = st.body.stackFrames[0];
        lines.push(`${path.basename(top.source?.path ?? '?')}:${top.line}`);
      }
    };
    // Breakpoints outside procs (global trace on): before and after the require,
    // at the top level of the package's file, and in a proc of the package.
    await client.start({ program: file, interpreterPath: tclsh }, {
      [file]: [{ line: 3 }, { line: 6 }],
      [pkg]: [{ line: 6 }, { line: 8 }],
    });
    await stopsUntilEnd();
    assert.deepStrictEqual(lines, ['pkg_skip.tcl:3', 'skipdemo.tcl:8', 'skipdemo.tcl:6', 'pkg_skip.tcl:6']);
    assert.match(client.output('stdout'), /v=42 top=done/);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('Continue: a package without breakpoints loads untraced, the breakpoint after it is hit', async () => {
    const file = fixture('pkg_skip.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 3 }, { line: 6 }] });
    await stopped;
    const second = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.request('continue', { threadId: 1 });
    await second;
    const st = await client.request<DebugProtocol.StackTraceResponse>('stackTrace', { threadId: 1 });
    assert.strictEqual(st.body.stackFrames[0].line, 6);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /v=42 top=done/);
  });

  test('procs defined by precompiled code (tbcload::bceval) are not looked up in its file', async () => {
    const file = fixture('bceval.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 11 }] });
    await stopped;
    const st = await client.request<DebugProtocol.StackTraceResponse>('stackTrace', { threadId: 1 });
    assert.strictEqual(st.body.stackFrames[0].line, 11);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /r=3/);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('an uncaught error with a breakpoint outside procs ends the program (no hang)', async () => {
    const file = fixture('errors.tcl');
    const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 15 }] }, ['uncaught']);
    assert.strictEqual((await stopped).body.reason, 'breakpoint');
    const done = client.event('terminated');
    for (;;) {
      const next = Promise.race([client.event('stopped').then(() => 's'), done.then(() => 't')]);
      await client.request('continue', { threadId: 1 });
      if ((await next) === 't') {
        break;
      }
    }
    assert.match(client.output('stderr').replace(/\r\n/g, '\n'), /divide by zero/);
    assert.strictEqual(client.exitCode(), 1);
  });

  test('Uncaught Errors: errors caught by the program cost little while everything is traced', async () => {
    const file = fixture('caught_loop.tcl');
    const stopped = client.event('stopped');
    // Breakpoint outside procs: the global trace stays on.
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 8 }] }, ['uncaught']);
    await stopped;
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    const m = /ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output('stdout'));
    // 2000 caught errors: ~30 s in 0.3.6, ~1.5 s now (Linux).
    assert.ok(Number(m[1]) < 12000, `loop took ${m[1]} ms`);
  });

  test('Step Over and Continue in a mixin method do not trace the calls it makes (program code)', async () => {
    const file = fixture('heavy_mixin.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 6 }] }, ['uncaught']);
    await stopped;
    // Each line calls 200000 iterations of program code (a module in the
    // program's folder): ~10 ms natively, ~5 s when traced.
    let t0 = Date.now();
    assert.strictEqual(frames(await client.step('next')), '::Mix go:7 < ::App run:11 < (global):15');
    assert.ok(Date.now() - t0 < 3000, `step over took ${Date.now() - t0} ms`);
    t0 = Date.now();
    assert.strictEqual(frames(await client.step('next')), '::Mix go:8 < ::App run:11 < (global):15');
    assert.ok(Date.now() - t0 < 3000, `step over took ${Date.now() - t0} ms`);
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    const m = /1680006 560003 ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output('stdout'));
  });

  test('Continue from a breakpoint in a mixin method does not trace the calls it makes', async () => {
    const file = fixture('heavy_mixin.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 6 }] }, ['uncaught']);
    await stopped;
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    const m = /1680006 560003 ms=(\d+)/.exec(client.output('stdout'));
    assert.ok(m, client.output('stdout'));
    // ~40 ms natively, ~10 s when the calls were traced.
    assert.ok(Number(m[1]) < 4000, `run took ${m[1]} ms`);
  });

  test('Continue from a breakpoint in a method stops at the next breakpoint of the method (after method calls)', async () => {
    const file = fixture('oo_two_bps.tcl');
    let stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 17 }, { line: 20 }] }, ['uncaught']);
    await stopped;
    assert.strictEqual(frames(await client.top()), '::FillStore LoadRows:17 < ::FillStore run:26 < (global):27');
    stopped = client.event('stopped');
    await client.request('continue', { threadId: 1 });
    await stopped;
    assert.strictEqual(frames(await client.top()), '::FillStore LoadRows:20 < ::FillStore run:26 < (global):27');
    // Step Over the method calls of the same class (through the filter).
    assert.strictEqual(frames(await client.step('next')), '::FillStore LoadRows:21 < ::FillStore run:26 < (global):27');
    assert.strictEqual(frames(await client.step('next')), '::FillStore LoadRows:22 < ::FillStore run:26 < (global):27');
    const done = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /done/);
  });

  test('Step Over through a method: method calls, then into the body of the if', async () => {
    const file = fixture('oo_two_bps.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 17 }] }, ['uncaught']);
    await stopped;
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      seen.push((await client.step('next'))[0].line);
    }
    assert.deepStrictEqual(seen, [18, 19, 20, 21, 22]);
  });

  test('Step Out of a method returns to the method that called it', async () => {
    const file = fixture('oo_step_out.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 15 }] }, ['uncaught']);
    await stopped;
    let frames = await client.step('stepOut');
    assert.strictEqual(frames[0].line, 21);
    assert.strictEqual(frames[0].name, '::FillStore run');
    frames = await client.step('stepOut');
    assert.strictEqual(frames[0].line, 26);
  });

  test('Step Out from a call inside a method returns to that method', async () => {
    const file = fixture('oo_step_out.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 8 }] }, ['uncaught']);
    await stopped;
    const frames = await client.step('stepOut');
    assert.strictEqual(frames[0].line, 16);
  });

  test('Step Out of a method called in a loop of another class returns into the loop', async () => {
    const file = fixture('oo_step_out.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 45 }] }, ['uncaught']);
    await stopped;
    assert.strictEqual((await client.step('stepIn'))[0].line, 14);
    const frames = await client.step('stepOut');
    assert.strictEqual(`${frames[0].name}:${frames[0].line}`, '::App loop:47');
  });

  test('TclOO next, mixins, same method names in several files: breakpoints, Step Over, Step Out', async function () {
    this.timeout(60000);
    const d = 'nested/';
    const file = fixture(d + 'inh.tcl');
    const cases: [string, number, string[], string[]][] = [
      // A breakpoint in a superclass method reached by `next`; Step Out returns to the caller of `next`.
      ['base.tcl', 3, ['stepOut', 'stepOut'], ['::Derived run:8', '::go:25']],
      ['base.tcl', 12, ['stepOut', 'stepOut', 'stepOut'], ['::Mix Helper:17', '::Derived run:11', '::go:25']],
      // The breakpoint is hit again in the call that Step Out runs (my Helper -> Base Helper -> my Deep).
      ['base.tcl', 8, ['stepOut', 'stepOut', 'stepOut'], ['::Base run:5', '::Derived run:9', '::Base Deep:8']],
      ['inh.tcl', 16, ['stepOut', 'stepOut'], ['::Derived run:11', '::go:25']],
      // Step Over a `next` call stays in the method.
      ['inh.tcl', 7, ['next', 'next', 'next', 'next'], ['::Derived run:8', '::Derived run:9', '::Derived run:10', '::Derived run:11']],
      ['base.tcl', 3, ['next', 'next', 'next'], ['::Base run:4', '::Base run:5', '::Derived run:8']],
      ['inh.tcl', 10, ['stepIn', 'next', 'stepIn', 'stepOut', 'stepOut'], ['::Mix Helper:16', '::Mix Helper:17', '::Base Helper:12', '::Mix Helper:17', '::Derived run:11']],
    ];
    for (const [f, line, steps, want] of cases) {
      const c = new Client();
      try {
        const stopped = c.event('stopped');
        await c.start({ program: file, interpreterPath: tclsh }, { [fixture(d + f)]: [{ line }] }, ['uncaught']);
        await stopped;
        const seen: string[] = [];
        for (const s of steps) {
          const fr = await c.step(s);
          seen.push(`${fr[0].name}:${fr[0].line}`);
        }
        assert.deepStrictEqual(seen, want, `${f}:${line}`);
      } finally {
        await c.request('disconnect', {}).catch(() => undefined);
        c.session.dispose();
        c.terminal?.kill();
      }
    }
  });

  test('call stack shows the arguments of each call', async () => {
    const file = fixture('views.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 16, condition: '$n == 1' }] });
    await stopped;
    const r = await client.request<DebugProtocol.StackTraceResponse>('stackTrace', { threadId: 1 });
    assert.deepStrictEqual(r.body.stackFrames.map((f) => f.name), ['::fact 1', '::fact 2', '::fact 3', '(global)']);
  });

  test('TclOO: method arguments in the stack, Object scope with the instance variables', async () => {
    const file = fixture('views.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 6 }] });
    await stopped;
    const r = await client.request<DebugProtocol.StackTraceResponse>('stackTrace', { threadId: 1 });
    assert.deepStrictEqual(r.body.stackFrames.map((f) => f.name), ['::Counter incr 5 {a note}', '(global)']);
    const obj = await client.vars(0, 'Object');
    assert.strictEqual(obj.count.value, '10');
    assert.match(obj.count.evaluateName!, /^\$::oo::Obj\d+::count$/);
    assert.strictEqual(await client.eval(obj.count.evaluateName!, 0), '10');
    const s = await client.request<DebugProtocol.ScopesResponse>('scopes', { frameId: 1 });
    assert.ok(!s.body.scopes.some((x) => x.name === 'Object'), 'no Object scope in top-level code');
    // Changing an instance variable.
    const objRef = (await client.request<DebugProtocol.ScopesResponse>('scopes', { frameId: 0 })).body.scopes.find((x) => x.name === 'Object')!;
    await client.request('setVariable', { variablesReference: objRef.variablesReference, name: 'count', value: '20' });
    const done = client.event('terminated');
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [] });
    await client.request('continue', { threadId: 1 });
    await done;
    assert.match(client.output('stdout'), /count 25/);
  });

  test('big lists are read by pages, big dicts by groups of keys', async () => {
    const file = fixture('views.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 15 }] });
    await stopped;
    const g = await client.vars(0, 'Globals');
    assert.strictEqual(g.big.indexedVariables, 5000);
    assert.match(g.big.value, /^list\(5000\) 0 1 2 3 /);
    const page = await client.request<DebugProtocol.VariablesResponse>('variables', { variablesReference: g.big.variablesReference, start: 4990, count: 10 });
    assert.deepStrictEqual(page.body.variables.map((v) => [v.name, v.value]).slice(0, 2), [['[4990]', '4990'], ['[4991]', '4991']]);
    assert.strictEqual(page.body.variables.length, 10);
    assert.strictEqual(page.body.variables[9].evaluateName, 'lindex $big 4999');

    const groups = await client.childVars(g.bigDict);
    assert.deepStrictEqual(Object.keys(groups), ['[0…999]', '[1000…1999]', '[2000…2499]']);
    const last = await client.childVars(groups['[2000…2499]']);
    assert.strictEqual(Object.keys(last).length, 500);
    assert.strictEqual(last.k2000.value, '2000');
    assert.strictEqual(last.k2000.evaluateName, 'dict get $bigDict k2000');
    // Inspecting does not change the program's values.
    const rep = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: 'tcl::unsupported::representation $bigDict', frameId: 0, context: 'repl' });
    assert.match(rep.body.result, /value is a dict .* no string representation/);
  });

  test('error tracebacks written by the program link to their lines', async () => {
    const file = fixture('traceback.tcl');
    const done = client.event('terminated');
    await client.start({ program: file, interpreterPath: tclsh });
    await done;
    const linked = client.messages
      .filter((m): m is DebugProtocol.OutputEvent => (m as DebugProtocol.Event).event === 'output')
      .filter((m) => m.body.source)
      .map((m) => [m.body.output.trim(), path.basename(m.body.source!.path!), m.body.line]);
    assert.deepStrictEqual(linked, [
      ['(procedure "inner" line 3)', 'traceback.tcl', 4],
      ['(class "::Calc" method "run" line 2)', 'traceback.tcl', 9],
      ['(procedure "outer" line 3)', 'traceback.tcl', 14],
    ]);
    assert.match(client.output('stderr').replace(/\r\n/g, '\n'), /divide by zero\n {4}while executing\n"expr \{1 \/ \$x\}"\n {4}\(procedure "inner" line 3\)\n/);
    assert.match(client.output('stdout'), /done/);
  });

  test('skipFiles: Step Into does not enter a skipped file', async () => {
    const file = fixture('skip/main.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh, skipFiles: ['*/helper/*'] }, { [file]: [{ line: 3 }] });
    await stopped;
    const frames = await client.step('stepIn');
    assert.deepStrictEqual(frames.map((f) => [path.basename(f.source!.path!), f.line]), [['main.tcl', 4]]);
  });

  test('skipFiles: without it, Step Into enters the file', async () => {
    const file = fixture('skip/main.tcl');
    const stopped = client.event('stopped');
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line: 3 }] });
    await stopped;
    const frames = await client.step('stepIn');
    assert.deepStrictEqual(frames.map((f) => [path.basename(f.source!.path!), f.line])[0], ['util.tcl', 2]);
  });

  test('an interpreter that stops abruptly is reported', async () => {
    const file = fixture('crash.tcl');
    const done = client.event('terminated');
    await client.start({ program: file, interpreterPath: tclsh });
    await done;
    assert.match(client.output('stderr'), /stopped abruptly/);
  });

  test('missing program is reported', async () => {
    await client.request('initialize', {});
    await assert.rejects(client.request('launch', { program: fixture('nope.tcl'), interpreterPath: tclsh }), /not found/);
  });
});

suite('Tcl debugger (real wish)', function () {
  this.timeout(30000);
  const wish = resolveInterpreter('wish', { configured: process.env.WISH });
  const noDisplay = process.platform === 'linux' && !process.env.DISPLAY;

  test('breakpoint in a Tk button callback', async function () {
    if (!wish || noDisplay) {
      this.skip();
    }
    const client = new Client();
    try {
      const file = fixture('tk_app.tcl');
      let stopped = client.event('stopped');
      await client.start({ program: file, interpreter: 'wish', interpreterPath: wish }, { [file]: [{ line: 5 }] });
      await stopped;
      const frames = await client.top();
      assert.strictEqual(frames[0].name, '::onClick');
      assert.strictEqual(frames[0].line, 5);
      stopped = client.event('stopped');
      await client.request('continue', { threadId: 1 });
      await stopped;
      const r = await client.request<DebugProtocol.EvaluateResponse>('evaluate', { expression: '$clicks', frameId: 0, context: 'watch' });
      assert.strictEqual(r.body.result, '1');
      const done = client.event('terminated');
      await client.request('continue', { threadId: 1 });
      await done;
      assert.match(client.output('stdout'), /clicked 1\s+clicked 2/);
    } finally {
      client.session.dispose();
    }
  });

  test('Tk Inspector: widget tree, options, highlight, configure', async function () {
    if (!wish || noDisplay) {
      this.skip();
    }
    const client = new Client();
    try {
      const file = fixture('tk_inspect.tcl');
      await client.start({ program: file, interpreter: 'wish', interpreterPath: wish }, { [file]: [{ line: 15 }] });
      await client.waitOutput(() => client.output('stdout').includes('ready'));
      // Running in Tk's event loop.
      type Tree = { interps: Array<{ interp: string; widgets: Array<{ path: string; parent: string; class: string; manager: string; mapped: boolean }> }>; tk: boolean };
      const tree = (await client.request('tkTree')).body as Tree;
      assert.ok(tree.tk);
      assert.deepStrictEqual(tree.interps.map((i) => i.interp), ['', 'kid']);
      const main = Object.fromEntries(tree.interps[0].widgets.map((w) => [w.path, w]));
      assert.deepStrictEqual(Object.keys(main), ['.', '.f', '.hidden', '.f.title', '.f.ok']);
      assert.deepStrictEqual([main['.f.ok'].parent, main['.f.ok'].class, main['.f.ok'].manager], ['.f', 'Button', 'grid']);
      assert.strictEqual(main['.hidden'].mapped, false);
      assert.deepStrictEqual(tree.interps[1].widgets.map((w) => w.path), ['.', '.kb']);

      type Info = { class: string; options: Array<{ name: string; value: string; default: string }>; manager: string; managerInfo: Array<{ name: string; value: string }>; bindings: Array<{ event: string; script: string }>; viewable: boolean };
      const info = (await client.request('tkInfo', { path: '.f.ok' })).body as Info;
      const opt = Object.fromEntries(info.options.map((o) => [o.name, o]));
      assert.strictEqual(opt['-text'].value, 'OK');
      assert.strictEqual(opt['-command'].value, 'onOk');
      assert.strictEqual(info.manager, 'grid');
      assert.strictEqual(info.managerInfo.find((m) => m.name === '-padx')?.value, '4');
      assert.deepStrictEqual(info.bindings, [{ event: '<Enter>', script: 'set ::entered 1' }]);
      assert.ok(info.viewable);
      const kid = (await client.request('tkInfo', { interp: 'kid', path: '.kb' })).body as Info;
      assert.strictEqual(kid.options.find((o) => o.name === '-text')?.value, 'Kid');
      await assert.rejects(client.request('tkInfo', { path: '.nope' }), /no longer exists/);

      assert.deepStrictEqual((await client.request('tkHighlight', { path: '.f.ok' })).body, { shown: true, pending: false });
      assert.deepStrictEqual((await client.request('tkHighlight', { path: '.hidden' })).body, { shown: false, pending: false });
      // The overlay windows are not listed.
      await client.request('tkHighlight', { path: '.f.ok' });
      const again = (await client.request('tkTree')).body as Tree;
      assert.strictEqual(again.interps[0].widgets.length, 5);

      // Changing the text makes the program click the button: stop in onOk.
      const stopped = client.event('stopped');
      assert.deepStrictEqual((await client.request('tkConfigure', { path: '.f.ok', option: '-text', value: 'Go' })).body, { value: 'Go' });
      await stopped;
      assert.deepStrictEqual((await client.top())[0].name, '::onOk');
      // Stopped: the same requests, the highlight waits for the program to resume.
      const stoppedTree = (await client.request('tkTree')).body as Tree;
      assert.strictEqual(stoppedTree.interps[0].widgets.length, 5);
      assert.deepStrictEqual((await client.request('tkHighlight', { path: '.f.title' })).body, { shown: false, pending: true });
      await assert.rejects(client.request('tkConfigure', { path: '.f.ok', option: '-nope', value: '1' }), /unknown option/);
      assert.strictEqual(await client.eval('$clicked'), '1');
      await client.request('continue', { threadId: 1 });
      const terminated = client.event('terminated');
      await client.request('disconnect', {});
      await terminated;
    } finally {
      client.session.dispose();
    }
  });

  test('Tk Inspector: tclsh without Tk', async function () {
    const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
    if (!tclsh) {
      this.skip();
    }
    const client = new Client();
    try {
      const file = fixture('basic.tcl');
      const stopped = client.event('stopped');
      await client.start({ program: file, interpreterPath: tclsh, stopOnEntry: true });
      await stopped;
      assert.deepStrictEqual((await client.request('tkTree')).body, { interps: [], tk: false });
      const terminated = client.event('terminated');
      await client.request('disconnect', {});
      await terminated;
    } finally {
      client.session.dispose();
    }
  });

  test('Uncaught Errors: error in a Tk button callback', async function () {
    if (!wish || noDisplay) {
      this.skip();
    }
    const client = new Client();
    try {
      const file = fixture('tk_error.tcl');
      const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
      await client.start({ program: file, interpreter: 'wish', interpreterPath: wish }, {}, ['uncaught']);
      assert.match((await stopped).body.description ?? '', /button failed/);
      const frames = await client.top();
      assert.deepStrictEqual([frames[0].name, frames[0].line], ['::onClick', 6]);
      assert.strictEqual(await client.eval('$label'), 'click 1');
      const terminated = client.event('terminated');
      await client.request('disconnect', {});
      await terminated;
    } finally {
      client.session.dispose();
    }
  });
});

/**
 * Breakpoints in TclOO code. The lines are marked `;# BP <name>` in the
 * fixtures: each test sets one breakpoint, alone (another one in the file
 * may turn on the global trace and hide a miss), and expects a stop on it.
 */
suite('Tcl debugger: breakpoints in TclOO classes (real tclsh)', function () {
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
    if (client) {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
    }
  });

  const marks = (file: string): Map<string, number> => {
    const found = new Map<string, number>();
    fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((l, i) => {
      const m = /;# BP (\w+)/.exec(l);
      if (m) {
        found.set(m[1], i + 1);
      }
    });
    return found;
  };

  /** Reason of the next stop, or how the program ended without one. */
  const nextStop = (): Promise<string> => Promise.race([
    client.event<DebugProtocol.StoppedEvent>('stopped').then((e) => e.body.reason),
    client.event('terminated').then(() =>
      `ended without stopping, exit code ${client.exitCode()} ${client.output('stderr').split('\n')[0]}`.trim()),
  ]);

  const expectTop = async (file: string, line: number): Promise<void> => {
    const top = (await client.top())[0];
    assert.strictEqual(`${path.basename(top.source!.path!)}:${top.line}`, `${path.basename(file)}:${line}`);
  };

  /** Runs `program` with one breakpoint on the marked line of `file`: it must stop there. */
  const expectStop = async (program: string, file: string, mark: string, args: string[] = []): Promise<void> => {
    const line = marks(file).get(mark);
    assert.ok(line, `no mark ${mark}`);
    const stop = nextStop();
    await client.start({ program, interpreterPath: tclsh, args }, { [file]: [{ line }] });
    assert.strictEqual(await stop, 'breakpoint');
    await expectTop(file, line);
  };

  const forms: [string, string][] = [
    ['constructor', 'a constructor'],
    ['destructor', 'a destructor'],
    ['method', 'a method called on an object of a subclass'],
    ['next', 'a superclass method reached by next'],
    ['my', 'a private method called with my'],
    ['unknown', 'the unknown method'],
    ['filter', 'a filter method'],
    ['mixin', 'a mixin method'],
    ['filtered', 'a method of a class with a filter and a mixin'],
    ['filterlast', 'a method of a class whose filter is declared after its methods'],
    ['define', 'a method added by oo::define (one command)'],
    ['definescript', 'a method added by oo::define (script)'],
    ['self', 'a class method (self method)'],
    ['objdefine', 'a method added by oo::objdefine (one command)'],
    ['objdefinescript', 'a method added by oo::objdefine (script)'],
    ['renamemethod', 'a method renamed by renamemethod'],
    ['copy', 'a method of a class copied by oo::copy'],
    ['namespace', 'a method of a class created in namespace eval'],
    ['inproc', 'a method of a class created in a proc'],
  ];
  for (const [mark, what] of forms) {
    test(`breakpoint in ${what}`, () => expectStop(fixture('oobp/forms.tcl'), fixture('oobp/forms.tcl'), mark));
  }

  const more: [string, string][] = [
    ['same', 'a constructor with the same text as another'],
    ['nested', 'an if block of a constructor, after a continued line'],
    ['procconstructor', 'a constructor of a class created in a proc'],
    ['procself', 'a class method of a class created in a proc'],
    ['procobjdefine', 'a method of an object defined in a proc'],
    ['twin', 'a method with the name of a forwarded method'],
  ];
  for (const [mark, what] of more) {
    test(`breakpoint in ${what}`, () => expectStop(fixture('oobp/more.tcl'), fixture('oobp/more.tcl'), mark));
  }

  test('constructor: Step Over, Step Into, Step Out, call stack', async () => {
    const file = fixture('oobp/more.tcl');
    const line = marks(file).get('nested')!;
    await expectStop(file, file, 'nested');
    assert.deepStrictEqual((await client.top()).map((f) => `${f.name}:${f.line}`).slice(0, 2),
      [`::Long <constructor>:${line}`, `(global):${fs.readFileSync(file, 'utf8').split('\n').findIndex((l) => l.startsWith('[Long new')) + 1}`]);
    assert.strictEqual((await client.vars(0, 'Locals')).l.value, 'list(2) 1 2');
    assert.strictEqual((await client.step('next'))[0].line, line + 2);
    const into = (await client.step('stepIn'))[0];
    assert.deepStrictEqual([into.name, into.line], ['::Long twice', line + 7]);
    await client.step('stepOut');
    let top = (await client.top())[0];
    if (top.line === line + 2) {
      top = (await client.step('next'))[0];
    }
    assert.deepStrictEqual([top.name, top.line], ['::Long <constructor>', line + 4]);
  });

  /** Runs a script written for the test, with a breakpoint on each `;# BP` line; continues at every stop. */
  const runThrough = async (name: string, text: string): Promise<string[]> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-oobp-'));
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    const stops: string[] = [];
    try {
      const line = marks(file).get('here')!;
      let stop = nextStop();
      await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line }] });
      while ((await stop) === 'breakpoint') {
        await expectTop(file, line);
        stops.push((await client.vars(0, 'Locals').catch(() => undefined))?.how?.value ?? '');
        stop = nextStop();
        await client.request('continue', { threadId: 1 });
      }
    } finally {
      await client.request('disconnect', {}).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
    return stops;
  };

  test('breakpoint in a constructor: hit however the object is created', async () => {
    const stops = await runThrough('ways.tcl', [
      'namespace eval g {',
      '    namespace export *',
      '    oo::class create S {',
      '        constructor {how} {',
      '            set ::seen $how ;# BP here',
      '        }',
      '        self method make {} { my new classmethod }',
      '    }',
      '}',
      'namespace import g::*',
      'S new import',
      'interp alias {} al {} ::g::S new',
      'al alias',
      'S make',
      'oo::class create Sub { superclass S; constructor {} { next subclass } }',
      'Sub new',
      'oo::class create M { mixin S }',
      'M new mixin',
      'oo::class create Late',
      'oo::define Late superclass S',
      'Late create ll late',
      'rename Late Late2',
      'Late2 new renamed',
      'oo::copy S SC',
      'SC new copy',
      'after 1 {S new event; set done 1}; vwait done',
      '',
    ].join('\n'));
    assert.deepStrictEqual(stops, ['import', 'alias', 'classmethod', 'subclass', 'mixin', 'late', 'renamed', 'copy', 'event']);
  });

  test('breakpoint in a constructor: the rest of the program runs at full speed', async () => {
    await runThrough('speed.tcl', [
      'oo::class create P {',
      '    constructor {how} {',
      '        set x $how ;# BP here',
      '    }',
      '}',
      'proc loop {n} { for {set i 0} {$i < $n} {incr i} { string length $i } }',
      'P new 1',
      'set t0 [clock milliseconds]',
      'loop 50000',
      'puts "loop [expr {[clock milliseconds] - $t0}] ms"',
      '',
    ].join('\n'));
    // About 10 ms; over 4 s when every command of the program was traced.
    const ms = Number(/loop (\d+) ms/.exec(client.output('stdout'))?.[1]);
    assert.ok(ms < 1000, `${ms} ms`);
  });

  test('breakpoint outside procs: a big class evaluated from its text loads fast', async () => {
    const methods = Array.from({ length: 300 }, (_, i) => `    method m${i} {a} {\n        set x ${i}\n        return $a\n    }\n`).join('');
    await runThrough('evaluated.tcl', [
      `set text {oo::class create E {\n${methods}}}`,
      'set t0 [clock milliseconds] ;# BP here',
      'eval $text',
      'puts "loaded in [expr {[clock milliseconds] - $t0}] ms"',
      '',
    ].join('\n'));
    // About 0.5 s; 14 s when the class was parsed again for each method.
    const ms = Number(/loaded in (\d+) ms/.exec(client.output('stdout'))?.[1]);
    assert.ok(ms < 4000, `${ms} ms`);
  });

  test('a big file of classes with a continued line loads fast, its last method stops at its line', async function () {
    this.timeout(60000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-bigclass-'));
    const file = path.join(dir, 'big.tcl');
    const count = 2000;
    const lines = ['set t0 [clock milliseconds]', 'set z [list a \\', '    b]', 'oo::class create Big {'];
    for (let i = 0; i < count; i++) {
      lines.push(`    method m${i} {a} {`, `        set x [expr {$a + ${i}}]`, '        return $x', '    }', '');
    }
    const line = lines.length - 3; // `set x` of the last method
    lines.push('}', 'puts "loaded in [expr {[clock milliseconds] - $t0}] ms"', `[Big new] m${count - 1} 1`, '');
    fs.writeFileSync(file, lines.join('\n'));
    try {
      const stopped = client.event('stopped', 45000);
      await client.start({ program: file, interpreterPath: tclsh }, { [file]: [{ line }] });
      await stopped;
      assert.strictEqual((await client.top())[0].line, line);
      // Was over 4 s when the time grew with the square of the size, about 0.1 s since.
      const ms = Number(/loaded in (\d+) ms/.exec(client.output('stdout'))?.[1]);
      assert.ok(ms < 2000, `loaded in ${ms} ms`);
    } finally {
      // Windows refuses to delete the working folder of a running program
      await client.request('disconnect', {}).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  test('a breakpoint removed: the filters of the class are its own again', async () => {
    const file = fixture('oobp/more.tcl');
    await expectStop(file, file, 'twin');
    await client.request('setBreakpoints', { source: { path: file }, breakpoints: [] });
    const end = client.event('terminated');
    await client.request('continue', { threadId: 1 });
    await end;
    assert.match(client.output('stdout'), /filters: (::)?log\r?\n/);
  });

  const built: [string, string][] = [
    ['eval', 'eval'],
    ['uplevel', 'a script run with uplevel'],
    ['helper', 'a proc that runs oo::class create'],
    ['methodhelper', 'a proc that runs oo::define ... method'],
    ['keyword', 'a definition command added to ::oo::define'],
    ['stringmap', 'a body built by string map'],
    ['metaclass', 'a metaclass'],
    ['if', 'an if block'],
  ];
  for (const [mark, what] of built) {
    test(`breakpoint in a method defined by ${what}`, () => expectStop(fixture('oobp/built.tcl'), fixture('oobp/built.tcl'), mark));
  }

  const late: [string, string][] = [
    ['source', 'source in a proc (uplevel #0)'],
    ['sourcelocal', 'source in a proc'],
    ['package', 'package require'],
    ['auto_index', 'auto_index, on first use'],
    ['auto_load', 'auto_load'],
    ['unknown', 'the program\'s own unknown command'],
    ['evalfile', 'evaluating the text of the file'],
    ['infoscript', 'evaluating the text of the file, with info script set'],
    ['methods', 'the unknown method of the class, which sources its methods'],
  ];
  for (const [how, what] of late) {
    const lib = fixture(how === 'methods' ? 'oobp/late_methods.tcl' : 'oobp/late_lib.tcl');
    for (const mark of marks(lib).keys()) {
      test(`class loaded later by ${what}: breakpoint set before, ${mark}`, () => expectStop(fixture('oobp/late.tcl'), lib, mark, [how]));
    }
  }

  // The class is defined while commands are traced (after a stop, or under a proc that holds a breakpoint).
  test('stop on entry, Continue: breakpoint in a method', async () => {
    const file = fixture('oobp/forms.tcl');
    const line = marks(file).get('method')!;
    let stop = nextStop();
    await client.start({ program: file, interpreterPath: tclsh, stopOnEntry: true }, { [file]: [{ line }] });
    assert.strictEqual(await stop, 'entry');
    stop = nextStop();
    await client.request('continue', { threadId: 1 });
    assert.strictEqual(await stop, 'breakpoint');
    await expectTop(file, line);
  });

  for (const how of ['source', 'package', 'auto_index', 'auto_load', 'unknown']) {
    test(`stop on entry, Continue: breakpoint in a method of a class loaded on first use (${how})`, async () => {
      const lib = fixture('oobp/late_lib.tcl');
      const line = marks(lib).get('method')!;
      let stop = nextStop();
      await client.start({ program: fixture('oobp/late.tcl'), interpreterPath: tclsh, args: [how], stopOnEntry: true }, { [lib]: [{ line }] });
      assert.strictEqual(await stop, 'entry');
      stop = nextStop();
      await client.request('continue', { threadId: 1 });
      assert.strictEqual(await stop, 'breakpoint');
      await expectTop(lib, line);
    });
  }

  for (const how of ['Continue', 'Step Over the load, Continue']) {
    test(`breakpoint in the proc that loads the class, ${how}: breakpoint in a method`, async () => {
      const program = fixture('oobp/late.tcl');
      const lib = fixture('oobp/late_lib.tcl');
      const line = marks(lib).get('method')!;
      const load = marks(program).get('load')!;
      let stop = nextStop();
      await client.start({ program, interpreterPath: tclsh, args: ['source'] }, { [program]: [{ line: load }], [lib]: [{ line }] });
      assert.strictEqual(await stop, 'breakpoint');
      await expectTop(program, load);
      if (how !== 'Continue') {
        await client.step('next');
      }
      stop = nextStop();
      await client.request('continue', { threadId: 1 });
      assert.strictEqual(await stop, 'breakpoint');
      await expectTop(lib, line);
    });
  }

  for (const mark of ['constructor', 'destructor', 'method', 'define', 'objdefine', 'mixin']) {
    test(`breakpoint added while the program runs without any: ${mark}`, async () => {
      const file = fixture(mark === 'mixin' ? 'oobp/live_lib.tcl' : 'oobp/live.tcl');
      const line = marks(file).get(mark)!;
      await client.start({ program: fixture('oobp/live.tcl'), interpreterPath: tclsh });
      await client.waitOutput(() => client.output('stdout').includes('ready'));
      const stopped = client.event<DebugProtocol.StoppedEvent>('stopped', 8000);
      await client.request('setBreakpoints', { source: { path: file }, breakpoints: [{ line }] });
      assert.strictEqual((await stopped).body.reason, 'breakpoint');
      assert.strictEqual((await client.top())[0].line, line);
    });
  }
});
