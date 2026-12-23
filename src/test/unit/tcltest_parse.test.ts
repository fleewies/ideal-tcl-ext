// tcltest support without VS Code (src/tcltest/parse.ts): discovery, command line, output parser, and runs of
// a real tclsh on test/fixtures/tcltest. Complements tcltest.test.ts. Section numbers: docs/specs/tcltest-explorer.md.
import * as assert from 'assert';
import { spawnSync, SpawnSyncReturns } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveInterpreter } from '../../interpreter';
import {
  escapeGlob, findTests, globToRegExp, matchPattern, TcltestOutputParser, TestEvent, testArguments, VERBOSE_LEVELS,
} from '../../tcltest/parse';

const fixtures = path.resolve(__dirname, '..', '..', '..', 'test', 'fixtures', 'tcltest');
const tclsh = resolveInterpreter('tclsh');
/** The wrapper the extension runs test files with: UTF-8 on stdout / stderr (the Windows code page garbles accents). */
const RUNNER = path.resolve(__dirname, '..', '..', '..', 'resources', 'tcltest-runner.tcl');

/** Unix: tclsh decodes argv with the locale; Windows uses the wide command line and ignores this. */
const UTF8_ENV = { ...process.env, LC_ALL: 'C.UTF-8' };

const names = (src: string): string[] => findTests(src).map((t) => t.name);

function parseAll(output: string, chunk = output.length || 1): TestEvent[] {
  const p = new TcltestOutputParser();
  const events: TestEvent[] = [];
  for (let i = 0; i < output.length; i += chunk) {
    events.push(...p.feed(output.slice(i, i + chunk)));
  }
  events.push(...p.flush());
  return events;
}
const summary = (events: TestEvent[]): string[] => events.map((e) => `${e.kind}:${e.name}`);

