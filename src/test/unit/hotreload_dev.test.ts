import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client, resolveInterpreter } from './dapClient';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Reported on a real project: valid code was rejected, and unchanged procs were reloaded.
const SRC = [
  'oo::class create FillStore {',
  '    method Other {} { return other }',
  '}',
  'oo::define FillStore method CheckLetters {letters items} {',
  '    # transform AB C D => ABCD',
  '    set letters [join [lsort [split [join $letters ""] ""]] ""]',
  '    set length [string length $letters]',
  '    set order "ABCDEFGHIJ"',
  '    set match [string range $order 0 [expr {$length - 1}]]',
  '    if {$match ne $letters} {',
  '        set msg "missing -- $letters != $match" \\',
  '            ; set x 1',
  '    }',
  '    return $letters',
  '}',
  'oo::define FillStore export CheckLetters',
  'proc cont {a} {',
  '    return [string cat $a \\',
  '        x]',
  '}',
  'FillStore create z',
  'puts ready',
  'for {set i 0} {$i < 200} {incr i} { z CheckLetters {B A} {} ; cont 1; after 25 }',
  '',
].join('\n');

suite('Hot reload, reported cases (real tclsh)', function () {
  this.timeout(30000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let client: Client;
  let dir: string;
  let file: string;
  setup(function () {
    if (!tclsh) {
      this.skip();
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotdev-'));
    file = path.join(dir, 'p.tcl');
    fs.writeFileSync(file, SRC);
    client = new Client();
  });
  teardown(async () => {
    if (client) {
      await client.request('disconnect', {}).catch(() => undefined);
      client.session.dispose();
      client.terminal?.kill();
    }
    await wait(300);
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows: the ended program may still hold its folder; the OS cleans the temp folder.
      }
    }
  });

  const reload = async () => (await client.request('tclHotReload', { path: file })).body as {
    reloaded: Array<{ name: string }>; unchanged: number; errors: Array<{ message: string }>;
  };

  test('a method with [join $x ""] and continued lines reloads when changed, and not when unchanged', async () => {
    await client.start({ program: file, interpreterPath: tclsh });
    await client.waitOutput(() => /ready/.test(client.output('stdout')));
    // Nothing changed: nothing reloaded, no error.
    let r = await reload();
    assert.deepStrictEqual(r.errors, []);
    assert.deepStrictEqual(r.reloaded, []);
    // One line changed in the method: only it is reloaded.
    fs.writeFileSync(file, SRC.replace('set order "ABCDEFGHIJ"', 'set order "ABCDEFGHIJK"'));
    r = await reload();
    assert.deepStrictEqual(r.errors, []);
    assert.deepStrictEqual(r.reloaded.map((x) => x.name), ['CheckLetters']);
  });

  test('lines inserted above: nothing is reported as reloaded', async () => {
    await client.start({ program: file, interpreterPath: tclsh });
    await client.waitOutput(() => /ready/.test(client.output('stdout')));
    fs.writeFileSync(file, '# a\n# b\n' + SRC);
    const r = await reload();
    assert.deepStrictEqual(r.errors, []);
    assert.deepStrictEqual(r.reloaded, []);
  });

  test('a real syntax error is still reported', async () => {
    await client.start({ program: file, interpreterPath: tclsh });
    await client.waitOutput(() => /ready/.test(client.output('stdout')));
    fs.writeFileSync(file, SRC.replace('return $letters', 'set q "abc"def\n    return $letters'));
    const r = await reload();
    assert.strictEqual(r.errors.length, 1);
    assert.deepStrictEqual(r.reloaded, []);
  });
});
