import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const snippets: Record<string, { prefix: string | string[]; body: string[] }> = JSON.parse(
  fs.readFileSync(path.join(root, 'snippets', 'tcl.json'), 'utf8'),
);

/** Expands a VS Code snippet body with its default values (tabstops, placeholders, variables, `\$`). */
function expandSnippet(body: string[]): string {
  const values: Record<string, string> = {};
  const parse = (src: string): string => {
    let out = '';
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === '\\' && '$}\\'.includes(src[i + 1] ?? '')) {
        out += src[++i];
        continue;
      }
      if (c !== '$') {
        out += c;
        continue;
      }
      const rest = src.slice(i);
      let m = /^\$(\d+)/.exec(rest) ?? /^\$\{(\d+)\}/.exec(rest);
      if (m) {
        out += values[m[1]] ?? '';
        i += m[0].length - 1;
        continue;
      }
      m = /^\$([A-Z_]+)/.exec(rest);
      if (m) {
        out += 'file';
        i += m[0].length - 1;
        continue;
      }
      m = /^\$\{(\d+):/.exec(rest);
      if (!m) {
        throw new Error(`unescaped $ at ${i}: ${src}`);
      }
      let depth = 1;
      let j = i + m[0].length;
      for (; j < src.length; j++) {
        if (src[j] === '\\') {
          j++;
        } else if (src[j] === '{' && src[j - 1] === '$') {
          depth++;
        } else if (src[j] === '}' && --depth === 0) {
          break;
        }
      }
      const value = parse(src.slice(i + m[0].length, j));
      values[m[1]] = value;
      out += value;
      i = j;
    }
    return out;
  };
  return parse(body.join('\n'));
}

suite('snippets', () => {
  test('prefixes are unique', () => {
    const prefixes = Object.values(snippets).flatMap((s) => s.prefix);
    assert.deepStrictEqual(prefixes.filter((p, i) => prefixes.indexOf(p) !== i), []);
  });

  for (const [name, snippet] of Object.entries(snippets)) {
    test(`"${name}" has a valid snippet body`, () => {
      assert.doesNotThrow(() => expandSnippet(snippet.body));
    });
  }
});

suite('snippets with real tclsh', function () {
  this.timeout(20000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });

  for (const [name, snippet] of Object.entries(snippets)) {
    test(`"${name}" expands to a complete Tcl script`, function () {
      if (!tclsh) {
        this.skip();
      }
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-snippet-'));
      const file = path.join(dir, 'snippet.tcl');
      fs.writeFileSync(file, expandSnippet(snippet.body));
      const check = 'set f [open [lindex $argv 0]]; puts [info complete [read $f]]; close $f';
      const checker = path.join(dir, 'check.tcl');
      fs.writeFileSync(checker, check);
      const out = execFileSync(tclsh!, [checker, file], { encoding: 'utf8' }).trim();
      assert.strictEqual(out, '1', `incomplete script:\n${fs.readFileSync(file, 'utf8')}`);
    });
  }
});