suite('tcltest 1. discovery: findTests', () => {
  test('command forms: test, tcltest::test, ::tcltest::test, indented, after tabs', () => {
    assert.deepStrictEqual(names('test a 1 {} {}\n  tcltest::test b 1 {} {}\n\t::tcltest::test c 1 {} {}\n    test d 1 {} {}'),
      ['a', 'b', 'c', 'd']);
  });

  test('other commands that merely start with "test" are not tests', () => {
    assert.deepStrictEqual(names([
      'testConstraint foo 0', 'testsDirectory x', 'tests a b', 'test_helper a b', 'mytest a b', 'tcltest::testConstraint x 1',
      'puts "test a"', 'proc test {a} {}', 'test', 'test   ',
    ].join('\n')), []);
  });

  test('only at command position: a test after `;` or inside the word of another command is not found', () => {
    assert.deepStrictEqual(names('set a 1; test x {d} {} {}\nif 1 {test y {d} {} {}}'), []);
  });

  test('comments: `#` lines, indented comments and `#test` are ignored', () => {
    assert.deepStrictEqual(names('# test a {} {} {}\n   # test b {} {} {}\n#test c {} {} {}\ntest d {} {} {}'), ['d']);
  });

  test('names: bare, braced (with nested braces and spaces), quoted (with spaces)', () => {
    assert.deepStrictEqual(names('test a-1.2 {} {} {}\ntest {b c} {} {} {}\ntest {n {x} y} {} {} {}\ntest "q r" {} {} {}'),
      ['a-1.2', 'b c', 'n {x} y', 'q r']);
  });

  test('dynamic names are skipped: $var, [cmd], backslash, in bare or quoted words', () => {
    assert.deepStrictEqual(names([
      'test $n {} {} {}', 'test a-$n {} {} {}', 'test [name] {} {} {}', 'test "a $n" {} {} {}', 'test a\\ b {} {} {}',
      'test "a [x]" {} {} {}', 'test ok {} {} {}',
    ].join('\n')), ['ok']);
  });

  test('a braced name keeps `$`, `[` and backslash literally (no substitution happens inside braces)', () => {
    assert.deepStrictEqual(names('test {a $b [c] \\d} {} {} {}'), ['a $b [c] \\d']);
  });

  test('empty names are skipped', () => {
    assert.deepStrictEqual(names('test {} {} {} {}\ntest "" {} {} {}\ntest x {} {} {}'), ['x']);
  });

  test('duplicates: the first one wins, with its own range', () => {
    const found = findTests('test a {} {} {}\ntest a {\n  x\n} {} {}\ntest b {} {} {}');
    assert.deepStrictEqual(found, [{ name: 'a', line: 0, endLine: 0 }, { name: 'b', line: 4, endLine: 4 }]);
  });

  test('ranges: braces, backslash-newline, quotes spanning lines, `;` ends the command', () => {
    const src = [
      'test a {d} {', '  set x 1', '} 1', // 0-2
      'test b {d} \\', '  -body {x} \\', '  -result 1', // 3-5
      'test c "d', 'more" {x} {y}', // 6-7
      'test d {d} {x} 1; puts after', // 8
      'test e {d} -body {', 'a {', 'b', '}', '} -result 1', // 9-13
    ].join('\n');
    assert.deepStrictEqual(findTests(src), [
      { name: 'a', line: 0, endLine: 2 }, { name: 'b', line: 3, endLine: 5 }, { name: 'c', line: 6, endLine: 7 },
      { name: 'd', line: 8, endLine: 8 }, { name: 'e', line: 9, endLine: 13 },
    ]);
  });

  test('a body that contains lines starting with `test` does not produce extra tests', () => {
    const src = ['test outer {d} -body {', '  test inner {d} {} {}', '  return 1', '} -result 1', 'test next {} {} {}'].join('\n');
    assert.deepStrictEqual(names(src), ['outer', 'next']);
  });

  test('escaped braces inside a braced word do not close it', () => {
    const src = 'test a {d} -body {\n  set s \\{\n  set t \\}\n} -result 1\ntest b {} {} {}';
    assert.deepStrictEqual(findTests(src), [{ name: 'a', line: 0, endLine: 3 }, { name: 'b', line: 4, endLine: 4 }]);
  });

  test('line ends: CRLF and CR give the same lines as LF', () => {
    const lf = 'test a {d} {\n x\n} 1\ntest b {} {} {}';
    const expected = findTests(lf);
    assert.deepStrictEqual(findTests(lf.replace(/\n/g, '\r\n')), expected);
    assert.deepStrictEqual(findTests(lf.replace(/\n/g, '\r')), expected);
    assert.deepStrictEqual(expected, [{ name: 'a', line: 0, endLine: 2 }, { name: 'b', line: 3, endLine: 3 }]);
  });

  test('robustness: unterminated brace or quote, empty text, no final newline, binary noise', () => {
    assert.deepStrictEqual(findTests(''), []);
    assert.deepStrictEqual(findTests('test a {d} {\n  x\n  y'), [{ name: 'a', line: 0, endLine: 2 }]);
    assert.deepStrictEqual(findTests('test a "d\nx'), [{ name: 'a', line: 0, endLine: 1 }]);
    assert.deepStrictEqual(findTests('test a {} {} {}'), [{ name: 'a', line: 0, endLine: 0 }]);
    assert.doesNotThrow(() => findTests('test {unterminated'));
    assert.doesNotThrow(() => findTests('\u0000\u0001test a\u0000 {{{ "\\'));
  });

  test('endLine is never before line, and all tests are in file order', () => {
    const text = fs.readFileSync(path.join(fixtures, 'suite.test'), 'utf8');
    const found = findTests(text);
    let last = -1;
    for (const t of found) {
      assert.ok(t.endLine >= t.line);
      assert.ok(t.line > last);
      last = t.endLine;
    }
  });

  test('fixtures: suite.test, tests/math.tcl, slow.test, probe.test, crash.test', () => {
    const read = (f: string): string => fs.readFileSync(path.join(fixtures, f), 'utf8');
    assert.deepStrictEqual(names(read('suite.test')), [
      'double-1.1', 'double-1.2', 'string-2.1', 'list 3.1', 'lines-3.2', 'error-4.1', 'error-4.2', 'skip-5.1',
      'setup-6.1', 'glob*chars[1]', 'old-8.1',
    ]);
    assert.deepStrictEqual(names(read('tests/math.tcl')), ['math-1.1', 'math-1.2']);
    assert.deepStrictEqual(names(read('slow.test')), ['slow-1.1', 'slow-1.2']);
    assert.deepStrictEqual(names(read('probe.test')), ['probe-1.1', 'probe-1.2']);
    assert.deepStrictEqual(names(read('crash.test')), ['crash-1.1', 'crash-1.2', 'crash-1.3']);
  });
});

