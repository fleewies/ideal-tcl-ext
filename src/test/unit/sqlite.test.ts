import * as assert from 'assert';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveInterpreter } from '../../interpreter';
import { analyzeSql, buildSql, findQueries, hasTransactionControl, SqlQuery } from '../../sqlite/extract';
import { RunParam, RunRequest, RunResult, runQuery } from '../../sqlite/runner';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const runnerPath = path.join(repoRoot, 'resources', 'sqlite-runner.tcl');
const fixtures = path.join(repoRoot, 'test', 'fixtures', 'sqlite');

/** Offset of `needle` in `text` (from `from`), failing when absent. */
function at(text: string, needle: string, from = 0): number {
  const i = text.indexOf(needle, from);
  assert.ok(i >= 0, `"${needle}" not found in test text`);
  return i;
}

/** Drops keys whose value is undefined, so an explicit `viaVariable: undefined` equals a missing key. */
function norm(q: SqlQuery): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/** The expected query whose handle starts at `handleAt` and whose SQL is the first `sql` at or after `sqlFrom`. */
function expected(
  text: string,
  handle: string,
  method: SqlQuery['method'],
  quoting: SqlQuery['quoting'],
  handleAt: number,
  sql: string,
  sqlFrom = handleAt,
  viaVariable?: string,
): Record<string, unknown> {
  assert.strictEqual(text.slice(handleAt, handleAt + handle.length), handle, 'test bug: handle not at handleAt');
  const sqlStart = at(text, sql, sqlFrom);
  const q: Record<string, unknown> = { handle, method, quoting, start: handleAt, sql, sqlStart, sqlEnd: sqlStart + sql.length };
  if (viaVariable !== undefined) {
    q.viaVariable = viaVariable;
  }
  return q;
}

const found = (text: string): Array<Record<string, unknown>> => findQueries(text).map(norm);
const handles = (text: string): string[] => findQueries(text).map((q) => q.handle);

