// Coverage of the small pure helpers that the bigger suites only reach
// indirectly: interpreter lookup on Linux / macOS, inline value scopes,
// breakpoint hit counts, Variables view values, the SQLite panel page.
import * as assert from 'assert';
import { candidateNames, evalTcl, isSupportedVersion, resolveInterpreter, wellKnownDirs } from '../../interpreter';
import { procRanges, scopeLines } from '../../debugger/inlineScan';
import { displayValue, EXCEPTION_FILTERS, parseHitCondition, TK_BUSY, varReference } from '../../debugger/session';
import { tclList, tclQuote } from '../../debugger/agent';
import { firstStatement } from '../../sqlite/extract';
import { pageHtml, PANEL_VIEW_TYPE, panelTitle } from '../../sqlite/panel';

suite('interpreter resolution (Linux, macOS)', () => {
  test('candidates try the 8.6 name first, without .exe', () => {
    assert.deepStrictEqual(candidateNames('tclsh', 'linux'), ['tclsh8.6', 'tclsh']);
    assert.deepStrictEqual(candidateNames('wish', 'darwin'), ['wish8.6', 'wish']);
    assert.deepStrictEqual(candidateNames('wish', 'win32'), ['wish86t.exe', 'wish86.exe', 'wish.exe']);
  });

  test('well-known dirs: /usr/local/bin, /usr/bin and Homebrew', () => {
    assert.deepStrictEqual(wellKnownDirs('linux', {}), ['/usr/local/bin', '/usr/bin', '/opt/homebrew/bin']);
    assert.deepStrictEqual(wellKnownDirs('darwin', {}), wellKnownDirs('linux', {}));
  });

  test('Windows well-known dirs: C:\\Tcl, every Program Files and the per-user install, no duplicates', () => {
    const dirs = wellKnownDirs('win32', {
      ProgramFiles: 'C:\\Program Files',
      ProgramW6432: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    });
    assert.deepStrictEqual(dirs, [
      'C:\\Tcl\\bin',
      'C:\\Program Files\\Tcl\\bin',
      'C:\\Program Files (x86)\\Tcl\\bin',
      'C:\\Users\\u\\AppData\\Local\\Apps\\Tcl86\\bin',
    ]);
  });

  test('PATH is split on ":" and tclsh8.6 wins over tclsh', () => {
    const files = new Set(['/opt/tcl/bin/tclsh', '/opt/tcl/bin/tclsh8.6', '/usr/bin/tclsh']);
    const found = resolveInterpreter('tclsh', { platform: 'linux', env: { PATH: '/opt/tcl/bin:/usr/bin' }, isFile: (p) => files.has(p) });
    assert.strictEqual(found, '/opt/tcl/bin/tclsh8.6');
  });

  test('falls back to /usr/bin when PATH is empty', () => {
    const found = resolveInterpreter('wish', { platform: 'darwin', env: {}, isFile: (p) => p === '/usr/bin/wish' });
    assert.strictEqual(found, '/usr/bin/wish');
  });

  test('a configured relative path with a slash is used as is, a blank one means auto-detect', () => {
    assert.strictEqual(resolveInterpreter('tclsh', { platform: 'linux', env: {}, configured: 'bin/tclsh', isFile: () => true }), 'bin/tclsh');
    assert.strictEqual(
      resolveInterpreter('tclsh', { platform: 'linux', env: { PATH: '/x' }, configured: '   ', isFile: (p) => p === '/x/tclsh' }),
      '/x/tclsh',
    );
  });

  test('a configured bare name that is not on PATH is not found (no well-known dirs)', () => {
    assert.strictEqual(
      resolveInterpreter('tclsh', { platform: 'linux', env: { PATH: '/x' }, configured: 'mytclsh', isFile: (p) => p === '/usr/bin/mytclsh' }),
      undefined,
    );
  });

  test('version check: patch levels that only look like 8.6 are refused', () => {
    assert.ok(isSupportedVersion('8.6.16'));
    assert.ok(!isSupportedVersion('8.60'));
    assert.ok(!isSupportedVersion('18.6.1'));
    assert.ok(!isSupportedVersion(''));
  });

  test('evalTcl reports a missing interpreter', async () => {
    await assert.rejects(evalTcl('/no/such/dir/tclsh-missing', 'puts 1', 2000), /tclsh-missing failed/);
  });
});

suite('Inline values: proc ranges and scopes', () => {
  const lines = [
    'set g 1',                        // 0
    'proc p {a {b 2}} {',             // 1
    '    set x {a}',                  // 2
    '    if {$a} {',                  // 3
    '        set y \\}',              // 4: escaped brace does not close
    '    }',                          // 5
    '}',                              // 6
    'oo::class create C {',           // 7
    '    method m {} {',              // 8
    '        set z 1',                // 9
    '    }',                          // 10
    '    constructor {} {',           // 11
    '    }',                          // 12
    '}',                              // 13
    'puts $g',                        // 14
  ];

  test('procs, methods and constructors: header to closing brace, escaped braces ignored', () => {
    assert.deepStrictEqual(procRanges(lines), [{ start: 1, end: 6 }, { start: 8, end: 10 }, { start: 11, end: 12 }]);
  });

  test('a header whose body opens on another line is not a range', () => {
    assert.deepStrictEqual(procRanges(['proc p {} \\', '{', '}']), []);
  });

  test('a body never closed runs to the end of the file', () => {
    assert.deepStrictEqual(procRanges(['proc p {} {', '  set a 1']), [{ start: 0, end: 1 }]);
  });

  test('stopped in a method: its lines; at top level: outside every body', () => {
    assert.deepStrictEqual(scopeLines(lines, 9), [8, 9]);
    const top = scopeLines(lines, 14);
    assert.ok(top.includes(0) && top.includes(14) && top.includes(7), top.join(','));
    assert.ok(!top.some((l) => (l >= 2 && l <= 5) || l === 9), top.join(','));
  });
});