suite('tcltest 1. discovery: tcl.test.include globs', () => {
  const m = (glob: string, p: string): boolean => globToRegExp(glob).test(p);

  test('defaults: **/*.test and **/tests/*.tcl', () => {
    assert.ok(m('**/*.test', 'a.test') && m('**/*.test', 'x/y/z/a.test') && m('**/*.test', 'x/.hidden.test'));
    assert.ok(!m('**/*.test', 'a.testx') && !m('**/*.test', 'atest') && !m('**/*.test', 'a.test.bak'));
    assert.ok(m('**/tests/*.tcl', 'tests/a.tcl') && m('**/tests/*.tcl', 'lib/x/tests/a.tcl'));
    assert.ok(!m('**/tests/*.tcl', 'lib/tests/sub/a.tcl') && !m('**/tests/*.tcl', 'lib/mytests/a.tcl')
      && !m('**/tests/*.tcl', 'lib/tests/a.tclx'));
  });

  test('`*` does not cross `/`, `?` is one character, `{a,b}` alternatives, dots are literal', () => {
    assert.ok(m('t/*.test', 't/a.test') && !m('t/*.test', 't/u/a.test'));
    assert.ok(m('a?.test', 'ab.test') && !m('a?.test', 'a/.test') && !m('a?.test', 'a.test'));
    assert.ok(m('{unit,e2e}/*.test', 'unit/a.test') && m('{unit,e2e}/*.test', 'e2e/a.test') && !m('{unit,e2e}/*.test', 'x/a.test'));
    assert.ok(m('a.test', 'a.test') && !m('a.test', 'aXtest'));
    assert.ok(m('**/*.{test,tcl}', 'x/a.tcl') && m('**/*.{test,tcl}', 'a.test'));
  });

  test('`**` alone matches any depth; special regexp characters in a glob are literal', () => {
    assert.ok(m('src/**', 'src/a/b/c.test') && m('**', 'a/b'));
    assert.ok(m('a+b(1).test', 'a+b(1).test') && !m('a+b(1).test', 'aab1.test'));
    assert.ok(m('t[1].test', 't[1].test'));
  });
});

