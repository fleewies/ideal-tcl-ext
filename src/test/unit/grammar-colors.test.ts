/**
 * Verifies that expression operators get the blue (#569cd6 dark / #0000ff light) color
 * and strings get the standard string color (#ce9178 dark / #a31515 light) in Dark Modern
 * and Light Modern themes; also verifies variables and [commands] inside strings keep their
 * own (non-string) color.
 *
 * Uses vscode-textmate with inline theme rules derived from VS Code's built-in
 * dark_vs.json and light_vs.json base themes.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { Registry, IRawTheme } from 'vscode-textmate';
import { loadWASM, createOnigScanner, createOnigString } from 'vscode-oniguruma';

const grammarPath = path.resolve(__dirname, '..', '..', '..', 'syntaxes', 'tcl.tmLanguage.json');
const wasmPath = path.resolve(__dirname, '..', '..', '..', 'node_modules', 'vscode-oniguruma', 'release', 'onig.wasm');

/** Minimal rules from dark_vs.json relevant to operator and string coloring. */
const DARK_THEME: IRawTheme = {
  name: 'Dark Modern (inline)',
  settings: [
    { settings: { foreground: '#d4d4d4', background: '#1e1e1e' } },
    { scope: 'keyword.operator', settings: { foreground: '#d4d4d4' } },
    {
      scope: [
        'keyword.operator.new',
        'keyword.operator.expression',
        'keyword.operator.cast',
        'keyword.operator.sizeof',
        'keyword.operator.alignof',
        'keyword.operator.typeid',
        'keyword.operator.alignas',
        'keyword.operator.instanceof',
        'keyword.operator.logical.python',
        'keyword.operator.wordlike',
      ],
      settings: { foreground: '#569cd6' },
    },
    { scope: ['string', 'meta.embedded.assembly'], settings: { foreground: '#ce9178' } },
  ],
};

/** Minimal rules from light_vs.json relevant to operator and string coloring. */
const LIGHT_THEME: IRawTheme = {
  name: 'Light Modern (inline)',
  settings: [
    { settings: { foreground: '#000000', background: '#ffffff' } },
    { scope: 'keyword.operator', settings: { foreground: '#000000' } },
    {
      scope: [
        'keyword.operator.new',
        'keyword.operator.expression',
        'keyword.operator.cast',
        'keyword.operator.sizeof',
        'keyword.operator.alignof',
        'keyword.operator.typeid',
        'keyword.operator.alignas',
        'keyword.operator.instanceof',
        'keyword.operator.logical.python',
        'keyword.operator.wordlike',
      ],
      settings: { foreground: '#0000ff' },
    },
    { scope: ['string', 'meta.embedded.assembly'], settings: { foreground: '#a31515' } },
  ],
};

// vscode-textmate bit layout for foreground color index
const FOREGROUND_MASK = 0x00FF8000;
const FOREGROUND_OFFSET = 15;

function getForegroundColor(metadata: number, colorMap: string[]): string {
  const idx = (metadata & FOREGROUND_MASK) >>> FOREGROUND_OFFSET;
  return (colorMap[idx] ?? '').toLowerCase();
}

async function makeRegistry(theme: IRawTheme): Promise<Registry> {
  const wasm = fs.readFileSync(wasmPath);
  await loadWASM(wasm.buffer);
  const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8'));
  return new Registry({
    theme,
    onigLib: Promise.resolve({ createOnigScanner, createOnigString }),
    loadGrammar: async (scope) =>
      scope === 'source.tcl' ? grammar : null,
  });
}

