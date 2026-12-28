// Breakpoints and Step Over / Step Out together, breakpoints on lines without a command, encoding of the script.
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { breakpointLine } from '../../debugger/breakpointLine';
import { Client, fixture, resolveInterpreter } from './dapClient';

const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });

suite('Line of a breakpoint', () => {
  const at = (text: string, line: number): number => breakpointLine(text.split('\n'), line);

  test('blank lines and comments go to the next command', () => {
    const text = '# a\n\nset a 1\n# b \\\n goes on\n  # c\nset b 2';
    assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7].map((l) => at(text, l)), [3, 3, 3, 7, 7, 7, 7]);
  });

  test('the end of the file, a file without commands', () => {
    assert.strictEqual(at('set a 1\nset b 2\n', 90), 2);
    assert.strictEqual(at('set a [list \\\n  1]\n\n', 3), 1);
    assert.strictEqual(at('# only\n\n', 2), 2);
    assert.strictEqual(at('', 1), 1);
  });

  test('the end of a proc or method stays in it; the end of a loop goes on', () => {
    const text = 'proc a {} {\n    foreach i {1 2} {\n        puts $i\n\n    }\n    puts x\n\n}\nset z 1';
    assert.deepStrictEqual([4, 5, 7, 8].map((l) => at(text, l)), [6, 6, 6, 6]);
    assert.strictEqual(at('oo::class create C {\n    method m {} {\n        return 1\n    }\n    method n {} {}\n}', 4), 3);
  });

  test('not into another branch', () => {
    const text = 'if {$a} {\n    puts 1\n\n} else {\n    puts 2\n}';
    assert.deepStrictEqual([3, 4].map((l) => at(text, l)), [2, 4]);
  });
});

suite('Breakpoints while stepping', function () {
  this.timeout(30000);
  let client: Client;
  const file = fixture('step_bp.tcl');

  setup(function () {
    if (!tclsh) {
      this.skip();
    }
    client = new Client();
  });
  teardown(() => client?.session.dispose());

  /** The stops (reason and line) of `command` repeated until the program ends. */
  async function stops(lines: number[], command: string): Promise<string> {
    const seen: string[] = [];
    let stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
    const ended = client.event('terminated', 25000).then(() => undefined);
    await client.start({ program: file, interpreterPath: tclsh }, { [file]: lines.map((line) => ({ line })) });
    for (;;) {
      stopped.catch(() => undefined);
      const s = await Promise.race([stopped, ended]);
      if (!s) {
        return seen.join(' ');
      }
      seen.push(`${s.body.reason[0]}${(await client.top())[0].line}`);
      stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
      await client.request(command, { threadId: 1 });
    }
  }

  const cases: Array<[number[], string, string]> = [
    [[4], 'next', 'b4 s10 s16 b4 s9 s10 s16 b4 s9 s10 s18 s21 s22'],
    [[16, 4], 'next', 'b16 b4 s9 s10 s16 b4 s9 s10 s16 b4 s9 s10 s18 s21 s22'],
    [[20, 2], 'next', 'b20 b2 s3 s4 s9 s10 s16 b2 s3 s4 s9 s10 s16 b2 s3 s4 s9 s10 s16 s18 s21 s22'],
    [[4], 'stepOut', 'b4 s10 s16 b4 s9 s16 b4 s9 s18 s21'],
    [[9, 4], 'stepOut', 'b9 b4 s10 s16 b9 b4 s10 s16 b9 b4 s10 s18 s21'],
    [[20, 4], 'continue', 'b20 b4 b4 b4'],
  ];
  for (const [lines, command, expected] of cases) {
    test(`breakpoints ${lines.join(', ')}: ${command} stops at each one, once`, async () => {
      assert.strictEqual(await stops(lines, command), expected);
    });
  }

  test('a breakpoint on a comment moves to the next command and stops there', async () => {
    const stopped = client.event('stopped');
    await client.request('initialize', { adapterID: 'tcl' });
    await client.request('launch', { program: file, interpreterPath: tclsh });
    const r = await client.request<DebugProtocol.SetBreakpointsResponse>('setBreakpoints',
      { source: { path: file }, breakpoints: [{ line: 8 }, { line: 11 }] });
    assert.deepStrictEqual(r.body.breakpoints.map((b) => [b.verified, b.line]), [[true, 9], [true, 10]]);
    await client.request('configurationDone');
    await stopped;
    assert.strictEqual((await client.top())[0].line, 9);
    const globals = await client.vars(0, 'Globals');
    assert.deepStrictEqual(Object.keys(globals).filter((n) => /tcldbg/i.test(n)), []);
  });
});

suite('Encoding of the script', function () {
  this.timeout(30000);
  // The system encoding is not UTF-8: the C locale (on Windows, the code page).
  const run = async (args: Record<string, unknown>): Promise<string> => {
    const client = new Client();
    try {
      const ended = client.event('terminated');
      await client.start({ interpreterPath: tclsh, env: { LC_ALL: 'C' }, ...args });
      await ended;
      return client.output('stdout').trim();
    } finally {
      client.session.dispose();
    }
  };

  setup(function () {
    if (!tclsh) {
      this.skip();
    }
  });

  test('UTF-8 by default, the system encoding on request', async () => {
    const program = fixture('run_context.tcl');
    assert.strictEqual(await run({ program }), 'é debug 1');
    assert.strictEqual(await run({ program, sourceEncoding: 'system' }), 'Ã© debug 2');
  });

  test('uncaught error in a proc with accents: stops at its line', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-enc-'));
    const program = path.join(dir, 'main.tcl');
    fs.writeFileSync(program, 'proc f {} {\n    set é 1\n    error "raté à 100 €"\n}\nset x 1\nf\n');
    const client = new Client();
    try {
      const stopped = client.event<DebugProtocol.StoppedEvent>('stopped');
      await client.start({ program, interpreterPath: tclsh, env: { LC_ALL: 'C' } }, {}, ['uncaught']);
      assert.match((await stopped).body.text ?? '', /raté à 100 €/);
      assert.strictEqual((await client.top())[0].line, 3);
    } finally {
      client.session.dispose();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