suite('tcltest 2. run: command line', () => {
  test('escapeGlob: backslash, *, ?, [ and ] get a backslash', () => {
    assert.strictEqual(escapeGlob('a*b?c[d]e\\f'), 'a\\*b\\?c\\[d\\]e\\\\f');
    assert.strictEqual(escapeGlob('plain-1.2'), 'plain-1.2');
  });

  test('matchPattern: plain names, list-quoting of spaces and braces (other characters: see the round trip below)', () => {
    assert.strictEqual(matchPattern(['a']), 'a');
    assert.strictEqual(matchPattern(['a', 'b-1.2']), 'a b-1.2');
    assert.strictEqual(matchPattern(['b c']), '{b c}');
    assert.strictEqual(matchPattern(['x {y} z']), '{x {y} z}');
  });

  test('testArguments: -verbose is one argument; -match only when names are given', () => {
    assert.strictEqual(VERBOSE_LEVELS, 'pass skip start error');
    assert.deepStrictEqual(testArguments(), ['-verbose', 'pass skip start error']);
    assert.deepStrictEqual(testArguments(['a', 'b c']), ['-match', 'a {b c}', '-verbose', 'pass skip start error']);
  });

  test('round trip with a real tclsh: every name, however nasty, selects itself and nothing else', function () {
    if (!tclsh) {
      this.skip();
    }
    const nasty = [
      'plain-1.1', 'a b', 'a  b', 'x[1]*', 'q?', 'back\\slash', 'brace{open', 'brace}close', '{braced}', '{unbalanced',
      'dq"uote', 'semi;colon', 'dollar$name', 'tab\tname', 'trail\\', '[bracket]', '*', '?', 'ünïcode', '#hash', 'a\\ b',
    ];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcltest-rt-'));
    try {
      const script = path.join(dir, 'match.tcl');
      fs.writeFileSync(script, [
        'set pattern [lindex $argv 0]',
        'set hits {}',
        'foreach n [lrange $argv 1 end] {',
        '  set ok 0',
        '  foreach p $pattern { if {[string match $p $n]} { set ok 1 } }',
        '  if {$ok} { lappend hits $n }',
        '}',
        'puts [join $hits |]',
      ].join('\n'));
      for (const name of nasty) {
        const r: SpawnSyncReturns<string> = spawnSync(tclsh as string, [RUNNER, script, matchPattern([name]), ...nasty], { encoding: 'utf8', env: UTF8_ENV });
        assert.strictEqual(r.status, 0, `${name}: ${r.stderr}`);
        assert.strictEqual(r.stdout.trim(), name, `pattern ${matchPattern([name])} for ${JSON.stringify(name)}`);
      }
      const both = spawnSync(tclsh as string, [RUNNER, script, matchPattern(['a b', 'x[1]*']), ...nasty], { encoding: 'utf8', env: UTF8_ENV });
      assert.strictEqual(both.stdout.trim(), 'a b|x[1]*');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

suite('tcltest 2. run: output parser', () => {
  const FAIL = [
    '---- t-2 start', '', '', '==== t-2 desc FAILED', '---- Result was:', '2',
    '---- Result should have been (exact matching):', '3', '==== t-2 FAILED', '',
  ];

  test('events of each kind, in order, with their payloads', () => {
    const ev = parseAll(['---- a start', '++++ a PASSED', ...FAIL, '++++ s SKIPPED: needsX', ''].join('\n'));
    assert.deepStrictEqual(summary(ev), ['start:a', 'passed:a', 'start:t-2', 'failed:t-2', 'skipped:s']);
    assert.deepStrictEqual(ev[4], { kind: 'skipped', name: 's', reason: 'needsX' });
    const f = ev[3];
    assert.ok(f.kind === 'failed');
    assert.deepStrictEqual([f.expected, f.actual, f.match, f.error], ['3', '2', 'exact', false]);
  });

  const MIXED = [
    '---- a start', '++++ a PASSED', ...FAIL, '---- t 4 start', '', '==== t 4 e FAILED',
    '---- Test generated error; Return code was: 1', '---- errorInfo: boom', '==== t 4 FAILED', '',
    '++++ s SKIPPED: c', '',
  ];

  test('the result is the same for any chunking of LF output, down to one character at a time', () => {
    const text = MIXED.join('\n');
    const whole = parseAll(text);
    assert.strictEqual(whole.length, 7);
    for (const size of [1, 2, 3, 5, 8, 13, 100]) {
      assert.deepStrictEqual(parseAll(text, size), whole, `chunk ${size}`);
    }
  });

  test('CRLF output gives the same events as LF output when each chunk ends on a line end', () => {
    const lf = parseAll(MIXED.join('\n'));
    const crlf = MIXED.join('\r\n');
    assert.deepStrictEqual(parseAll(crlf), lf);
    const p = new TcltestOutputParser();
    const events: TestEvent[] = [];
    for (const line of crlf.split(/(?<=\r\n)/)) {
      events.push(...p.feed(line));
    }
    events.push(...p.flush());
    assert.deepStrictEqual(events, lf);
  });

  test('a CRLF cut between CR and LF by the chunking is still one line end (any chunk size)', () => {
    const lf = parseAll(MIXED.join('\n'));
    const crlf = MIXED.join('\r\n');
    for (const size of [1, 2, 3, 5, 8, 13, 100]) {
      assert.deepStrictEqual(parseAll(crlf, size), lf, `chunk ${size}`);
    }
  });

  test('a last line without a newline is delivered by flush()', () => {
    const p = new TcltestOutputParser();
    assert.deepStrictEqual(p.feed('---- a start\n++++ a PASSED'), [{ kind: 'start', name: 'a' }]);
    assert.deepStrictEqual(p.flush(), [{ kind: 'passed', name: 'a' }]);
    assert.deepStrictEqual(p.flush(), []);
  });

  test('match modes: glob and regexp are reported', () => {
    for (const mode of ['glob', 'regexp']) {
      const ev = parseAll(['---- a start', '==== a d FAILED', '---- Result was:', 'x', `---- Result should have been (${mode} matching):`,
        'y*', '==== a FAILED', ''].join('\n'));
      const f = ev[1];
      assert.ok(f.kind === 'failed');
      assert.strictEqual(f.match, mode);
      assert.strictEqual(f.expected, 'y*');
    }
  });

  test('multi-line, empty and indented values', () => {
    const ev = parseAll(['---- a start', '==== a d FAILED', '---- Result was:', 'l1', '', '  l3', '---- Result should have been (exact matching):',
      'l1', '  l2', '==== a FAILED', '', '---- b start', '==== b d FAILED', '---- Result was:', '---- Result should have been (exact matching):',
      'something', '==== b FAILED', ''].join('\n'));
    const a = ev[1];
    assert.ok(a.kind === 'failed');
    assert.strictEqual(a.actual, 'l1\n\n  l3');
    assert.strictEqual(a.expected, 'l1\n  l2');
    const b = ev[3];
    assert.ok(b.kind === 'failed');
    assert.strictEqual(b.actual, '');
    assert.strictEqual(b.expected, 'something');
  });

  test('errors: return code, errorInfo; no expected / actual', () => {
    const ev = parseAll(['---- e start', '', '==== e desc FAILED', '---- Test generated error; Return code was: 1',
      '---- Return code should have been one of: 0 2', '---- errorInfo: boom', '    while executing', '"error boom"',
      '---- errorCode: NONE', '==== e FAILED', ''].join('\n'));
    const f = ev[1];
    assert.ok(f.kind === 'failed' && f.error);
    assert.strictEqual(f.expected, undefined);
    assert.strictEqual(f.actual, undefined);
    assert.ok(f.details.includes('errorInfo: boom') && f.details.includes('while executing') && f.details.includes('errorCode: NONE'));
  });

  test('a wrong return code reported with the result block is a failure with values, not an error', () => {
    const ev = parseAll(['---- r start', '==== r d FAILED', '---- Result was:', '1', '---- Result should have been (exact matching):', '1',
      '---- Return code was: 2', '---- Return code should have been one of: 0', '==== r FAILED', ''].join('\n'));
    const f = ev[1];
    assert.ok(f.kind === 'failed');
    assert.strictEqual(f.error, false);
    assert.strictEqual(f.expected, '1');
  });

  test('names: spaces, glob characters, a name that is a prefix of another, a description containing FAILED', () => {
    const ev = parseAll(['---- a start', '++++ a PASSED', '---- a b start', '==== a b FAILED case FAILED', '---- Result was:', '1',
      '---- Result should have been (exact matching):', '2', '==== a b FAILED', '', '++++ x*[1] PASSED', ''].join('\n'));
    assert.deepStrictEqual(summary(ev), ['start:a', 'passed:a', 'start:a b', 'failed:a b', 'passed:x*[1]']);
  });

  test('noise is ignored: program output, summary lines, blank lines, a stray FAILED line without a start', () => {
    const ev = parseAll(['hello from the script', 'suite.test: Total 1 Passed 1 Skipped 0 Failed 0', '', '==== ghost FAILED', '++++ not a status',
      '---- a start', 'printed by the test body', '++++ a PASSED', 'Sourced 1 Test Files.', ''].join('\n'));
    assert.deepStrictEqual(summary(ev), ['start:a', 'passed:a']);
  });

  test('output of the program between a start line and its failure block is not part of the details', () => {
    const ev = parseAll(['---- a start', 'a stray line', '==== a d FAILED', '---- Result was:', '1',
      '---- Result should have been (exact matching):', '2', '==== a FAILED', ''].join('\n'));
    const f = ev[1];
    assert.ok(f.kind === 'failed');
    assert.strictEqual(f.actual, '1');
    assert.ok(!f.details.includes('a stray line'));
  });

  test('a process that dies inside a failure block yields a start but no result', () => {
    const ev = parseAll(['---- a start', '==== a d FAILED', '---- Result was:', '1'].join('\n'));
    assert.deepStrictEqual(summary(ev), ['start:a']);
  });
});

suite('tcltest 2. run: real tclsh on the fixtures', function () {
  this.timeout(60000);

  suiteSetup(function () {
    if (!tclsh) {
      this.skip();
    }
  });

  function run(file: string, matchNames?: string[]): { events: TestEvent[]; status: number | null; raw: string } {
    const r = spawnSync(tclsh as string, [RUNNER, path.join(fixtures, file), ...testArguments(matchNames)], {
      cwd: path.dirname(path.join(fixtures, file)), encoding: 'utf8',
    });
    const raw = r.stdout + r.stderr;
    return { events: parseAll(raw).filter((e) => e.kind !== 'start'), status: r.status, raw };
  }

  test('suite.test: pass, fail with diff, glob match, errors, skip, setup / cleanup, old form, loop tests', () => {
    const { events } = run('suite.test');
    const byName = new Map<string, TestEvent[]>();
    for (const e of events) {
      byName.set(e.name, [...(byName.get(e.name) ?? []), e]);
    }
    const kind = (n: string): string[] => (byName.get(n) ?? []).map((e) => e.kind);
    assert.deepStrictEqual(kind('double-1.1'), ['passed', 'passed'], 'the duplicate runs too: both results are reported');
    assert.deepStrictEqual(kind('double-1.2'), ['failed']);
    assert.deepStrictEqual(kind('string-2.1'), ['passed']);
    assert.deepStrictEqual(kind('list 3.1'), ['passed']);
    assert.deepStrictEqual(kind('lines-3.2'), ['failed']);
    assert.deepStrictEqual(kind('error-4.1'), ['failed']);
    assert.deepStrictEqual(kind('error-4.2'), ['passed']);
    assert.deepStrictEqual(kind('skip-5.1'), ['skipped']);
    assert.deepStrictEqual(kind('setup-6.1'), ['passed']);
    assert.deepStrictEqual(kind('glob*chars[1]'), ['passed']);
    assert.deepStrictEqual(kind('old-8.1'), ['passed']);
    assert.deepStrictEqual(kind('dynamic-1'), ['passed'], 'loop tests are run (but not discovered)');

    const diff = byName.get('double-1.2')![0];
    assert.ok(diff.kind === 'failed' && diff.expected === '9' && diff.actual === '8' && diff.match === 'exact' && !diff.error);
    const multi = byName.get('lines-3.2')![0];
    assert.ok(multi.kind === 'failed' && multi.actual === 'alpha\nbeta' && multi.expected === 'alpha\nbeta\ngamma');
    const err = byName.get('error-4.1')![0];
    assert.ok(err.kind === 'failed' && err.error && err.details.includes('errorInfo: boom'));
    const skip = byName.get('skip-5.1')![0];
    assert.ok(skip.kind === 'skipped' && skip.reason === 'needsMainframe');
  });

  test('every discovered test of every fixture is reported by a real run (names agree with findTests)', () => {
    for (const f of ['suite.test', 'tests/math.tcl', 'probe.test']) {
      const found = findTests(fs.readFileSync(path.join(fixtures, f), 'utf8')).map((t) => t.name);
      const reported = new Set(run(f).events.map((e) => e.name));
      for (const n of found) {
        assert.ok(reported.has(n), `${f}: ${n} was discovered but never reported`);
      }
    }
  });

  test('-match selects exactly the requested names (spaces, glob characters, several at once)', () => {
    const only = (names: string[]): string[] => run('suite.test', names).events.map((e) => `${e.kind}:${e.name}`);
    assert.deepStrictEqual(only(['list 3.1']), ['passed:list 3.1']);
    assert.deepStrictEqual(only(['glob*chars[1]']), ['passed:glob*chars[1]']);
    assert.deepStrictEqual(only(['list 3.1', 'double-1.2', 'skip-5.1']),
      ['failed:double-1.2', 'passed:list 3.1', 'skipped:skip-5.1']);
    assert.deepStrictEqual(only(['no-such-test']), [], 'a -match that selects nothing is not an error');
  });

  test('the output of a real run, converted to Windows line ends, gives the same events for any chunking', () => {
    const { raw, events } = run('suite.test');
    const crlf = raw.replace(/\r?\n/g, '\r\n');
    for (const size of [1, 7, 64, 4096]) {
      assert.deepStrictEqual(parseAll(crlf, size).filter((e) => e.kind !== 'start'), events, `chunk ${size}`);
    }
  });

  test('math.tcl: an expected error code is a pass', () => {
    assert.deepStrictEqual(run('tests/math.tcl').events.map((e) => `${e.kind}:${e.name}`), ['passed:math-1.1', 'passed:math-1.2']);
  });

  test('the tcltest summary and other output do not disturb the events', () => {
    const r = run('suite.test');
    assert.match(r.raw, /Total\s+14\s+Passed\s+10\s+Skipped\s+1\s+Failed\s+3\r?\n/);
  });

  test('crash.test: results before the exit are reported, nothing after it', () => {
    const r = run('crash.test');
    assert.deepStrictEqual(r.events.map((e) => `${e.kind}:${e.name}`), ['passed:crash-1.1']);
    assert.strictEqual(r.status, 3);
  });
});