suite('Grammar colour verification', function () {
  this.timeout(15000);

  for (const [themeName, theme, blue] of [
    ['Dark Modern', DARK_THEME, '#569cd6'],
    ['Light Modern', LIGHT_THEME, '#0000ff'],
  ] as const) {
    suite(themeName, function () {
      let colorMap: string[];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let grammar: any;

      suiteSetup(async function () {
        const registry = await makeRegistry(theme as IRawTheme);
        colorMap = registry.getColorMap();
        grammar = await registry.loadGrammar('source.tcl');
        if (!grammar) { this.skip(); }
      });

      function tokenColors(line: string): Array<{ text: string; color: string }> {
        const result = grammar.tokenizeLine2(line, null);
        const tokens = result.tokens as Uint32Array;
        const out: Array<{ text: string; color: string }> = [];
        for (let i = 0; i < tokens.length; i += 2) {
          const start = tokens[i];
          const end = i + 2 < tokens.length ? tokens[i + 2] : line.length;
          const meta = tokens[i + 1];
          out.push({ text: line.slice(start, end), color: getForegroundColor(meta, colorMap) });
        }
        return out;
      }

      function colorOf(line: string, substr: string): string {
        const toks = tokenColors(line);
        for (const t of toks) {
          if (t.text.trim() === substr) { return t.color; }
        }
        // also try substring match — tokenizeLine2 merges adjacent tokens with the same color
        for (const t of toks) {
          if (t.text.includes(substr)) { return t.color; }
        }
        throw new Error(`"${substr}" not found in tokenized line "${line}"\n  tokens: ${JSON.stringify(toks)}`);
      }

      test('word operator "ne" inside braced if is blue', function () {
        assert.strictEqual(colorOf('if {$a ne $b} {}', 'ne'), blue,
          'ne should be blue (keyword.operator.wordlike)');
      });

      test('word operator "eq" inside braced if is blue', function () {
        assert.strictEqual(colorOf('if {$a eq $b} {}', 'eq'), blue,
          'eq should be blue (keyword.operator.wordlike)');
      });

      test('word operator "in" inside braced if is blue', function () {
        assert.strictEqual(colorOf('if {$a in $list} {}', 'in'), blue,
          'in should be blue (keyword.operator.wordlike)');
      });

      test('word operator "ni" inside braced if is blue', function () {
        assert.strictEqual(colorOf('if {$a ni $list} {}', 'ni'), blue,
          'ni should be blue (keyword.operator.wordlike)');
      });

      test('symbol operator "==" inside braced if is blue', function () {
        assert.strictEqual(colorOf('if {$a == $b} {}', '=='), blue,
          '== should be blue (keyword.operator.expression)');
      });

      test('symbol operator "<" inside braced if is blue', function () {
        assert.strictEqual(colorOf('if {$a < $b} {}', '<'), blue,
          '< should be blue (keyword.operator.expression)');
      });

      test('symbol operator "!=" inside braced if is blue', function () {
        assert.strictEqual(colorOf('if {$a != $b} {}', '!='), blue,
          '!= should be blue (keyword.operator.expression)');
      });

      test('word operator "ne" inside braced expr is blue', function () {
        assert.strictEqual(colorOf('expr {$a ne $b}', 'ne'), blue,
          'ne in expr should be blue');
      });

      test('word operator with tab spacing is blue', function () {
        // tab between keyword and brace
        assert.strictEqual(colorOf('if\t{$a ne $b} {}', 'ne'), blue,
          'ne after if+tab should be blue');
      });

      test('"ne" is not grey (the default keyword.operator color)', function () {
        const grey = themeName === 'Dark Modern' ? '#d4d4d4' : '#000000';
        assert.notStrictEqual(colorOf('if {$a ne $b} {}', 'ne'), grey,
          'ne must not fall back to plain keyword.operator color');
      });

      // for-loop: second argument is an expression
      test('symbol operator "<" in for condition is blue', function () {
        assert.strictEqual(colorOf('for {set i 0} {$i < 10} {incr i} {}', '<'), blue,
          '< in for condition should be blue');
      });

      test('word operator "ne" in for condition is blue', function () {
        assert.strictEqual(colorOf('for {set i 0} {$i ne $end} {incr i} {}', 'ne'), blue,
          'ne in for condition should be blue');
      });

      test('symbol operator "<" in for condition with nested-brace init is blue', function () {
        assert.strictEqual(colorOf('for {set i ${n}} {$i < 10} {incr i} {}', '<'), blue,
          '< in for condition with ${n} init should be blue');
      });

      test('word operator "ne" in for condition with nested-brace init is blue', function () {
        assert.strictEqual(colorOf('for {set i ${n}} {$i ne $end} {incr i} {}', 'ne'), blue,
          'ne in for condition with ${n} init should be blue');
      });

      // SQL operator coloring — operators inside db eval {...} must be colored blue,
      // not grey (the plain keyword.operator color).
      test('SQL word operator "AND" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE a AND b}', 'AND'), blue,
          'AND should be blue (keyword.operator.wordlike.sql)');
      });

      test('SQL word operator "OR" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE a OR b}', 'OR'), blue,
          'OR should be blue (keyword.operator.wordlike.sql)');
      });

      test('SQL word operator "NOT" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE NOT x}', 'NOT'), blue,
          'NOT should be blue (keyword.operator.wordlike.sql)');
      });

      test('SQL word operator "IN" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE x IN (1,2)}', 'IN'), blue,
          'IN should be blue (keyword.operator.wordlike.sql)');
      });

      test('SQL word operator "LIKE" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE x LIKE \'%a%\'}', 'LIKE'), blue,
          'LIKE should be blue (keyword.operator.wordlike.sql)');
      });

      test('SQL word operator "BETWEEN" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE x BETWEEN 1 AND 10}', 'BETWEEN'), blue,
          'BETWEEN should be blue (keyword.operator.wordlike.sql)');
      });

      test('SQL word operator "ISNULL" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE x ISNULL}', 'ISNULL'), blue,
          'ISNULL should be blue (keyword.operator.wordlike.sql)');
      });

      test('SQL word operator "NOTNULL" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE x NOTNULL}', 'NOTNULL'), blue,
          'NOTNULL should be blue (keyword.operator.wordlike.sql)');
      });

      test('SQL symbol operator "=" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE x = 1}', '='), blue,
          '= should be blue (keyword.operator.expression.sql)');
      });

      test('SQL symbol operator "<>" in WHERE clause is blue', function () {
        assert.strictEqual(colorOf('db eval {SELECT * FROM t WHERE x <> 1}', '<>'), blue,
          '<> should be blue (keyword.operator.expression.sql)');
      });

      test('"AND" SQL operator is not grey', function () {
        const grey = themeName === 'Dark Modern' ? '#d4d4d4' : '#000000';
        assert.notStrictEqual(colorOf('db eval {SELECT * FROM t WHERE a AND b}', 'AND'), grey,
          'AND must not fall back to plain keyword.operator color');
      });

      // String coloring — note: vscode-textmate merges adjacent tokens with the same color,
      // so the opening " and string text may appear as one token (e.g. '"hello world"').
      // We use a helper that finds ANY token whose text contains the target substring.
      test('string text is colored as a string', function () {
        const strColor = themeName === 'Dark Modern' ? '#ce9178' : '#a31515';
        const toks = tokenColors('puts "hello world"');
        const strTok = toks.find(t => t.text.includes('hello'));
        assert.ok(strTok, 'token containing "hello" not found');
        assert.strictEqual(strTok.color, strColor, 'string text must have the string color');
      });

      test('variable $name inside string keeps variable color (not string color)', function () {
        const strColor = themeName === 'Dark Modern' ? '#ce9178' : '#a31515';
        const toks = tokenColors('puts "hello $name"');
        // tokenizeLine2 merges $name into one token (variable color, different from string color)
        const varTok = toks.find(t => t.text.includes('$name'));
        assert.ok(varTok, '"$name" token not found');
        assert.notStrictEqual(varTok.color, strColor, '$name must not have string color');
      });

      test('"${tutu}" variable inside string keeps variable color', function () {
        const strColor = themeName === 'Dark Modern' ? '#ce9178' : '#a31515';
        const toks = tokenColors('puts "toto ${tutu}"');
        // tokenizeLine2 merges ${tutu} into one token (variable color, different from string color)
        const varTok = toks.find(t => t.text.includes('${tutu}'));
        assert.ok(varTok, '"${tutu}" token not found');
        assert.notStrictEqual(varTok.color, strColor, '${tutu} must not have string color');
      });

      test('[command] inside string is not colored as string', function () {
        const strColor = themeName === 'Dark Modern' ? '#ce9178' : '#a31515';
        const toks = tokenColors('puts "result: [expr {1+1}]"');
        // tokenizeLine2 merges [expr... into one token; find any token starting with '['
        const cmdTok = toks.find(t => t.text.trim().startsWith('['));
        assert.ok(cmdTok, 'command substitution token not found');
        assert.notStrictEqual(cmdTok.color, strColor, '[expr...] must not have string color');
      });
    });
  }
});
