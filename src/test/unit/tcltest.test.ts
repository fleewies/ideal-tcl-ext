import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveInterpreter } from '../../interpreter';
import {
  findTests, globToRegExp, matchPattern, TcltestOutputParser, TestEvent, testArguments,
} from '../../tcltest/parse';

suite('tcltest discovery', () => {
  test('old form, option form, names and ranges', () => {
    const src = [
      'package require tcltest',
      '# test commented 1 {} {} {}',
      'test a-1 {old form} {',
      '  set x 1',
      '} 1',
      'tcltest::test {b 2} "quoted" -body {',
      '  expr 1',
      '} -result 1',
      'test $dyn {dynamic} {} {}',
      'test a-1 {duplicate} {} {}',
      '::tcltest::test c-3 {one line} -setup {x} -constraints foo -body {y} -result 1',
    ].join('\n');
    assert.deepStrictEqual(findTests(src), [
      { name: 'a-1', line: 2, endLine: 4 },
      { name: 'b 2', line: 5, endLine: 7 },
      { name: 'c-3', line: 10, endLine: 10 },
    ]);
  });
});

suite('tcltest command line and output', () => {
  test('-match escapes globs and quotes list elements', () => {
    assert.strictEqual(matchPattern(['a-1', 'b 2', 'x[1]*']), 'a-1 {b 2} {x\\[1\\]\\*}');
    assert.deepStrictEqual(testArguments(), ['-verbose', 'pass skip start error']);
    assert.deepStrictEqual(testArguments(['t']), ['-match', 't', '-verbose', 'pass skip start error']);
  });

  test('globs of tcl.test.include', () => {
    assert.ok(globToRegExp('**/*.test').test('a.test'));
    assert.ok(globToRegExp('**/*.test').test('x/y/a.test'));
    assert.ok(globToRegExp('**/tests/*.tcl').test('lib/tests/a.tcl'));
    assert.ok(!globToRegExp('**/tests/*.tcl').test('lib/tests/sub/a.tcl'));
  });

  test('parser handles chunks, failures, errors and skips', () => {
    const out = [
      '---- t-1 start', '++++ t-1 PASSED',
      '---- t-2 start', '', '', '==== t-2 desc FAILED',
      '---- Result was:', '2', '---- Result should have been (exact matching):', '3', '==== t-2 FAILED', '',
      '++++ t-3 SKIPPED: foo',
      '---- t 4 start', '', '==== t 4 e FAILED', '---- Test generated error; Return code was: 1', '---- errorInfo: boom',
      '==== t 4 FAILED', '',
    ].join('\r\n');
    const p = new TcltestOutputParser();
    const events: TestEvent[] = [];
    for (let i = 0; i < out.length; i += 7) {
      events.push(...p.feed(out.slice(i, i + 7)));
    }
    events.push(...p.flush());
    assert.deepStrictEqual(events.map((e) => `${e.kind}:${e.name}`), [
      'start:t-1', 'passed:t-1', 'start:t-2', 'failed:t-2', 'skipped:t-3', 'start:t 4', 'failed:t 4',
    ]);
    const f = events[3];
    assert.ok(f.kind === 'failed' && f.expected === '3' && f.actual === '2' && f.match === 'exact' && !f.error);
    const e = events[6];
    assert.ok(e.kind === 'failed' && e.error && e.expected === undefined && e.details.includes('boom'));
  });

  test('real tclsh output', function () {
    const tclsh = resolveInterpreter('tclsh');
    if (!tclsh) {
      this.skip();
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcltest-'));
    const file = path.join(dir, 'a.test');
    fs.writeFileSync(file, [
      'package require tcltest', 'namespace import ::tcltest::*', 'testConstraint foo 0',
      'test t-1 {ok} -body {expr {1+1}} -result 2',
      'test t-2 {bad} -body {expr {1+1}} -result 3',
      'test t-3 {skip} -constraints foo -body {expr 1} -result 1',
      'test {t 4} {err} -body {error boom} -result 1',
      'test t-5 {old} {set x 1} 1',
      'cleanupTests',
    ].join('\n'));
    try {
      const run = (names?: string[]): TestEvent[] => {
        const r = spawnSync(tclsh as string, [file, ...testArguments(names)], { cwd: dir, encoding: 'utf8' });
        const p = new TcltestOutputParser();
        return [...p.feed(r.stdout + r.stderr), ...p.flush()].filter((e) => e.kind !== 'start');
      };
      assert.deepStrictEqual(run().map((e) => `${e.kind}:${e.name}`),
        ['passed:t-1', 'failed:t-2', 'skipped:t-3', 'failed:t 4', 'passed:t-5']);
      assert.deepStrictEqual(run(['t 4', 't-1']).map((e) => `${e.kind}:${e.name}`), ['passed:t-1', 'failed:t 4']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runner script: the file sees argv0 / argv as with a direct run, output is UTF-8', function () {
    const tclsh = resolveInterpreter('tclsh');
    if (!tclsh) {
      this.skip();
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcltest-'));
    const file = path.join(dir, 'r.test');
    fs.writeFileSync(file, 'puts [list $argc $argv [file tail $argv0] [file tail [info script]]]\nputs "caf\u00e9"\n');
    try {
      const runner = path.join(__dirname, '..', '..', '..', 'resources', 'tcltest-runner.tcl');
      const r = spawnSync(tclsh as string, [runner, file, '-match', 'a b'], { cwd: dir });
      assert.strictEqual(r.status, 0, String(r.stderr));
      assert.strictEqual(r.stdout.toString('utf8').replace(/\r/g, ''), '2 {-match {a b}} r.test r.test\ncaf\u00e9\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