suite('Debugger helpers', () => {
  test('hit counts: plain number means ==, operators, blanks and invalid ones', () => {
    assert.deepStrictEqual(parseHitCondition(undefined), { op: '', count: 0 });
    assert.deepStrictEqual(parseHitCondition('  '), { op: '', count: 0 });
    assert.deepStrictEqual(parseHitCondition('5'), { op: '==', count: 5 });
    assert.deepStrictEqual(parseHitCondition('= 5'), { op: '==', count: 5 });
    assert.deepStrictEqual(parseHitCondition('==5'), { op: '==', count: 5 });
    for (const op of ['>=', '>', '<=', '<', '%']) {
      assert.deepStrictEqual(parseHitCondition(` ${op} 3 `), { op, count: 3 });
    }
    for (const bad of ['% 0', 'abc', '>= x', '-1', '2.5', '!= 3']) {
      assert.strictEqual(parseHitCondition(bad), undefined, bad);
    }
  });

  test('Variables view: lists and dicts show their size, long values are cut at 200 characters', () => {
    assert.strictEqual(displayValue({ name: 's', value: 'abc', kind: 'scalar', size: 0 }), 'abc');
    assert.strictEqual(displayValue({ name: 'a', value: '3 elements', kind: 'array', size: 3 }), '3 elements');
    assert.strictEqual(displayValue({ name: 'd', value: 'a 1 b 2', kind: 'dict', size: 2 }), 'dict(2) a 1 b 2');
    assert.strictEqual(displayValue({ name: 'l', value: '1 2 3', kind: 'list', size: 3 }), 'list(3) 1 2 3');
    const long = 'x'.repeat(250);
    assert.strictEqual(displayValue({ name: 'l', value: long, kind: 'list', size: 1 }), `list(1) ${'x'.repeat(200)}…`);
    assert.strictEqual(displayValue({ name: 's', value: long, kind: 'scalar', size: 0 }), long);
  });

  test('variable references: $name when Tcl can parse it, [set {…}] otherwise', () => {
    assert.strictEqual(varReference('x'), '$x');
    assert.strictEqual(varReference('::ns::x'), '$::ns::x');
    assert.strictEqual(varReference('arr(key.1)'), '$arr(key.1)');
    assert.strictEqual(varReference('odd name'), '[set odd\\ name]');
    assert.strictEqual(varReference('arr(two words)'), '[set arr(two\\ words)]');
    assert.strictEqual(varReference('1abc'), '[set 1abc]');
  });

  test('error filters: Uncaught Errors on by default, All Errors off', () => {
    assert.deepStrictEqual(EXCEPTION_FILTERS.map((f) => [f.filter, f.label, f.default]),
      [['uncaught', 'Uncaught Errors', true], ['raised', 'All Errors', false]]);
    assert.ok(TK_BUSY.includes('event loop'));
  });

  test('Tcl quoting: empty words, booleans, a leading #, control characters and nested lists', () => {
    assert.strictEqual(tclQuote(''), '{}');
    assert.strictEqual(tclList([]), '');
    assert.strictEqual(tclList(['a', 1, true, false]), 'a 1 1 0');
    assert.strictEqual(tclList([['b c', []]]), 'b\\\\\\ c\\ \\{\\}');
    assert.strictEqual(tclQuote('#x'), '\\#x');
    assert.strictEqual(tclQuote('a\tb\nc'), 'a\\tb\\nc');
  });
});

suite('SQLite panel', () => {
  test('first statement: up to the first ; outside strings and comments', () => {
    assert.strictEqual(firstStatement('SELECT 1; SELECT 2').trim(), 'SELECT 1');
    assert.strictEqual(firstStatement("SELECT ';' AS a; DELETE FROM t").trim(), "SELECT ';' AS a");
    assert.strictEqual(firstStatement('SELECT "a;b" FROM t -- ; here\n; x').trim(), 'SELECT "a;b" FROM t -- ; here');
    assert.strictEqual(firstStatement('SELECT 1').trim(), 'SELECT 1');
  });

  test('panel title: one line, at most 30 characters of SQL', () => {
    assert.strictEqual(panelTitle('  SELECT *\n   FROM users  '), 'SQL: SELECT * FROM users');
    assert.strictEqual(panelTitle(`SELECT ${'c, '.repeat(30)}`).length, 'SQL: '.length + 30);
    assert.strictEqual(PANEL_VIEW_TYPE, 'tcl.sqliteQuery');
  });

  test('page: strict CSP with a fresh nonce, the state as inert JSON that cannot close the script', () => {
    const init = { database: 'a.db', params: [], subs: [], mode: 'readonly' as const, sql: 'SELECT \'</script><b>\'' };
    const html = pageHtml(init, 'vscode-resource: "x"');
    const nonce = /'nonce-([^']+)'/.exec(html)?.[1];
    assert.ok(nonce, 'no nonce');
    assert.ok(html.includes(`default-src 'none'`));
    assert.ok(html.includes(`<script nonce="${nonce}">`));
    assert.ok(html.includes(`<style nonce="${nonce}">`));
    assert.ok(html.includes('vscode-resource: &quot;x&quot;'), 'CSP source not escaped');
    const data = /<script id="init" type="application\/json">([\s\S]*?)<\/script>/.exec(html)?.[1];
    assert.ok(data, 'no state');
    assert.ok(!data.includes('</script>'));
    assert.deepStrictEqual(JSON.parse(data), init);
    assert.notStrictEqual(/'nonce-([^']+)'/.exec(pageHtml(init, 'x'))?.[1], nonce, 'nonce reused');
  });
});
