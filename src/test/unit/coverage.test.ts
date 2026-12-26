// Smoke test of the coverage run (docs/specs/coverage.md): the agent writes the
// executed and executable lines of the program's files when it ends.
import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveInterpreter } from '../../interpreter';
import { FileCoverageData, missedLines, parseCoverage, percent } from '../../debugger/coverageData';
import { Client, fixture } from './dapClient';

suite('Coverage run (real tclsh)', function () {
  this.timeout(40000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let client: Client;
  let dir: string;

  setup(function () {
    if (!tclsh) {
      this.skip();
    }
    client = new Client();
    dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tclcov-'));
  });

  teardown(async () => {
    if (client) {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('writes the executed and executable lines of the program', async () => {
    const program = fixture('coverage.tcl');
    const out = path.join(dir, 'coverage.json');
    await client.start({ program, interpreterPath: tclsh, coverage: true, coverageFile: out });
    await client.event('terminated');
    assert.match(client.output('stdout'), /total=8/);
    const data = JSON.parse(fs.readFileSync(out, 'utf8')) as { version: number; files: Record<string, { executed: number[]; executable: number[] }> };
    assert.strictEqual(data.version, 1);
    const entry = Object.entries(data.files).find(([f]) => path.normalize(f).toLowerCase() === path.normalize(program).toLowerCase());
    assert.ok(entry, `no entry for the program in ${Object.keys(data.files).join(', ')}`);
    const { executed, executable } = entry[1];
    assert.ok(executed.every((n) => executable.includes(n)), 'executed is a subset of executable');
    for (const line of [2, 3, 4, 5, 7, 10, 14, 15, 17, 19, 25, 26, 28, 29, 30, 32, 34]) {
      assert.ok(executed.includes(line), `line ${line} should be executed`);
    }
    for (const line of [11, 12, 22]) {
      assert.ok(executable.includes(line) && !executed.includes(line), `line ${line} should be executable, not executed`);
    }
    for (const line of [1, 6, 8, 9, 13, 16, 18, 20, 21, 23, 24, 27, 31, 33]) {
      assert.ok(!executable.includes(line), `line ${line} should not be executable`);
    }
  });
});

suite('Coverage data', () => {
  test('parseCoverage keeps executed lines inside executable ones, percent rounds', () => {
    const data = parseCoverage(JSON.stringify({ version: 1, files: { '/a/b.tcl': { executed: [3, 1, 1], executable: [1, 2, 3, 4] } } }));
    const file = data.files.get(path.normalize('/a/b.tcl'));
    assert.deepStrictEqual(file, { executed: [1, 3], executable: [1, 2, 3, 4] });
    assert.strictEqual(percent(file!), 50);
    assert.deepStrictEqual(missedLines(file!), [2, 4]);
    assert.strictEqual(percent({ executed: [], executable: [] }), undefined);
    assert.throws(() => parseCoverage('{"files":{}}'));
  });
});

// --- Requirement-by-requirement tests of docs/specs/coverage.md, section 1 and 2 ---------------------------

interface CovFile { executed: number[]; executable: number[] }
interface CovResult { version: number; files: Record<string, CovFile> }

const slash = (p: string): string => p.replace(/\\/g, '/');
const sameFile = (a: string, b: string): boolean => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();
const hasItcl = (tclsh: string): boolean => spawnSync(tclsh, [], { input: 'if {[catch {package require Itcl}]} {exit 1}', encoding: 'utf8' }).status === 0;

suite('Coverage collection (spec section 1, real tclsh)', function () {
  this.timeout(40000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let client: Client;
  let dir: string;

  setup(function () {
    if (!tclsh) {
      this.skip();
    }
    client = new Client();
    dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tclcov-'));
  });

  teardown(async () => {
    if (client) {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs `program` in coverage mode until it ends and returns the JSON written by the agent. */
  async function cover(program: string, extra: Record<string, unknown> = {}): Promise<CovResult> {
    const out = path.join(dir, 'coverage.json');
    await client.start({ program, interpreterPath: tclsh, cwd: path.dirname(program), coverage: true, coverageFile: out, ...extra });
    await client.event('terminated');
    assert.ok(fs.existsSync(out), `no coverage file written; stderr: ${client.output('stderr')}`);
    return JSON.parse(fs.readFileSync(out, 'utf8')) as CovResult;
  }

  const entryOf = (result: CovResult, file: string): CovFile => {
    const found = Object.entries(result.files).find(([f]) => sameFile(f, file));
    assert.ok(found, `no entry for ${file} in ${Object.keys(result.files).join(', ')}`);
    return found[1];
  };

  /** Asserts the lines of an entry: all of `ran` executed, `missed` executable but not executed, `none` not executable. */
  function expectLines(entry: CovFile, ran: number[], missed: number[], none: number[]): void {
    const problems: string[] = [];
    for (const n of ran) {
      if (!entry.executed.includes(n)) { problems.push(`line ${n} should be executed`); }
    }
    for (const n of missed) {
      if (!entry.executable.includes(n)) { problems.push(`line ${n} should be executable`); }
      if (entry.executed.includes(n)) { problems.push(`line ${n} should not be executed`); }
    }
    for (const n of none) {
      if (entry.executable.includes(n)) { problems.push(`line ${n} should not be executable`); }
    }
    assert.deepStrictEqual(problems, [], `executed=${entry.executed.join(',')} executable=${entry.executable.join(',')}`);
  }

  // constructs.tcl: see the fixture for the line numbers.
  const constructs = fixture('cov/constructs.tcl');

  test('proc, if / elseif / else: executed lines, unexecuted branches, brace-only lines', async () => {
    const e = entryOf(await cover(constructs), constructs);
    // proc line, `if`, the `return one` branch (f 1) and the else branch (f 3); `return two` never runs.
    expectLines(e, [3, 4, 5, 9, 12, 13], [7], [6, 8, 10, 11]);
  });

  test('while, for, foreach, lmap, catch: their bodies are covered', async () => {
    const e = entryOf(await cover(constructs), constructs);
    expectLines(e, [14, 15, 17, 18, 20, 21, 23, 24, 26, 27], [], [16, 19, 22, 25, 28]);
  });

  test('try / on / trap / finally: bodies that ran and bodies that did not', async () => {
    const e = entryOf(await cover(constructs), constructs);
    // try body, `on error` handler and finally run; the second try's `trap` handler (line 39) never does.
    expectLines(e, [29, 30, 32, 34, 36, 37], [39], [31, 33, 35, 38, 40]);
  });

  test('switch: braced and non-braced forms, the arm that did not match is not executed', async () => {
    const e = entryOf(await cover(constructs), constructs);
    expectLines(e, [41, 46, 49, 52], [43, 50], [42, 44, 45, 47, 48, 51, 53]);
  });

  test('namespace eval and dict with: bodies are covered', async () => {
    const e = entryOf(await cover(constructs), constructs);
    expectLines(e, [54, 55, 64, 65], [], [56, 66]);
  });

  test('dict for, dict map and time: their bodies are recorded when they run', async () => {
    const result = await cover(constructs);
    assert.match(client.output('stdout'), /dk=k dm=k 1 .* t=1/, 'the program itself ran these bodies');
    const e = entryOf(result, constructs);
    expectLines(e, [58, 59, 61, 62, 67, 68], [], [60, 63, 69]);
  });

  test('comments, blank lines, continuation lines and `}` lines are not executable; the first line of a command is', async () => {
    const e = entryOf(await cover(constructs), constructs);
    expectLines(e, [2, 57, 70, 75, 76], [], [1, 71, 72, 73, 74]);
  });

  test('executed is a sorted, duplicate-free subset of executable (every fixture)', async () => {
    const result = await cover(constructs);
    for (const [file, e] of Object.entries(result.files)) {
      const sorted = (a: number[]): boolean => a.every((n, i) => Number.isInteger(n) && n >= 1 && (i === 0 || a[i - 1] < n));
      assert.ok(sorted(e.executed) && sorted(e.executable), `${file}: lines must be 1-based, sorted, unique`);
      assert.ok(e.executed.every((n) => e.executable.includes(n)), `${file}: executed must be a subset of executable`);
    }
  });

  test('TclOO: class, methods, oo::define; the method that never runs is executable only', async () => {
    const program = fixture('cov/oo.tcl');
    const result = await cover(program);
    assert.match(client.output('stdout'), /cx=5 destroyed=1/);
    const e = entryOf(result, program);
    expectLines(e, [2, 3, 6, 7, 9, 12, 16, 17, 19, 20, 21, 22], [10], [5, 8, 11, 14, 15, 18]);
  });

  test('TclOO: the constructor and destructor bodies that ran are recorded', async () => {
    const program = fixture('cov/oo.tcl');
    const e = entryOf(await cover(program), program);
    expectLines(e, [4, 13], [], []);
  });

  test('itcl: class, body, the method that never runs is executable only', async function () {
    if (!hasItcl(tclsh!)) {
      this.skip();
    }
    const program = fixture('cov/itcl.tcl');
    const result = await cover(program);
    assert.match(client.output('stdout'), /bumped=3/);
    const e = entryOf(result, program);
    expectLines(e, [2, 3, 15, 18, 19], [16], [7, 10, 13, 14, 17]);
  });

  test('itcl: the constructor and method bodies that ran are recorded', async function () {
    if (!hasItcl(tclsh!)) {
      this.skip();
    }
    const program = fixture('cov/itcl.tcl');
    const e = entryOf(await cover(program), program);
    expectLines(e, [6, 9], [], []);
  });

  test('only the user\'s files are listed: not the agent, not the Tcl library, not a file outside the user folders, not a file never loaded', async () => {
    const main = fixture('cov/app/main.tcl');
    const result = await cover(main);
    const files = Object.keys(result.files);
    assert.ok(files.some((f) => sameFile(f, main)));
    assert.ok(files.some((f) => sameFile(f, fixture('cov/app/mine.tcl'))));
    assert.strictEqual(files.filter((f) => /\/debugger\/(agent|agent\/[^/]+)\.tcl$/i.test(slash(f))).length, 0, `agent files listed: ${files.join(', ')}`);
    assert.strictEqual(files.filter((f) => /parray\.tcl$|\/tcl8\.\d\/|\/tk8\.\d\//i.test(slash(f))).length, 0, `library files listed: ${files.join(', ')}`);
    assert.ok(!files.some((f) => sameFile(f, fixture('cov/lib/outside.tcl'))), 'a file outside userCodeFolders is excluded');
    assert.ok(!files.some((f) => sameFile(f, fixture('cov/app/never.tcl'))), 'a file that was never loaded is not listed');
  });

  test('userCodeFolders brings a folder outside the program\'s directory into the coverage', async () => {
    const main = fixture('cov/app/main.tcl');
    const result = await cover(main, { userCodeFolders: [path.dirname(fixture('cov/lib/outside.tcl'))] });
    assert.ok(Object.keys(result.files).some((f) => sameFile(f, fixture('cov/lib/outside.tcl'))));
  });

  test('skipFiles: a file matching a pattern is not listed', async () => {
    const main = fixture('cov/app/main.tcl');
    const result = await cover(main, { skipFiles: ['*/cov/app/skipme.tcl'] });
    const files = Object.keys(result.files);
    assert.ok(files.some((f) => sameFile(f, main)));
    assert.ok(!files.some((f) => /skipme\.tcl$/.test(f)), `skipped file listed: ${files.join(', ')}`);
  });

  test('without skipFiles that same file is listed (the previous test is not vacuous)', async () => {
    const result = await cover(fixture('cov/app/main.tcl'));
    assert.ok(Object.keys(result.files).some((f) => /skipme\.tcl$/.test(f)));
  });

  test('JSON: version 1, absolute paths with forward slashes, UTF-8', async () => {
    const result = await cover(constructs);
    assert.strictEqual(result.version, 1);
    for (const f of Object.keys(result.files)) {
      assert.ok(path.isAbsolute(f), `${f} is not absolute`);
      assert.ok(!f.includes('\\'), `${f} contains a backslash`);
    }
    const raw = fs.readFileSync(path.join(dir, 'coverage.json'));
    assert.notStrictEqual(raw[0], 0xef, 'no BOM');
    assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(raw));
  });

  test('JSON: a path and a source with non-ASCII characters survive, lines stay right', async () => {
    // tclsh decodes its command line with the system encoding: ask for UTF-8 like a Windows or desktop Linux session has.
    const savedLang = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
    process.env.LANG = 'C.UTF-8';
    process.env.LC_ALL = 'C.UTF-8';
    try {
      const accented = path.join(dir, 'dossier é日本');
      fs.mkdirSync(accented);
      const program = path.join(accented, 'unicode.tcl');
      fs.copyFileSync(fixture('cov/unicode.tcl'), program);
      const e = entryOf(await cover(program), program);
      expectLines(e, [2, 3, 4, 5, 7], [], [1, 6, 8]);
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'coverage.json'), 'utf8')) as CovResult;
      assert.ok(Object.keys(raw.files).some((f) => f.includes('dossier é日本')));
    } finally {
      for (const [k, v] of Object.entries(savedLang)) {
        if (v === undefined) { delete process.env[k]; } else { process.env[k] = v; }
      }
    }
  });

  test('the result is written when the program calls exit; the exit code is kept', async () => {
    const program = fixture('cov/exit.tcl');
    const result = await cover(program);
    assert.strictEqual(client.exitCode(), 3);
    expectLines(entryOf(result, program), [2, 3, 4], [5], []);
  });

  test('the result is written when the program ends on an error', async () => {
    const program = fixture('cov/error.tcl');
    const result = await cover(program);
    assert.match(client.output('stderr'), /boom/);
    assert.notStrictEqual(client.exitCode(), 0);
    expectLines(entryOf(result, program), [2, 3], [4], []);
  });

  test('no stop in a coverage run: breakpoints, exception filters and stopOnEntry are ignored', async () => {
    const program = fixture('cov/error.tcl');
    const out = path.join(dir, 'coverage.json');
    await client.start(
      { program, interpreterPath: tclsh, coverage: true, coverageFile: out, stopOnEntry: true },
      { [program]: [{ line: 2 }, { line: 3 }] },
      ['all', 'uncaught'],
    );
    await client.event('terminated', 15000);
    assert.strictEqual(client.messages.filter((m) => (m as { event?: string }).event === 'stopped').length, 0, 'the program must never stop');
    assert.ok(fs.existsSync(out));
  });

  test('no stop with a breakpoint in a program that does not fail either', async () => {
    const program = fixture('cov/constructs.tcl');
    const out = path.join(dir, 'coverage.json');
    await client.start({ program, interpreterPath: tclsh, coverage: true, coverageFile: out }, { [program]: [{ line: 5 }, { line: 13 }] });
    await client.event('terminated', 15000);
    assert.strictEqual(client.messages.filter((m) => (m as { event?: string }).event === 'stopped').length, 0);
    assert.strictEqual(client.exitCode(), 0);
  });

  test('coverage mode on: lines are recorded while the program runs, without an execution trace', async () => {
    const program = fixture('cov/probe.tcl');
    await cover(program);
    const out = client.output('stdout');
    assert.match(out, /on=1 trace=0/);
    const hits = [...out.matchAll(/hits=(\d+)/g)].map((m) => Number(m[1]));
    assert.strictEqual(hits.length, 2);
    assert.ok(hits[1] > hits[0], `the hit count must grow (${hits.join(' -> ')})`);
  });

  /** The standard output of `program` without the debugger. */
  const plainOutput = (program: string): string =>
    spawnSync(tclsh!, [program], { encoding: 'utf8', cwd: path.dirname(program) }).stdout.replace(/\r\n/g, '\n');

  test('the markers do not change the program: same output, error traces and [info script] as without coverage', async () => {
    const program = fixture('cov/behavior/main.tcl');
    const expected = plainOutput(program);
    assert.match(expected, /row 2/, 'the fixture runs to its end');
    const result = await cover(program);
    assert.strictEqual(client.output('stdout').replace(/\r\n/g, '\n'), expected);
    assert.match(client.output('stderr'), /\(procedure "fails" line 4\)[^]*main\.tcl" line 156\)/);
    assert.doesNotMatch(client.output('stderr') + client.output('stdout'), /tcldbg|tclcoverage/);
    const e = entryOf(result, program);
    // `source` of a file with a BOM and a Ctrl-Z, bodies of a proc that calls uplevel, apply, self method,
    // objdefine, eval, db eval, tcltest; braced data is not code.
    expectLines(e, [6, 24, 51, 52, 59, 78, 89, 102, 115, 141, 149, 151, 154], [], [32, 33, 35, 36, 62, 63]);
    assert.deepStrictEqual(entryOf(result, fixture('cov/behavior/bad.tcl')).executed, [2, 3, 4, 5, 7]);
  });

  test('itcl: the markers do not change the program; methods with a protection level and itcl::body are covered', async function () {
    if (!hasItcl(tclsh!)) {
      this.skip();
    }
    const program = fixture('cov/behavior/itcl.tcl');
    const result = await cover(program);
    assert.strictEqual(client.output('stdout').replace(/\r\n/g, '\n'), plainOutput(program));
    expectLines(entryOf(result, program), [10, 11, 14, 18, 23, 27, 30, 34], [], [42]);
  });

  test('a long loop runs at nearly its normal speed', async () => {
    const program = fixture('cov/loop.tcl');
    const start = Date.now();
    const e = entryOf(await cover(program), program);
    // (With one callback per command it took more than 10 s.)
    assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
    expectLines(e, [2, 3, 4, 5, 6, 8, 10], [], [7, 9]);
  });

  test('a file with a very long block is read in a time in proportion to its size', async () => {
    const program = path.join(dir, 'data.tcl');
    const rows = Array.from({ length: 16000 }, (_, i) => `    key${i} {value number ${i}}`);
    fs.writeFileSync(program, `set data {\n${rows.join('\n')}\n}\nputs [llength $data]\n`);
    const start = Date.now();
    const e = entryOf(await cover(program), program);
    // (It took 10 s when the block was checked again at each line.)
    assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
    assert.deepStrictEqual(e.executable, [1, 16003]);
  });

  test('coverage mode off: no recorded line, no file', async () => {
    const program = fixture('cov/probe.tcl');
    await client.start({ program, interpreterPath: tclsh, cwd: path.dirname(program) });
    await client.event('terminated');
    const out = client.output('stdout');
    assert.match(out, /on=0/);
    assert.deepStrictEqual([...out.matchAll(/hits=(\d+)/g)].map((m) => m[1]), ['0', '0']);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  test('coverage: true without a coverageFile is an ordinary run: nothing is recorded', async () => {
    const program = fixture('cov/probe.tcl');
    await client.start({ program, interpreterPath: tclsh, cwd: path.dirname(program), coverage: true });
    await client.event('terminated');
    assert.match(client.output('stdout'), /on=0/);
  });
});

suite('Coverage data (spec sections 2 and 3)', () => {
  test('parseCoverage adds an executed line missing from executable (executed stays a subset)', () => {
    const data = parseCoverage(JSON.stringify({ version: 1, files: { '/a.tcl': { executed: [2, 9], executable: [1, 2] } } }));
    assert.deepStrictEqual(data.files.get(path.normalize('/a.tcl')), { executed: [2, 9], executable: [1, 2, 9] });
  });

  test('parseCoverage reads several files and an empty result', () => {
    assert.strictEqual(parseCoverage('{"version":1,"files":{}}').files.size, 0);
    const data = parseCoverage(JSON.stringify({ version: 1, files: { '/a.tcl': { executed: [], executable: [1] }, '/b.tcl': { executed: [1], executable: [1] } } }));
    assert.deepStrictEqual([...data.files.keys()].sort(), [path.normalize('/a.tcl'), path.normalize('/b.tcl')]);
  });

  test('parseCoverage refuses a wrong version, a missing files object, and invalid JSON', () => {
    assert.throws(() => parseCoverage('{"version":2,"files":{}}'));
    assert.throws(() => parseCoverage('{"version":1}'));
    assert.throws(() => parseCoverage('{"version":1,"files":null}'));
    assert.throws(() => parseCoverage('not json'));
  });

  test('percent rounds to the nearest integer', () => {
    const f = (executed: number, executable: number): FileCoverageData => ({ executed: Array.from({ length: executed }, (_, i) => i + 1), executable: Array.from({ length: executable }, (_, i) => i + 1) });
    assert.strictEqual(percent(f(1, 3)), 33);
    assert.strictEqual(percent(f(2, 3)), 67);
    assert.strictEqual(percent(f(1, 8)), 13);
    assert.strictEqual(percent(f(3, 3)), 100);
    assert.strictEqual(percent(f(0, 5)), 0);
  });

  test('a file without executable line has no percentage (it is not displayed)', () => {
    assert.strictEqual(percent({ executed: [], executable: [] }), undefined);
  });

  test('missedLines: the executable lines that did not run, none when all ran', () => {
    assert.deepStrictEqual(missedLines({ executed: [1, 2], executable: [1, 2] }), []);
    assert.deepStrictEqual(missedLines({ executed: [], executable: [4, 7] }), [4, 7]);
  });
});