suite('SQLite: findQueries', () => {
  test('a braced db eval at the start of the text, exact offsets', () => {
    const text = 'db eval {SELECT * FROM users}\n';
    assert.deepStrictEqual(found(text), [expected(text, 'db', 'eval', 'braced', 0, 'SELECT * FROM users')]);
  });

  test('the methods: eval, onecolumn, exists, query, query1', () => {
    const text = 'db eval {SELECT 1}\ndb onecolumn {SELECT 2}\ndb exists {SELECT 3}\n$mDb query {SELECT 4}\ndb query1 "SELECT 5"\n';
    assert.deepStrictEqual(found(text), [
      expected(text, 'db', 'eval', 'braced', 0, 'SELECT 1'),
      expected(text, 'db', 'onecolumn', 'braced', at(text, 'db onecolumn'), 'SELECT 2'),
      expected(text, 'db', 'exists', 'braced', at(text, 'db exists'), 'SELECT 3'),
      expected(text, '$mDb', 'query', 'braced', at(text, '$mDb query'), 'SELECT 4'),
      expected(text, 'db', 'query1', 'quoted', at(text, 'db query1'), 'SELECT 5'),
    ]);
  });

  test('query and query1 accept options before the SQL', () => {
    const text = 'db query -withoutnulls {SELECT 1}\nset x [db query1 -x {SELECT 2}]\n';
    assert.deepStrictEqual(found(text).map((q) => [q.method, q.sql]), [['query', 'SELECT 1'], ['query1', 'SELECT 2']]);
  });

  test('other methods are not queries', () => {
    const text = [
      'db close',
      'db transaction {SELECT 1}',
      'db function f {SELECT 1}',
      'db queryx {SELECT 1}',
      'db query2 {SELECT 1}',
      'db timeout 2000',
      'db changes',
      '',
    ].join('\n');
    assert.deepStrictEqual(found(text), []);
  });

  test('handles accepted by the name rule', () => {
    const names = ['db', 'db2', 'db_main', 'dbConn', 'user_db', 'userdb', 'mDb', 'userDb', 'DB', 'myDB'];
    for (const name of names) {
      const text = `${name} eval {SELECT 1}\n`;
      assert.deepStrictEqual(found(text), [expected(text, name, 'eval', 'braced', 0, 'SELECT 1')], name);
    }
  });

  test('handles rejected by the name rule', () => {
    for (const name of ['sandbox', 'feedback', 'odbc', 'interp']) {
      assert.deepStrictEqual(found(`${name} eval {SELECT 1}\n`), [], name);
      assert.deepStrictEqual(found(`$${name} eval {SELECT 1}\n`), [], `$${name}`);
    }
  });

  test('handle written with $ and namespaces is kept as written', () => {
    for (const handle of ['$db', '$mDb', '$::app::db', '::db', 'app::db', '$app::userDb']) {
      const text = `${handle} eval {SELECT 1}\n`;
      assert.deepStrictEqual(found(text), [expected(text, handle, 'eval', 'braced', 0, 'SELECT 1')], handle);
    }
  });

  test('a name opened with sqlite3 NAME in the same file is a handle', () => {
    const text = 'sqlite3 store app.db\nstore eval {SELECT 1}\n$store onecolumn {SELECT 2}\n::store exists {SELECT 3}\n';
    assert.deepStrictEqual(found(text), [
      expected(text, 'store', 'eval', 'braced', at(text, 'store eval'), 'SELECT 1'),
      expected(text, '$store', 'onecolumn', 'braced', at(text, '$store onecolumn'), 'SELECT 2'),
      expected(text, '::store', 'exists', 'braced', at(text, '::store exists'), 'SELECT 3'),
    ]);
  });

  test('without sqlite3 NAME, a name not matching the rule is not a handle', () => {
    assert.deepStrictEqual(found('store eval {SELECT 1}\n'), []);
    assert.deepStrictEqual(found('sqlite3 other app.db\nstore eval {SELECT 1}\n'), []);
  });

  test('eval options starting with - before the SQL argument', () => {
    const text = 'db eval -withoutnulls {SELECT 1}\ndb eval -a -b {SELECT 2}\n';
    assert.deepStrictEqual(found(text), [
      expected(text, 'db', 'eval', 'braced', 0, 'SELECT 1'),
      expected(text, 'db', 'eval', 'braced', at(text, 'db eval -a'), 'SELECT 2'),
    ]);
  });

  test('a quoted SQL argument, raw text kept with its escapes', () => {
    const text = String.raw`db eval "SELECT * FROM t WHERE a = \"x\" AND b = $b"` + '\n';
    const sql = String.raw`SELECT * FROM t WHERE a = \"x\" AND b = $b`;
    assert.deepStrictEqual(found(text), [expected(text, 'db', 'eval', 'quoted', 0, sql)]);
  });

  test('a quoted SQL argument does not end at a quote inside [...]', () => {
    const text = '$mDb eval "SELECT [join $cols ","] FROM [lindex {a "b} 0] WHERE x = 1"\n';
    const sql = 'SELECT [join $cols ","] FROM [lindex {a "b} 0] WHERE x = 1';
    assert.deepStrictEqual(found(text), [expected(text, '$mDb', 'eval', 'quoted', 0, sql)]);
  });

  test('a quoted SQL argument with nested brackets', () => {
    const text = 'db eval "SELECT [f [g "x"] "]"] AS v"\n';
    const sql = 'SELECT [f [g "x"] "]"] AS v';
    assert.deepStrictEqual(found(text), [expected(text, 'db', 'eval', 'quoted', 0, sql)]);
  });

  test('braced SQL: nested braces balance, escaped braces do not count', () => {
    const text = String.raw`db eval {SELECT '{a}' , '\}' , '\{' FROM t}` + '\n';
    const sql = String.raw`SELECT '{a}' , '\}' , '\{' FROM t`;
    assert.deepStrictEqual(found(text), [expected(text, 'db', 'eval', 'braced', 0, sql)]);
  });

  test('braced SQL: a brace after an even number of backslashes counts', () => {
    const text = 'db eval {SELECT \\\\}\ndb eval {SELECT 2}\n';
    // The SQL is `SELECT \\`, closed by the brace after two backslashes.
    const sql = 'SELECT \\\\';
    assert.deepStrictEqual(found(text), [
      expected(text, 'db', 'eval', 'braced', 0, sql),
      expected(text, 'db', 'eval', 'braced', at(text, 'db eval {SELECT 2'), 'SELECT 2'),
    ]);
  });

  test('multi-line braced SQL', () => {
    const text = 'db eval {\n    SELECT id,\n           name\n    FROM users\n}\n';
    const sql = '\n    SELECT id,\n           name\n    FROM users\n';
    assert.deepStrictEqual(found(text), [expected(text, 'db', 'eval', 'braced', 0, sql, 0)]);
  });

  test('SQL through a variable: $name resolves to the last set before the call', () => {
    const text = [
      'set sql {SELECT 1}',
      'set sql "SELECT 2 WHERE a = :a"',
      'db eval $sql',
      'set sql {SELECT 3}',
      '',
    ].join('\n');
    const q = findQueries(text);
    assert.strictEqual(q.length, 1);
    assert.deepStrictEqual(norm(q[0]), expected(text, 'db', 'eval', 'quoted', at(text, 'db eval'), 'SELECT 2 WHERE a = :a', 0, 'sql'));
  });

  test('SQL through ${name}, braced set value', () => {
    const text = 'set query {SELECT name FROM users}\nset n [db onecolumn ${query}]\n';
    assert.deepStrictEqual(found(text), [
      expected(text, 'db', 'onecolumn', 'braced', at(text, 'db onecolumn'), 'SELECT name FROM users', 0, 'query'),
    ]);
  });

  test('SQL through a variable: names compared without a leading ::', () => {
    const text = 'set ::q {SELECT 7}\ndb eval $q\n';
    const q = findQueries(text);
    assert.strictEqual(q.length, 1);
    assert.strictEqual(q[0].sql, 'SELECT 7');
    assert.strictEqual(q[0].sqlStart, at(text, 'SELECT 7'));
    assert.strictEqual(q[0].sqlEnd, at(text, 'SELECT 7') + 'SELECT 7'.length);
    assert.strictEqual(q[0].start, at(text, 'db eval'));
    assert.strictEqual(q[0].quoting, 'braced');
    assert.ok(q[0].viaVariable !== undefined);
  });

  test('SQL through a variable: a set after the call or in a comment does not count', () => {
    assert.deepStrictEqual(found('db eval $sql\nset sql {SELECT 1}\n'), []);
    assert.deepStrictEqual(found('# set sql {SELECT 1}\ndb eval $sql\n'), []);
    assert.deepStrictEqual(found('db eval $nothing\n'), []);
  });

  test('a SQL argument that is neither braced, quoted nor a variable is not a query', () => {
    assert.deepStrictEqual(found('db eval [list SELECT 1]\n'), []);
    assert.deepStrictEqual(found('db eval SELECT\n'), []);
  });

  test('unterminated brace or quote: not returned, the search goes on after the handle', () => {
    const t1 = 'db eval {SELECT 1\ndb eval {SELECT 2}\n';
    assert.deepStrictEqual(found(t1), [expected(t1, 'db', 'eval', 'braced', at(t1, 'db eval {SELECT 2'), 'SELECT 2')]);
    const t2 = 'db eval "SELECT 1\ndb eval {SELECT 2}\n';
    assert.deepStrictEqual(found(t2), [expected(t2, 'db', 'eval', 'braced', at(t2, 'db eval {SELECT 2'), 'SELECT 2')]);
  });

  test('command position: start of line with blanks, after ;, [ and {', () => {
    const text = [
      '  \tdb eval {SELECT 1}',
      'set x 1; db eval {SELECT 2}',
      'set y 1;db eval {SELECT 3}',
      'set n [db onecolumn {SELECT 4}]',
      'set m [ db onecolumn {SELECT 5}]',
      'if {$x} {db eval {SELECT 6}}',
      'if {$x} { \tdb eval {SELECT 7}}',
      '',
    ].join('\n');
    const q = findQueries(text);
    assert.deepStrictEqual(q.map((x) => x.sql), ['SELECT 1', 'SELECT 2', 'SELECT 3', 'SELECT 4', 'SELECT 5', 'SELECT 6', 'SELECT 7']);
    assert.deepStrictEqual(q.map((x) => x.start), [
      at(text, 'db eval {SELECT 1'),
      at(text, 'db eval {SELECT 2'),
      at(text, 'db eval {SELECT 3'),
      at(text, 'db onecolumn {SELECT 4'),
      at(text, 'db onecolumn {SELECT 5'),
      at(text, 'db eval {SELECT 6'),
      at(text, 'db eval {SELECT 7'),
    ]);
  });

  test('not at command position: not a query', () => {
    assert.deepStrictEqual(found('puts db eval {SELECT 1}\n'), []);
    assert.deepStrictEqual(found('set x "db eval {SELECT 1}"\n'), []);
    assert.deepStrictEqual(found('list $db eval {SELECT 1}\n'), []);
  });

  test('comment lines are skipped', () => {
    const text = '# db eval {SELECT 1}\n   # db eval {SELECT 2}\n\t#db eval {SELECT 3}\ndb eval {SELECT 4}\n';
    assert.deepStrictEqual(found(text), [expected(text, 'db', 'eval', 'braced', at(text, 'db eval {SELECT 4'), 'SELECT 4')]);
  });

  test('text inside braced SQL is not searched again', () => {
    const text = "db eval {SELECT '[db eval {SELECT 2}]'\n db eval {SELECT 3}}\n";
    const q = findQueries(text);
    assert.strictEqual(q.length, 1);
    assert.strictEqual(q[0].start, 0);
    assert.strictEqual(q[0].sql, "SELECT '[db eval {SELECT 2}]'\n db eval {SELECT 3}");
  });

  test('calls in the body script of db eval ... row {...} and db transaction {...} are found', () => {
    const text = [
      'db eval {SELECT id FROM t} row {',
      '    db eval {UPDATE t SET seen = 1 WHERE id = $row(id)}',
      '}',
      'db transaction {',
      '    db eval {INSERT INTO t DEFAULT VALUES}',
      '    set n [db onecolumn {SELECT count(*) FROM t}]',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(found(text), [
      expected(text, 'db', 'eval', 'braced', 0, 'SELECT id FROM t'),
      expected(text, 'db', 'eval', 'braced', at(text, 'db eval {UPDATE'), 'UPDATE t SET seen = 1 WHERE id = $row(id)'),
      expected(text, 'db', 'eval', 'braced', at(text, 'db eval {INSERT'), 'INSERT INTO t DEFAULT VALUES'),
      expected(text, 'db', 'onecolumn', 'braced', at(text, 'db onecolumn'), 'SELECT count(*) FROM t'),
    ]);
  });

  test('calls inside a proc body and inside [...] are found, in document order', () => {
    const text = [
      'proc users {db} {',
      '    return [$db eval {SELECT name FROM users}]',
      '}',
      'proc count {} {',
      '    return [::app::db onecolumn {SELECT count(*) FROM users}]',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(found(text), [
      expected(text, '$db', 'eval', 'braced', at(text, '$db eval'), 'SELECT name FROM users'),
      expected(text, '::app::db', 'onecolumn', 'braced', at(text, '::app::db'), 'SELECT count(*) FROM users'),
    ]);
  });

  test('offsets are UTF-16 code units (non-ASCII text before the query)', () => {
    const text = '# Zoë 😀 日本語\nset s "é"; db eval {SELECT \'😀\' AS e, :ü}\n';
    assert.deepStrictEqual(found(text), [
      expected(text, 'db', 'eval', 'braced', at(text, 'db eval'), "SELECT '😀' AS e, :ü"),
    ]);
  });

  test('CRLF line endings', () => {
    const text = '# comment db eval {SELECT 0}\r\ndb eval {SELECT 1}\r\n  db onecolumn {SELECT 2}\r\n';
    assert.deepStrictEqual(found(text), [
      expected(text, 'db', 'eval', 'braced', at(text, 'db eval {SELECT 1'), 'SELECT 1'),
      expected(text, 'db', 'onecolumn', 'braced', at(text, 'db onecolumn'), 'SELECT 2'),
    ]);
  });

  test('the fixture file: one query per expected call', () => {
    const text = fs.readFileSync(path.join(fixtures, 'queries.tcl'), 'utf8');
    const markers = [
      'store eval {SELECT id, name FROM users ORDER BY id}',
      'store eval {SELECT name, age FROM users WHERE id = :id}',
      'store onecolumn {SELECT count(*)',
      '$mDb eval "SELECT [join $cols ,]',
      'store eval $sql',
      'store eval {INSERT INTO users',
      'store exists {SELECT 1',
      'store eval {SELECT id AS uid',
    ];
    const q = findQueries(text);
    assert.deepStrictEqual(q.map((x) => x.start), markers.map((m) => at(text, m)));
    assert.deepStrictEqual(q.map((x) => x.method), ['eval', 'eval', 'onecolumn', 'eval', 'eval', 'eval', 'exists', 'eval']);
    assert.strictEqual(q[3].quoting, 'quoted');
    assert.strictEqual(q[3].sql, 'SELECT [join $cols ,] FROM $table ORDER BY id');
    assert.strictEqual(q[4].viaVariable, 'sql');
    assert.strictEqual(q[4].sql, 'SELECT name FROM users WHERE note IS NULL ORDER BY id');
  });
});

suite('SQLite: analyzeSql', () => {
  test('braced: $, : and @ are parameters, offsets at the prefix', () => {
    const sql = 'SELECT * FROM t WHERE a = $a AND b = :b AND c = @c';
    assert.deepStrictEqual(analyzeSql(sql, 'braced'), {
      params: [
        { name: 'a', prefixes: ['$'], offsets: [at(sql, '$a')] },
        { name: 'b', prefixes: [':'], offsets: [at(sql, ':b')] },
        { name: 'c', prefixes: ['@'], offsets: [at(sql, '@c')] },
      ],
      substitutions: [],
    });
  });

  test('the same name with several prefixes is one parameter, prefixes in order of first appearance', () => {
    const sql = 'SELECT :id, $id, :id, @id, $other';
    const i1 = at(sql, ':id');
    const i2 = at(sql, '$id');
    const i3 = at(sql, ':id', i1 + 1);
    const i4 = at(sql, '@id');
    assert.deepStrictEqual(analyzeSql(sql, 'braced').params, [
      { name: 'id', prefixes: [':', '$', '@'], offsets: [i1, i2, i3, i4] },
      { name: 'other', prefixes: ['$'], offsets: [at(sql, '$other')] },
    ]);
  });

  test('parameter names: digits, underscores, ::, and (...) up to the first )', () => {
    const sql = 'SELECT $::ns::x, :a(b), $arr(k 1), @x_1, :9, $a::b FROM t WHERE y = (:z)';
    assert.deepStrictEqual(analyzeSql(sql, 'braced').params.map((p) => [p.name, p.offsets]), [
      ['::ns::x', [at(sql, '$::ns::x')]],
      ['a(b)', [at(sql, ':a(b)')]],
      ['arr(k 1)', [at(sql, '$arr(k 1)')]],
      ['x_1', [at(sql, '@x_1')]],
      ['9', [at(sql, ':9')]],
      ['a::b', [at(sql, '$a::b')]],
      ['z', [at(sql, ':z')]],
    ]);
  });

  test('::x is not a : parameter, a prefix without a name is not a parameter', () => {
    assert.deepStrictEqual(analyzeSql('SELECT ::x', 'braced').params, []);
    assert.deepStrictEqual(analyzeSql('SELECT 1 $ 2, @ , : , $- FROM t', 'braced').params, []);
  });

  test('skipped regions: literals, quoted identifiers, comments', () => {
    const sql = [
      "SELECT 'a $s1 :s2', 'it''s :s3 @s4',",
      '"col:s5", [br:s6], `bt:s7` -- line :s8 $s9',
      ', :real /* block :s10',
      ' @s11 */ , $real2 /* unterminated :s12 $s13',
    ].join('\n');
    assert.deepStrictEqual(analyzeSql(sql, 'braced').params, [
      { name: 'real', prefixes: [':'], offsets: [at(sql, ':real')] },
      { name: 'real2', prefixes: ['$'], offsets: [at(sql, '$real2')] },
    ]);
  });

  test('a line comment ends at the end of the line', () => {
    const sql = 'SELECT 1 -- :no\n, :yes';
    assert.deepStrictEqual(analyzeSql(sql, 'braced').params, [{ name: 'yes', prefixes: [':'], offsets: [at(sql, ':yes')] }]);
  });

  test('braced: substitutions are always empty', () => {
    assert.deepStrictEqual(analyzeSql('SELECT [join $cols ,] FROM $table WHERE ${x} = 1', 'braced').substitutions, []);
  });

  test('quoted: $x is a Tcl substitution, not a parameter; :x and @x are parameters', () => {
    const sql = 'SELECT * FROM $table WHERE a = :a AND b = @b';
    assert.deepStrictEqual(analyzeSql(sql, 'quoted'), {
      params: [
        { name: 'a', prefixes: [':'], offsets: [at(sql, ':a')] },
        { name: 'b', prefixes: ['@'], offsets: [at(sql, '@b')] },
      ],
      substitutions: [{ text: '$table', kind: 'variable', offsets: [at(sql, '$table')] }],
    });
  });

  test('quoted: \\$x is a parameter at the offset of the $', () => {
    const sql = String.raw`SELECT * FROM t WHERE id = \$id OR id = :id`;
    assert.deepStrictEqual(analyzeSql(sql, 'quoted'), {
      params: [{ name: 'id', prefixes: ['$', ':'], offsets: [at(sql, '\\$id') + 1, at(sql, ':id')] }],
      substitutions: [],
    });
  });

  test('quoted: :x inside a Tcl substitution or a SQL literal is not a parameter', () => {
    const sql = "SELECT [lindex :z 0], ':lit' FROM t WHERE a = :a";
    const r = analyzeSql(sql, 'quoted');
    assert.deepStrictEqual(r.params, [{ name: 'a', prefixes: [':'], offsets: [at(sql, ':a')] }]);
    assert.deepStrictEqual(r.substitutions, [{ text: '[lindex :z 0]', kind: 'command', offsets: [at(sql, '[lindex')] }]);
  });

  test('quoted: every kind of substitution, grouped by identical text in order of first appearance', () => {
    const sql = 'SELECT [join $cols ,], $a(x), ${t}, $::ns::v FROM $table JOIN $t ON [f [g {a]b}] "]"] WHERE $table.id = $a(f(x))';
    const t1 = at(sql, '$table');
    const t2 = at(sql, '$table', t1 + 1);
    assert.deepStrictEqual(analyzeSql(sql, 'quoted').substitutions, [
      { text: '[join $cols ,]', kind: 'command', offsets: [at(sql, '[join')] },
      { text: '$a(x)', kind: 'variable', offsets: [at(sql, '$a(x)')] },
      { text: '${t}', kind: 'variable', offsets: [at(sql, '${t}')] },
      { text: '$::ns::v', kind: 'variable', offsets: [at(sql, '$::ns::v')] },
      { text: '$table', kind: 'variable', offsets: [t1, t2] },
      { text: '$t', kind: 'variable', offsets: [at(sql, '$t ')] },
      { text: '[f [g {a]b}] "]"]', kind: 'command', offsets: [at(sql, '[f [g')] },
      { text: '$a(f(x))', kind: 'variable', offsets: [at(sql, '$a(f(x))')] },
    ]);
  });

  test('quoted: substitutions inside SQL literals count (Tcl substitutes there too)', () => {
    const sql = String.raw`SELECT * FROM t WHERE name = '$name' AND c = \"$col\"`;
    assert.deepStrictEqual(analyzeSql(sql, 'quoted').substitutions, [
      { text: '$name', kind: 'variable', offsets: [at(sql, '$name')] },
      { text: '$col', kind: 'variable', offsets: [at(sql, '$col')] },
    ]);
  });

  test('quoted: backslash escapes and literal $', () => {
    const sql = String.raw`SELECT '\[x]', 5 $ 3, '$', \\$v, \$p`;
    const r = analyzeSql(sql, 'quoted');
    assert.deepStrictEqual(r.substitutions, [{ text: '$v', kind: 'variable', offsets: [at(sql, '$v')] }]);
    assert.deepStrictEqual(r.params, [{ name: 'p', prefixes: ['$'], offsets: [at(sql, '$p')] }]);
  });
});

suite('SQLite: buildSql', () => {
  test('braced: the SQL is unchanged', () => {
    const sql = String.raw`SELECT '\n', $x, [join $c ,] FROM t`;
    assert.strictEqual(buildSql(sql, 'braced', { $x: 'no', '[join $c ,]': 'no' }), sql);
  });

  test('quoted: substitutions replaced by their values, missing ones by the empty string', () => {
    const sql = 'SELECT [join $cols ,] FROM $table WHERE x = $table.x AND y = $missing';
    assert.strictEqual(
      buildSql(sql, 'quoted', { '[join $cols ,]': 'a, b', $table: 'users' }),
      'SELECT a, b FROM users WHERE x = users.x AND y = ',
    );
  });

  test('quoted: values are inserted as is, not re-escaped', () => {
    const value = String.raw`'a\nb"[c]$d'`;
    assert.strictEqual(buildSql('SELECT $v', 'quoted', { $v: value }), `SELECT ${value}`);
  });

  test('quoted: backslash sequences as in a Tcl quoted word', () => {
    const sql = String.raw`A\nB\tC\rD\\E\"F\$G\[H\]I\qJ`;
    assert.strictEqual(buildSql(sql, 'quoted', {}), 'A\nB\tC\rD\\E"F$G[H]IqJ');
  });

  test('quoted: backslash-newline and following blanks become one space', () => {
    const sql = 'SELECT a,\\\n     \t b FROM t';
    assert.strictEqual(buildSql(sql, 'quoted', {}), 'SELECT a, b FROM t');
  });

  test('quoted: \\$x stays a literal $x parameter', () => {
    assert.strictEqual(buildSql('SELECT \\$id, :id', 'quoted', { $id: 'no' }), 'SELECT $id, :id');
  });
});

suite('SQLite: hasTransactionControl', () => {
  test('statements starting with a transaction keyword', () => {
    for (const sql of [
      'BEGIN',
      'begin transaction',
      'BEGIN IMMEDIATE;',
      'Commit',
      'END',
      'rollback',
      'ROLLBACK TO sp',
      'SAVEPOINT sp',
      'release sp',
      'SELECT 1; COMMIT',
      'INSERT INTO t VALUES (1);\n  begin',
      '  -- comment\n  /* block */ BEGIN',
      '\n\tCOMMIT;',
      'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END; COMMIT',
    ]) {
      assert.strictEqual(hasTransactionControl(sql), true, sql);
    }
  });

  test('no transaction keyword at the start of a statement', () => {
    for (const sql of [
      'SELECT 1',
      "SELECT 'BEGIN'",
      "SELECT ';COMMIT'",
      'SELECT "a;b"; SELECT 2',
      'SELECT 1 -- ; BEGIN',
      'SELECT 1 /* ; ROLLBACK */',
      'BEGINS',
      'committed',
      'UPDATE t SET end_date = 1',
      'SELECT 1; SELECT end FROM t',
      'INSERT INTO t VALUES (1); -- COMMIT',
      'CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET a = 1; DELETE FROM u; END; SELECT 1',
      'create temp trigger tr after insert on t begin select 1; end',
      '',
    ]) {
      assert.strictEqual(hasTransactionControl(sql), false, sql);
    }
  });
});

// ---------------------------------------------------------------------------
// runQuery: needs a tclsh with the sqlite3 package.

suite('SQLite: runQuery', function () {
  this.timeout(60000);
  let tclsh = '';
  let tmp = '';
  let template = '';
  let counter = 0;

  /** Runs a Tcl script file with tclsh and returns its stdout (UTF-8). */
  function tcl(script: string, ...args: string[]): string {
    const file = path.join(tmp, `helper-${++counter}.tcl`);
    fs.writeFileSync(file, 'package require sqlite3\nfconfigure stdout -encoding utf-8 -translation lf\n' + script + '\nexit 0\n');
    return execFileSync(tclsh, [file, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  }

  /** One value from the database through our own tclsh (not the code under test). */
  function scalar(db: string, sql: string): string {
    return tcl('sqlite3 h [lindex $argv 0] -create 0\nputs -nonewline [h onecolumn [lindex $argv 1]]\nh close', db, sql);
  }

  /** A fresh copy of the template database with a unique name. */
  function freshDb(): string {
    const file = path.join(tmp, `db-${++counter}.sqlite`);
    fs.copyFileSync(template, file);
    return file;
  }

  function req(database: string, sql: string, extra: Partial<RunRequest> = {}): RunRequest {
    return { database, sql, params: [], mode: 'readonly', ...extra };
  }

  async function ok(r: Promise<RunResult>): Promise<Extract<RunResult, { ok: true }>> {
    const res = await r;
    assert.ok(res.ok, `expected success, got ${JSON.stringify(res)}`);
    return res as Extract<RunResult, { ok: true }>;
  }

  async function fails(r: Promise<RunResult>): Promise<string> {
    const res = await r;
    assert.strictEqual(res.ok, false, `expected failure, got ${JSON.stringify(res)}`);
    return (res as { ok: false; error: string }).error;
  }

  const run = (r: RunRequest, timeoutMs?: number): Promise<RunResult> =>
    runQuery(tclsh, r, timeoutMs === undefined ? { runnerPath } : { runnerPath, timeoutMs });

  const param = (name: string, value: string, type: RunParam['type'] = 'auto'): RunParam => ({ name, value, type });

  suiteSetup(function () {
    const found = resolveInterpreter('tclsh', { configured: process.env.TCLSH ?? '' });
    if (!found) {
      this.skip();
    }
    const probe = spawnSync(found!, [], { input: 'puts [package require sqlite3]\nexit 0\n', encoding: 'utf8', windowsHide: true, timeout: 20000 });
    if (probe.status !== 0 || !/^\d/.test(probe.stdout.trim())) {
      this.skip();
    }
    tclsh = found!;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-sqlite-unit-'));
    template = path.join(tmp, 'template.sqlite');
    // Non-ASCII text written with Tcl escapes, so the script file itself is ASCII.
    tcl([
      'sqlite3 h [lindex $argv 0]',
      'h eval {CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER, note TEXT)}',
      "h eval {INSERT INTO users VALUES (1, 'alice', 31, NULL)}",
      "h eval {INSERT INTO users VALUES (2, 'bob', 27, '')}",
      'set name "Zo\\u00eb \\u65e5\\u672c \\u2713"',
      "h eval {INSERT INTO users VALUES (3, $name, 15, 'minor')}",
      'h close',
    ].join('\n'), template);
    assert.strictEqual(scalar(template, 'SELECT count(*) FROM users'), '3');
  });

  suiteTeardown(() => {
    if (tmp) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        // A file may still be locked on Windows; the OS temp folder is cleaned eventually.
      }
    }
  });

  test('rows and columns, values as strings, success fields', async () => {
    const r = await ok(run(req(template, 'SELECT id, name, age FROM users WHERE id < 3 ORDER BY id')));
    assert.deepStrictEqual(r.results, [{ columns: ['id', 'name', 'age'], rows: [['1', 'alice', '31'], ['2', 'bob', '27']] }]);
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.changes, 0);
    assert.strictEqual(r.mode, 'readonly');
    assert.strictEqual(r.explain, false);
    assert.strictEqual(typeof r.elapsedMs, 'number');
    assert.ok(r.elapsedMs >= 0);
    assert.match(r.sqliteVersion, /^3\.\d+/);
  });

  test('columns of the same name keep their own values', async () => {
    const r = await ok(run(req(template,
      "SELECT a.id, b.id, a.note, b.note AS note FROM users a JOIN users b ON b.id = a.id + 1 ORDER BY a.id; SELECT 1 AS x, 2 AS y, 3 AS x")));
    assert.deepStrictEqual(r.results, [
      { columns: ['id', 'id', 'note', 'note'], rows: [['1', '2', null, ''], ['2', '3', '', 'minor']] },
      { columns: ['x', 'y', 'x'], rows: [['1', '2', '3']] },
    ]);
  });

  test('NULL is null, the empty string is ""', async () => {
    const r = await ok(run(req(template, 'SELECT note FROM users ORDER BY id')));
    assert.deepStrictEqual(r.results[0].rows, [[null], [''], ['minor']]);
    const r2 = await ok(run(req(template, "SELECT NULL AS a, '' AS b, 1 AS c, 2.5 AS d")));
    assert.deepStrictEqual(r2.results, [{ columns: ['a', 'b', 'c', 'd'], rows: [[null, '', '1', '2.5']] }]);
  });

  test('parameter types: auto', async () => {
    const sql = 'SELECT typeof(:i), :i, typeof(:r), :r, typeof(:t), :t';
    const r = await ok(run(req(template, sql, { params: [param('i', '42'), param('r', '3.5'), param('t', 'abc')] })));
    assert.deepStrictEqual(r.results[0].rows, [['integer', '42', 'real', '3.5', 'text', 'abc']]);
  });

  test('parameter types: text, integer, real, null', async () => {
    const sql = 'SELECT typeof(:t), :t, typeof(:i), :i, typeof(:r), :r, typeof(:n), :n';
    const params = [param('t', '42', 'text'), param('i', '7', 'integer'), param('r', '2', 'real'), param('n', 'ignored', 'null')];
    const r = await ok(run(req(template, sql, { params })));
    assert.deepStrictEqual(r.results[0].rows, [['text', '42', 'integer', '7', 'real', '2.0', 'null', null]]);
  });

  test('parameter conversion errors', async () => {
    assert.strictEqual(
      await fails(run(req(template, 'SELECT :v', { params: [param('v', 'x1', 'integer')] }))),
      'Parameter v: not an integer: x1',
    );
    assert.strictEqual(
      await fails(run(req(template, 'SELECT :v', { params: [param('v', 'abc', 'real')] }))),
      'Parameter v: not a number: abc',
    );
  });

  test('$, : and @ bind the same variable; namespace and array names', async () => {
    const sql = 'SELECT $x, :x, @x, $::ns::y, $a(k)';
    const params = [param('x', 'v1', 'text'), param('::ns::y', 'v2', 'text'), param('a(k)', 'v3', 'text')];
    const r = await ok(run(req(template, sql, { params })));
    assert.deepStrictEqual(r.results[0].rows, [['v1', 'v1', 'v1', 'v2', 'v3']]);
  });

  test('a parameter used in a WHERE clause', async () => {
    const r = await ok(run(req(template, 'SELECT name FROM users WHERE id = :id', { params: [param('id', '2')] })));
    assert.deepStrictEqual(r.results, [{ columns: ['name'], rows: [['bob']] }]);
  });

  test('parameters missing from params are bound as NULL', async () => {
    const r = await ok(run(req(template, 'SELECT :nope IS NULL, typeof($nope2)')));
    assert.deepStrictEqual(r.results[0].rows, [['1', 'null']]);
  });

  test('readonly: a write fails with SQLite\'s message and the file is unchanged', async () => {
    const db = freshDb();
    const before = fs.readFileSync(db);
    const err = await fails(run(req(db, "INSERT INTO users (name) VALUES ('x')")));
    assert.ok(err.includes('attempt to write a readonly database'), err);
    assert.ok(before.equals(fs.readFileSync(db)), 'database file changed');
    assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3');
  });

  test('rollback: reports the changes and leaves the file unchanged', async () => {
    const db = freshDb();
    const before = fs.readFileSync(db);
    const r = await ok(run(req(db, "INSERT INTO users (name, age) VALUES ('carol', 22); UPDATE users SET age = age + 1", { mode: 'rollback' })));
    assert.strictEqual(r.changes, 5);
    assert.strictEqual(r.mode, 'rollback');
    assert.ok(before.equals(fs.readFileSync(db)), 'database file changed');
    assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3');
    assert.strictEqual(scalar(db, 'SELECT age FROM users WHERE id = 1'), '31');
  });

  test('rollback: an error after a write is reported and nothing is kept', async () => {
    const db = freshDb();
    const err = await fails(run(req(db, "INSERT INTO users (name) VALUES ('carol'); SELECT * FROM nosuch", { mode: 'rollback' })));
    assert.ok(err.includes('no such table: nosuch'), err);
    assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3');
  });

  test('rollback: rows written are visible to the same run', async () => {
    const db = freshDb();
    const r = await ok(run(req(db, "INSERT INTO users (name) VALUES ('carol'); SELECT count(*) AS n FROM users", { mode: 'rollback' })));
    assert.deepStrictEqual(r.results, [{ columns: ['n'], rows: [['4']] }]);
    assert.strictEqual(r.changes, 1);
    assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3');
  });

  test('commit: writes to the database', async () => {
    const db = freshDb();
    const r = await ok(run(req(db, 'UPDATE users SET age = :age WHERE id IN (1, 2)', { mode: 'commit', params: [param('age', '50')] })));
    assert.strictEqual(r.changes, 2);
    assert.strictEqual(r.mode, 'commit');
    assert.strictEqual(scalar(db, 'SELECT group_concat(age) FROM (SELECT age FROM users ORDER BY id)'), '50,50,15');
  });

  test('commit: on error everything is rolled back', async () => {
    const db = freshDb();
    const err = await fails(run(req(db, "INSERT INTO users (name) VALUES ('carol'); INSERT INTO nosuch VALUES (1)", { mode: 'commit' })));
    assert.ok(err.includes('no such table: nosuch'), err);
    assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3');
  });

  test('transaction control is refused in rollback and commit modes, nothing runs', async () => {
    const msg = 'Transaction control statements (BEGIN, COMMIT, ...) cannot run in rollback mode';
    for (const mode of ['rollback', 'commit'] as const) {
      const db = freshDb();
      for (const sql of ["BEGIN; INSERT INTO users (name) VALUES ('x'); COMMIT", "INSERT INTO users (name) VALUES ('x'); COMMIT"]) {
        assert.strictEqual(await fails(run(req(db, sql, { mode }))), msg, `${mode}: ${sql}`);
      }
      assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3', mode);
    }
  });

  test('maxRows: truncation, default 500', async () => {
    const cte = (n: number): string => `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${n}) SELECT x FROM c`;
    const r1 = await ok(run(req(template, cte(10), { maxRows: 3 })));
    assert.deepStrictEqual(r1.results[0].rows, [['1'], ['2'], ['3']]);
    assert.strictEqual(r1.truncated, true);
    const r2 = await ok(run(req(template, cte(2), { maxRows: 3 })));
    assert.deepStrictEqual(r2.results[0].rows, [['1'], ['2']]);
    assert.strictEqual(r2.truncated, false);
    const r3 = await ok(run(req(template, cte(600))));
    assert.strictEqual(r3.results[0].rows.length, 500);
    assert.strictEqual(r3.truncated, true);
  });

  for (const mode of ['commit', 'rollback'] as const) {
    test(`maxRows in ${mode} mode: the statements after a truncated SELECT run too`, async () => {
      const db = path.join(path.dirname(template), `truncated-${mode}.db`);
      fs.copyFileSync(template, db);
      try {
        const r = await ok(run(req(db,
          "INSERT INTO users(name) VALUES ('t1'); SELECT id FROM users ORDER BY id; INSERT INTO users(name) VALUES ('t2'); DELETE FROM users WHERE id = 1",
          { mode, maxRows: 2 })));
        assert.deepStrictEqual(r.results, [{ columns: ['id'], rows: [['1'], ['2']] }]);
        assert.strictEqual(r.truncated, true);
        assert.strictEqual(r.changes, 3);
        const after = await ok(run(req(db, "SELECT count(*) AS n FROM users WHERE name IN ('t1', 't2') UNION ALL SELECT count(*) FROM users WHERE id = 1")));
        assert.deepStrictEqual(after.results[0].rows, mode === 'commit' ? [['2'], ['0']] : [['0'], ['1']]);
      } finally {
        fs.rmSync(db, { force: true });
      }
    });
  }

  test('maxRows counts the rows of all result sets', async () => {
    const r = await ok(run(req(template, 'SELECT id AS a FROM users ORDER BY id; SELECT id AS b FROM users ORDER BY id', { maxRows: 4 })));
    assert.strictEqual(r.truncated, true);
    assert.deepStrictEqual(r.results, [
      { columns: ['a'], rows: [['1'], ['2'], ['3']] },
      { columns: ['b'], rows: [['1']] },
    ]);
  });

  test('multiple result sets; statements with the same columns share one', async () => {
    const r = await ok(run(req(template, 'SELECT id FROM users WHERE id = 1; SELECT name, age FROM users WHERE id = 2')));
    assert.deepStrictEqual(r.results, [
      { columns: ['id'], rows: [['1']] },
      { columns: ['name', 'age'], rows: [['bob', '27']] },
    ]);
    const r2 = await ok(run(req(template, 'SELECT 1 AS a; SELECT 2 AS a')));
    assert.deepStrictEqual(r2.results, [{ columns: ['a'], rows: [['1'], ['2']] }]);
  });

  test('an SQL error is reported', async () => {
    const err = await fails(run(req(template, 'SELECT * FROM nosuch')));
    assert.ok(err.includes('no such table: nosuch'), err);
    const err2 = await fails(run(req(template, 'SELEC 1')));
    assert.ok(err2.includes('syntax error'), err2);
  });

  test('a missing database file is reported and not created', async () => {
    const missing = path.join(tmp, `missing-${Date.now()}.sqlite`);
    for (const mode of ['readonly', 'rollback', 'commit'] as const) {
      const err = await fails(run(req(missing, 'SELECT 1', { mode })));
      assert.ok(err.startsWith('Database file not found: '), err);
      assert.ok(err.includes(path.basename(missing)), err);
      assert.strictEqual(fs.existsSync(missing), false, `${mode}: the file was created`);
    }
  });

  test('a directory is not a database file', async () => {
    const err = await fails(run(req(tmp, 'SELECT 1')));
    assert.ok(err.startsWith('Database file not found: '), err);
  });

  test('explain: one result set with the plan columns, read-only, first statement only', async () => {
    const db = freshDb();
    const r = await ok(run(req(db, 'SELECT * FROM users WHERE id = 1', { explain: true })));
    assert.strictEqual(r.explain, true);
    assert.strictEqual(r.results.length, 1);
    assert.deepStrictEqual(r.results[0].columns, ['id', 'parent', 'notused', 'detail']);
    assert.ok(r.results[0].rows.length >= 1);
    const r2 = await ok(run(req(db, 'SELECT * FROM users; DELETE FROM users', { explain: true, mode: 'commit' })));
    assert.strictEqual(r2.mode, 'commit');
    assert.strictEqual(r2.changes, 0);
    assert.strictEqual(r2.results.length, 1);
    assert.deepStrictEqual(r2.results[0].columns, ['id', 'parent', 'notused', 'detail']);
    assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3');
  });

  test('timeout: the process is killed', async () => {
    const db = freshDb();
    const sql = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c';
    const t0 = Date.now();
    const err = await fails(run(req(db, sql), 1500));
    assert.ok(err.startsWith('Query timed out after'), err);
    assert.ok(Date.now() - t0 < 20000, 'took too long');
  });

  test('a bad tclsh path is reported with the path', async () => {
    const bad = path.join(tmp, 'no-such-dir', process.platform === 'win32' ? 'tclsh-missing.exe' : 'tclsh-missing');
    const r = await runQuery(bad, req(template, 'SELECT 1'), { runnerPath });
    assert.strictEqual(r.ok, false);
    assert.ok((r as { ok: false; error: string }).error.includes(bad), JSON.stringify(r));
  });

  test('unicode text round trip: SQL, parameters and stored values', async () => {
    const text = 'Zoë – 日本語 ✓ «ça»';
    const r = await ok(run(req(template, "SELECT :v AS v, 'é→✓' AS lit, length(:v) AS n", { params: [param('v', text, 'text')] })));
    assert.deepStrictEqual(r.results, [{ columns: ['v', 'lit', 'n'], rows: [[text, 'é→✓', String(text.length)]] }]);
    const r2 = await ok(run(req(template, 'SELECT name FROM users WHERE id = 3')));
    assert.deepStrictEqual(r2.results[0].rows, [['Zoë 日本 ✓']]);
    const db = freshDb();
    await ok(run(req(db, 'INSERT INTO users (id, name) VALUES (10, :v)', { mode: 'commit', params: [param('v', text, 'text')] })));
    assert.strictEqual(scalar(db, 'SELECT hex(name) FROM users WHERE id = 10'), Buffer.from(text, 'utf8').toString('hex').toUpperCase());
  });

  test('runQuery never rejects', async () => {
    const r = await runQuery(tclsh, req(template, 'SELECT 1'), { runnerPath: path.join(tmp, 'no-such-runner.tcl') });
    assert.strictEqual(r.ok, false);
  });
});
