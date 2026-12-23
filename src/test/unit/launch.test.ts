import * as assert from 'assert';
import { joinArguments, skipPattern, splitArguments } from '../../debugger/arguments';
import { findVariables, scopeLines } from '../../debugger/inlineScan';

suite('Script arguments', () => {
  test('split like a Tcl list', () => {
    assert.deepStrictEqual(splitArguments('-v "my file.txt" {a {b c}}'), ['-v', 'my file.txt', 'a {b c}']);
    assert.deepStrictEqual(splitArguments('  a\\ b   "x\\ty" {} '), ['a b', 'x\ty', '']);
    assert.deepStrictEqual(splitArguments(''), []);
    assert.deepStrictEqual(splitArguments('{unclosed brace'), ['unclosed brace']);
  });

  test('shown back as a Tcl list', () => {
    assert.strictEqual(joinArguments(['-v', 'my file.txt', '']), '-v {my file.txt} {}');
  });

  test('skipFiles patterns', () => {
    assert.strictEqual(skipPattern('lib/tde3.9.1', true), '*/lib/tde3.9.1/*');
    assert.strictEqual(skipPattern('lib\\big.tcl', false), '*/lib/big.tcl');
  });
});

suite('Inline values scan', () => {
  const lines = [
    'set g 1',
    'proc f {a {b 2}} {',
    '    set c [expr {$a + $b}]',
    '    foreach x $::lst { incr c $x }',
    '    puts $arr(k)',
    '}',
    'f 1',
  ];

  test('in a proc: its lines only, parameters, assignments and loop variables', () => {
    assert.deepStrictEqual(scopeLines(lines, 4), [1, 2, 3, 4]);
    const refs = findVariables(lines, [1, 2, 3, 4]);
    const simple = refs.filter((r) => r.name).map((r) => `${r.line}:${r.name}`);
    assert.deepStrictEqual(simple, ['1:a', '1:b', '2:c', '2:a', '2:b', '3:c', '3:x']);
    assert.deepStrictEqual(refs.filter((r) => r.expression).map((r) => r.expression), ['$::lst', '$arr(k)']);
  });

  test('in global code: proc bodies are skipped', () => {
    assert.deepStrictEqual(scopeLines(lines, 6), [0, 6]);
  });
});
