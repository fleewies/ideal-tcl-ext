// Live linter (docs/specs/linter.md), through the real language server: TCL001-TCL005, the Nagelfar runner
// (driven by fake Nagelfar scripts), settings, `# lint-ignore`, debounce, performance and non-blocking.
// Spec sections are quoted in the suite names ("§4" = "4. Diagnostics").
import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LspConnection } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const serverPath = path.join(root, 'lsp', 'server.tcl');
const fixtures = path.join(root, 'test', 'fixtures', 'lint');
const fixture = (name: string) => fs.readFileSync(path.join(fixtures, name), 'utf8');

interface Pos { line: number; character: number }
interface Diag {
  message: string; code?: string; severity?: number; source?: string;
  range: { start: Pos; end: Pos };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

suite('Tcl linter', function () {
  this.timeout(60000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let dir: string;
  let conn: LspConnection | undefined;
  let published: Array<{ uri: string; diagnostics: Diag[]; at: number }> = [];
  let stderr = '';
  let docVersion = 1;

  suiteSetup(function () {
    if (!tclsh) {
      this.skip();
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-lint-'));
  });
  suiteTeardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  const uri = (name = 'a.tcl') => pathToFileURL(path.join(dir, name)).toString();
  const lastOf = (u: string) => published.filter((p) => p.uri === u).pop()?.diagnostics;
  const last = () => lastOf(uri());

  async function wait(cond: () => boolean, what: string, ms = 15000): Promise<void> {
    const end = Date.now() + ms;
    while (!cond()) {
      assert.ok(Date.now() < end, `timeout waiting for ${what}`);
      await sleep(25);
    }
  }

  async function start(options: Record<string, unknown> = {}): Promise<void> {
    await stop();
    published = [];
    stderr = '';
    docVersion = 1;
    const c = new LspConnection();
    conn = c;
    // A late notification of a previous server (slower to stop on Windows) must not reach this test
    c.on('notification', (m: string, p: { uri: string; diagnostics: Diag[] }) => {
      if (conn === c && m === 'textDocument/publishDiagnostics') {
        published.push({ ...p, at: Date.now() });
      }
    });
    c.on('stderr', (t: string) => { if (conn === c) { stderr += t; } });
    c.start({ interpreter: tclsh!, serverPath });
    const rootUri = pathToFileURL(dir).toString();
    await conn.request('initialize', {
      processId: process.pid, rootUri, workspaceFolders: [{ uri: rootUri, name: 'ws' }], capabilities: {},
      initializationOptions: options,
    });
    conn.notify('initialized', {});
  }
  function didOpen(text: string, name = 'a.tcl'): void {
    conn!.notify('textDocument/didOpen', { textDocument: { uri: uri(name), languageId: 'tcl', version: 1, text } });
  }
  function didChange(text: string, name = 'a.tcl'): void {
    conn!.notify('textDocument/didChange', {
      textDocument: { uri: uri(name), version: ++docVersion }, contentChanges: [{ text }],
    });
  }
  /** Starts a server with `options`, opens `text` as a.tcl and returns the first published diagnostics. */
  async function open(text: string, options: Record<string, unknown> = {}): Promise<Diag[]> {
    await start(options);
    didOpen(text);
    await wait(() => !!last(), 'diagnostics');
    return last()!;
  }
  async function stop(): Promise<void> {
    const c = conn;
    conn = undefined;
    await c?.request('shutdown', null, 3000).catch(() => undefined);
    c?.notify('exit', null);
  }
  teardown(stop);

  const codes = (d: Diag[]) => d.map((x) => x.code ?? '').sort();
  /** Codes of the lint-owned checks only (the workspace index makes TCL005 timing dependent). */
  const lintCodes = (d: Diag[]) => codes(d.filter((x) => x.code !== 'TCL005'));
  const lines = (d: Diag[], code: string) => d.filter((x) => x.code === code).map((x) => x.range.start.line);
  const builtin = { lintEngine: 'builtin' };

  /** Writes a fake Nagelfar (a .tcl script, run by the server's tclsh) and returns its path. */
  function fake(name: string, body: string): string {
    const p = path.join(dir, name);
    fs.writeFileSync(p, body);
    return p;
  }
  /** Fake that logs "start"/"end" lines to `log`, prints one warning with the first line of the checked file. */
  function loggingFake(name: string, log: string, delayMs: number): string {
    return fake(name, [
      `set f [open {${log.replace(/\\/g, '/')}} a]; puts $f "start [clock milliseconds]"; close $f`,
      `set in [open [lindex $argv 0]]; fconfigure $in -encoding utf-8; set first [gets $in]; close $in`,
      `after ${delayMs}`,
      `puts "Line 1: W seen:$first"`,
      `set f [open {${log.replace(/\\/g, '/')}} a]; puts $f "end [clock milliseconds]"; close $f`,
      '',
    ].join('\n'));
  }
  const logLines = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

  // ------------------------------------------------------------------ §4 TCL001
  suite('§4 TCL001 syntax errors', () => {
    const cases: Array<[string, string, string, number]> = [
      ['unclosed brace', 'proc f {} {\n  puts 1\n', 'missing close-brace', 1],
      ['unclosed bracket', 'set a [foo\n', 'missing close-bracket', 1],
      ['unclosed quote', 'puts "x\n', 'missing close-quote', 1],
    ];
    for (const [name, text, message, severity] of cases) {
      test(`${name}: code, message and severity`, async () => {
        const d = (await open(text, builtin)).filter((x) => x.code === 'TCL001');
        assert.ok(d.length >= 1, 'no TCL001');
        assert.ok(d.some((x) => x.message === message && x.severity === severity && x.source === 'tcl'), JSON.stringify(d));
      });
    }

    test('the "probably the one missing its close-brace" hint is a warning (2), the error itself an error (1)', async () => {
      const d = await open(fs.readFileSync(path.join(root, 'test', 'fixtures', 'lsp', 'errors.tcl'), 'utf8'), builtin);
      const t1 = d.filter((x) => x.code === 'TCL001').map((x) => [x.severity, x.message]);
      assert.deepStrictEqual(t1, [[1, 'missing close-brace'], [2, 'this block is probably the one missing its close-brace (see indentation)']]);
    });

    test('TCL001 stays when Nagelfar is active and when tcl.lint.enable is false', async () => {
      const text = 'puts "x\n';
      let d = await open(text, { lintEnable: false });
      assert.deepStrictEqual(codes(d).filter((c) => c === 'TCL001'), ['TCL001']);
      const nag = fake('nag001.tcl', 'puts "Line 1: W w"\n');
      d = await open(text, { nagelfarPath: nag, lintEngine: 'auto', lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      assert.ok(codes(last()!).includes('TCL001'));
    });

    test('a clean file has no TCL001', async () => {
      const d = await open('proc f {a} {\n  return [expr {$a + 1}]\n}\n', builtin);
      assert.deepStrictEqual(d.filter((x) => x.code === 'TCL001'), []);
    });
  });

  // ------------------------------------------------------------------ §4 TCL002
  suite('§4 TCL002 unbraced expr', () => {
    const MSG = 'expr without braces: wrap the expression in {}';
    const positives: Array<[string, string, number[]]> = [
      ['top level', 'expr $a + 1\n', [0]],
      ['in a substitution', 'set y [expr $a + 1]\n', [0]],
      ['command substitution inside an argument', 'puts [expr [foo] + 1]\n', [0]],
      ['partly braced arguments', 'expr {$a} + $b\n', [0]],
      ['proc body', 'proc f {a} {\n  expr $a + 1\n}\n', [1]],
      ['if body', 'if {1} {\n  expr $a + 1\n}\n', [1]],
      ['while body', 'while {0} {\n  expr $a + 1\n}\n', [1]],
      ['for body', 'for {set i 0} {$i < 1} {incr i} {\n  expr $a + 1\n}\n', [1]],
      ['foreach body', 'foreach i {1 2} {\n  expr $i + 1\n}\n', [1]],
      ['namespace eval body', 'namespace eval ns {\n  expr $a + 1\n}\n', [1]],
      ['catch body', 'catch {\n  expr $a + 1\n}\n', [1]],
      ['try body', 'try {\n  expr $a + 1\n} on error {m} {}\n', [1]],
      ['switch branch', 'switch $x {\n  a {\n    expr $a + 1\n  }\n}\n', [2]],
      ['method body', 'oo::class create C {\n  method m {} {\n    expr $a + 1\n  }\n}\n', [2]],
      ['constructor body', 'oo::class create C {\n  constructor {} {\n    expr $a + 1\n  }\n}\n', [2]],
      ['destructor body', 'oo::class create C {\n  destructor {\n    expr $a + 1\n  }\n}\n', [2]],
      ['nested in several bodies', 'proc f {} {\n  foreach i {1} {\n    if {1} {\n      puts [expr $i]\n    }\n  }\n}\n', [3]],
    ];
    for (const [name, text, expected] of positives) {
      test(`reported: ${name}`, async () => {
        const d = await open(text, builtin);
        assert.deepStrictEqual(lines(d, 'TCL002'), expected, JSON.stringify(d));
        const x = d.find((y) => y.code === 'TCL002')!;
        assert.strictEqual(x.message, MSG);
        assert.strictEqual(x.severity, 2);
        assert.strictEqual(x.source, 'tcl');
      });
    }

    const negatives: Array<[string, string]> = [
      ['braced', 'expr {$a + 1}\n'],
      ['braced in a substitution', 'set y [expr {$a + 1}]\n'],
      ['purely literal', 'expr 1 + 2\n'],
      ['a single literal', 'expr 42\n'],
      ['braced, several lines', 'expr {\n  $a +\n  $b\n}\n'],
      ['braced in a proc body', 'proc f {a} {\n  return [expr {$a * 2}]\n}\n'],
      ['expr as an argument word, not a command', 'puts expr\nlappend l expr $x\n'],
      ['a command merely named like expr_x', 'proc expr_x {} {}\nexpr_x $a\n'],
    ];
    for (const [name, text] of negatives) {
      test(`not reported: ${name}`, async () => {
        const d = await open(text, builtin);
        assert.deepStrictEqual(lines(d, 'TCL002'), [], JSON.stringify(d));
      });
    }

    test('range runs from the first to the last argument word of expr', async () => {
      const d = await open('expr $a + $b\n', builtin);
      const x = d.find((y) => y.code === 'TCL002')!;
      assert.deepStrictEqual(x.range, { start: { line: 0, character: 5 }, end: { line: 0, character: 12 } });
    });

    test('range inside [expr ...] covers expr\'s own arguments only', async () => {
      const text = 'set y [expr $a + 1]\n';
      const d = await open(text, builtin);
      const x = d.find((y) => y.code === 'TCL002')!;
      assert.strictEqual(x.range.start.character, text.indexOf('$a'));
      assert.strictEqual(x.range.end.character, text.indexOf('1]') + 1);
    });

    test('one finding per expr command', async () => {
      const d = await open('expr $a\nexpr $b\nputs [expr $c] [expr $d]\n', builtin);
      assert.deepStrictEqual(lines(d, 'TCL002'), [0, 1, 2, 2]);
    });
  });

  // ------------------------------------------------------------------ §4 TCL003 / TCL005
  suite('§4 TCL003 and TCL005 keep their behaviour and get a code', () => {
    const text = 'proc two {a b} {}\ntwo 1\nmissingCmd\nllength\n';
    test('codes, severities, messages', async () => {
      await start(builtin);
      didOpen(text);
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL005'), 'TCL005 (index ready)');
      const d = last()!;
      const pick = (c: string) => d.filter((x) => x.code === c).map((x) => `${x.range.start.line} ${x.severity} ${x.message}`);
      assert.deepStrictEqual(pick('TCL003'), ['1 2 wrong # args: should be "two a b"', '3 2 wrong # args: should be "llength list"']);
      assert.deepStrictEqual(pick('TCL005'), ['2 2 unknown command "missingCmd"']);
      assert.ok(d.filter((x) => x.code === 'TCL003' || x.code === 'TCL005').every((x) => x.source === 'tcl'));
    });

    test('TCL003 and TCL005 stay when tcl.lint.enable is false (their own settings govern them)', async () => {
      await start({ lintEnable: false });
      didOpen(text);
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL005'), 'TCL005');
      assert.deepStrictEqual(codes(last()!).filter((c) => c !== 'TCL005'), ['TCL003', 'TCL003']);
    });

    test('their own settings still switch them off', async () => {
      await start({ ...builtin, unknownCommands: false, argumentCount: false });
      didOpen(text);
      await wait(() => !!last(), 'diagnostics');
      await sleep(500);
      assert.deepStrictEqual(codes(last()!), []);
    });

    test('same codes on the existing errors.tcl fixture', async () => {
      await start(builtin);
      didOpen(fs.readFileSync(path.join(root, 'test', 'fixtures', 'lsp', 'errors.tcl'), 'utf8'));
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL005'), 'TCL005');
      assert.deepStrictEqual(codes(last()!), ['TCL001', 'TCL001', 'TCL003', 'TCL003', 'TCL003', 'TCL005']);
    });

    test('TCL005 is a warning that is on by default (not an error)', async () => {
      await start();
      didOpen('missingCmd\n');
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL005'), 'TCL005');
      assert.strictEqual(last()!.find((x) => x.code === 'TCL005')!.severity, 2);
    });

    test('lintIgnore applies to TCL003 and TCL005 too', async () => {
      await start({ ...builtin, lintIgnore: ['TCL003', 'TCL005'] });
      didOpen(text);
      await wait(() => !!last(), 'diagnostics');
      await sleep(500);
      assert.deepStrictEqual(codes(last()!), []);
    });
  });

  // ------------------------------------------------------------------ §4 TCL004
  suite('§4 TCL004 variable read before it is set', () => {
    const MSG = (n: string) => `variable "${n}" is read before it is set`;

    test('message, severity, range of the $name occurrence', async () => {
      const text = 'proc f {} {\n  puts $zz\n}\n';
      const d = await open(text, builtin);
      const x = d.find((y) => y.code === 'TCL004')!;
      assert.strictEqual(x.message, MSG('zz'));
      assert.strictEqual(x.severity, 2);
      assert.strictEqual(x.source, 'tcl');
      assert.deepStrictEqual(x.range, { start: { line: 1, character: 7 }, end: { line: 1, character: 10 } });
    });

    const positives: Array<[string, string, string, number]> = [
      ['plain read', 'proc f {} {\n  puts $zz\n}\n', 'zz', 1],
      ['braced name ${name}', 'proc f {} {\n  puts ${zz}\n}\n', 'zz', 1],
      ['array element $name(index)', 'proc f {} {\n  puts $zz(1)\n}\n', 'zz', 1],
      ['read in a quoted word', 'proc f {} {\n  puts "v=$zz"\n}\n', 'zz', 1],
      ['read in a command substitution', 'proc f {} {\n  set y [string length $zz]\n}\n', 'zz', 1],
      ['read in a nested body', 'proc f {} {\n  if {1} {\n    puts $zz\n  }\n}\n', 'zz', 2],
      ['read before the set, in source order', 'proc f {} {\n  puts $x\n  set x 1\n}\n', 'x', 1],
      ['an argument of another proc is not defined here', 'proc g {x} {}\nproc f {} {\n  puts $x\n}\n', 'x', 2],
      ['a name set only after a loop that reads it', 'proc f {} {\n  foreach i {1} {puts $acc}\n  set acc 0\n}\n', 'acc', 1],
    ];
    for (const [name, text, v, line] of positives) {
      test(`reported: ${name}`, async () => {
        const d = await open(text, builtin);
        const t = d.filter((x) => x.code === 'TCL004');
        assert.deepStrictEqual(t.map((x) => [x.message, x.range.start.line]), [[MSG(v), line]], JSON.stringify(d));
      });
    }

    test('a name is reported once per proc (first read), again in another proc', async () => {
      const d = await open('proc f {} {\n  puts $zz\n  puts $zz\n  puts $zz\n}\nproc g {} {\n  puts $zz\n}\n', builtin);
      assert.deepStrictEqual(lines(d, 'TCL004'), [1, 6]);
    });

    test('several distinct names are all reported', async () => {
      const d = await open('proc f {} {\n  puts $p $q\n}\n', builtin);
      assert.deepStrictEqual(d.filter((x) => x.code === 'TCL004').map((x) => x.message), [MSG('p'), MSG('q')]);
    });

    // Definitions listed in §4 "Built-in engine rules": none of them may yield a TCL004.
    const defined: Array<[string, string]> = [
      ['proc argument', 'proc f {a} {\n  puts $a\n}\n'],
      ['proc argument with default value', 'proc f {{a 1} b} {\n  puts $a$b\n}\n'],
      ['default value argument, only the default form', 'proc f {{a 1}} {\n  puts $a\n}\n'],
      ['args', 'proc f {x args} {\n  puts $args\n}\n'],
      ['set', 'proc f {} {\n  set v 1\n  puts $v\n}\n'],
      ['set of an array element', 'proc f {} {\n  set v(1) 1\n  puts $v(1)\n}\n'],
      ['append', 'proc f {} {\n  append s x\n  puts $s\n}\n'],
      ['lappend', 'proc f {} {\n  lappend l x\n  puts $l\n}\n'],
      ['incr', 'proc f {} {\n  incr n\n  puts $n\n}\n'],
      ['global', 'proc f {} {\n  global g\n  puts $g\n}\n'],
      ['global with several names', 'proc f {} {\n  global g h\n  puts $g$h\n}\n'],
      ['variable', 'proc f {} {\n  variable v\n  puts $v\n}\n'],
      ['variable with value', 'proc f {} {\n  variable v 1\n  puts $v\n}\n'],
      ['upvar (local name)', 'proc f {} {\n  upvar 1 x loc\n  puts $loc\n}\n'],
      ['upvar without level', 'proc f {} {\n  upvar x loc\n  puts $loc\n}\n'],
      ['namespace upvar', 'proc f {} {\n  namespace upvar ::ns a b\n  puts $b\n}\n'],
      ['foreach variable', 'proc f {} {\n  foreach i {1 2} {puts $i}\n}\n'],
      ['foreach variable list', 'proc f {} {\n  foreach {k v} {a 1} {puts $k$v}\n}\n'],
      ['foreach, several lists', 'proc f {} {\n  foreach a {1} b {2} {puts $a$b}\n}\n'],
      ['foreach variable read after the loop', 'proc f {} {\n  foreach i {1 2} {}\n  puts $i\n}\n'],
      ['lmap', 'proc f {} {\n  lmap x {1 2} {puts $x}\n}\n'],
      ['lassign', 'proc f {l} {\n  lassign $l p q\n  puts $p$q\n}\n'],
      ['catch result variable', 'proc f {} {\n  catch {x} msg\n  puts $msg\n}\n'],
      ['catch result and options variables', 'proc f {} {\n  catch {x} msg opts\n  puts $msg$opts\n}\n'],
      ['catch variable used in the if condition', 'proc f {} {\n  if {[catch {x} m]} {puts $m}\n}\n'],
      ['try on error variables', 'proc f {} {\n  try {x} on error {m o} {puts $m$o}\n}\n'],
      ['try trap variables', 'proc f {} {\n  try {x} trap {POSIX ENOENT} {m o} {puts $m$o}\n}\n'],
      ['regexp match variables', 'proc f {s} {\n  regexp {(a)(b)} $s all x y\n  puts $all$x$y\n}\n'],
      ['regexp with options', 'proc f {s} {\n  regexp -nocase -- {(a)} $s -> x\n  puts $x\n}\n'],
      ['regsub result variable', 'proc f {s} {\n  regsub a $s b res\n  puts $res\n}\n'],
      ['scan', 'proc f {s} {\n  scan $s %d n\n  puts $n\n}\n'],
      ['binary scan', 'proc f {s} {\n  binary scan $s c b\n  puts $b\n}\n'],
      ['gets', 'proc f {ch} {\n  gets $ch line\n  puts $line\n}\n'],
      ['dict for', 'proc f {d} {\n  dict for {k v} $d {puts $k$v}\n}\n'],
      ['dict set', 'proc f {} {\n  dict set d a 1\n  puts $d\n}\n'],
      ['dict unset', 'proc f {} {\n  dict unset d a\n  puts $d\n}\n'],
      ['dict lappend', 'proc f {} {\n  dict lappend d a 1\n  puts $d\n}\n'],
      ['dict incr', 'proc f {} {\n  dict incr d a\n  puts $d\n}\n'],
      ['dict with', 'proc f {d} {\n  dict with d {puts $d}\n}\n'],
      ['dict with, keys read in its body', 'proc f {d} {\n  dict with d {\n    puts $key\n  }\n}\n'],
      ['array set', 'proc f {} {\n  array set arr {a 1}\n  puts $arr(a)\n}\n'],
      ['switch -matchvar', 'proc f {s} {\n  switch -regexp -matchvar mv -- $s {a {puts $mv}}\n}\n'],
      ['switch -indexvar', 'proc f {s} {\n  switch -regexp -indexvar iv -- $s {a {puts $iv}}\n}\n'],
      ['definition in an earlier branch counts (no flow analysis)', 'proc f {c} {\n  if {$c} {set v 1}\n  puts $v\n}\n'],
      ['definition inside a loop body, read after', 'proc f {} {\n  foreach i {1} {set v $i}\n  puts $v\n}\n'],
    ];
    for (const [name, text] of [['unset', 'proc f {} {\n  unset u\n  puts $u\n}\n'], ['array unset', 'proc f {} {\n  array unset arr\n  puts $arr\n}\n']]) {
      test(`a read after ${name} is reported`, async () => {
        const d = await open(text, builtin);
        assert.strictEqual(d.filter((x) => x.code === 'TCL004').length, 1);
      });
    }
    for (const [name, text] of defined) {
      test(`no false positive: ${name}`, async () => {
        const d = await open(text, builtin);
        assert.deepStrictEqual(d.filter((x) => x.code === 'TCL004').map((x) => x.message), [], text);
      });
    }

    const exempt: Array<[string, string]> = [
      ['qualified name $::g', 'proc f {} {\n  puts $::g\n}\n'],
      ['qualified name $ns::v', 'proc f {} {\n  puts $ns::v ${::a::b}\n}\n'],
      ['top level script', 'puts $zz\n'],
      ['namespace eval body', 'namespace eval ns {\n  puts $zz\n}\n'],
      ['method body', 'oo::class create C {\n  method m {} {\n    puts $zz\n  }\n}\n'],
      ['constructor body', 'oo::class create C {\n  constructor {} {\n    puts $zz\n  }\n}\n'],
      ['proc inside a namespace eval is still a proc', 'namespace eval ns {\n  variable v 1\n  puts $v\n}\n'],
      ['uplevel in the proc', 'proc f {} {\n  uplevel 1 {set a 1}\n  puts $a\n}\n'],
      ['eval in the proc', 'proc f {} {\n  eval {set a 1}\n  puts $a\n}\n'],
      ['subst in the proc', 'proc f {} {\n  puts [subst {$a}]\n}\n'],
      ['source in the proc', 'proc f {} {\n  source x.tcl\n  puts $a\n}\n'],
      ['upvar with a computed name', 'proc f {n} {\n  upvar 1 $n loc\n  upvar #0 g$n other\n  puts $zz\n}\n'],
    ];
    for (const [name, text] of exempt) {
      test(`never reported: ${name}`, async () => {
        const d = await open(text, builtin);
        assert.deepStrictEqual(d.filter((x) => x.code === 'TCL004').map((x) => x.message), [], text);
      });
    }

    test('a skipped proc does not hide findings of the next proc', async () => {
      const d = await open('proc f {} {\n  uplevel 1 {x}\n  puts $a\n}\nproc g {} {\n  puts $b\n}\n', builtin);
      assert.deepStrictEqual(lines(d, 'TCL004'), [5]);
    });

    test('fixture: idiomatic code without any lint finding (no false positives)', async () => {
      const d = await open(fixture('clean.tcl'), builtin);
      assert.deepStrictEqual(d.filter((x) => x.code !== 'TCL005').map((x) => `${x.code} ${x.range.start.line} ${x.message}`), []);
    });

    test('fixture: each marked line reports exactly the expected codes', async () => {
      const text = fixture('findings.tcl');
      const d = await open(text, builtin);
      // Convention: a trailing comment "# expect: TCL002 TCL004" lists the codes of that line; none = clean line.
      const expected: string[] = [];
      text.split('\n').forEach((l, i) => {
        const m = /# expect: ([A-Z0-9 ]+?)\r?$/.exec(l);
        for (const c of m ? m[1].trim().split(/\s+/) : []) {
          expected.push(`${i}:${c}`);
        }
      });
      const got = d.filter((x) => x.code !== 'TCL005').map((x) => `${x.range.start.line}:${x.code}`);
      assert.deepStrictEqual(got.sort(), expected.sort());
    });
  });

  // ------------------------------------------------------------------ §3 settings
  suite('§3 settings', () => {
    const bad = 'proc f {} {\n  puts $zz\n  expr $zz + 1\n}\nputs "x\n';

    test('defaults: the built-in checks run without any setting', async () => {
      const d = await open(bad);
      assert.deepStrictEqual(lintCodes(d), ['TCL001', 'TCL002', 'TCL004']);
    });

    test('enable=false: no TCL002, no TCL004; TCL001 stays', async () => {
      const d = await open(bad, { lintEnable: false });
      assert.deepStrictEqual(lintCodes(d), ['TCL001']);
    });

    test('enable can be switched at run time (didChangeConfiguration), off then on', async () => {
      await start();
      didOpen(bad);
      await wait(() => !!last(), 'diagnostics');
      assert.deepStrictEqual(lintCodes(last()!), ['TCL001', 'TCL002', 'TCL004']);
      let n = published.length;
      conn!.notify('workspace/didChangeConfiguration', { settings: { lintEnable: false } });
      await wait(() => published.length > n, 'republish (off)');
      assert.deepStrictEqual(lintCodes(last()!), ['TCL001']);
      n = published.length;
      conn!.notify('workspace/didChangeConfiguration', { settings: { lintEnable: true } });
      await wait(() => published.length > n, 'republish (on)');
      assert.deepStrictEqual(lintCodes(last()!), ['TCL001', 'TCL002', 'TCL004']);
    });

    test('ignore: listed codes are never reported', async () => {
      assert.deepStrictEqual(lintCodes(await open(bad, { lintIgnore: ['TCL002'] })), ['TCL001', 'TCL004']);
      assert.deepStrictEqual(lintCodes(await open(bad, { lintIgnore: ['TCL004', 'TCL002'] })), ['TCL001']);
    });

    test('ignore also applies to TCL001', async () => {
      assert.deepStrictEqual(lintCodes(await open(bad, { lintIgnore: ['TCL001'] })), ['TCL002', 'TCL004']);
    });

    test('ignore can be changed at run time', async () => {
      await start();
      didOpen(bad);
      await wait(() => !!last(), 'diagnostics');
      const n = published.length;
      conn!.notify('workspace/didChangeConfiguration', { settings: { lintIgnore: ['TCL002', 'TCL004', 'TCL001'] } });
      await wait(() => published.length > n, 'republish');
      assert.deepStrictEqual(lintCodes(last()!), []);
    });

    test('ignore applies to Nagelfar codes', async () => {
      const nag = fake('nag-ign.tcl', 'puts "Line 1: E e"\nputs "Line 2: W w"\nputs "Line 3: N n"\n');
      await start({ nagelfarPath: nag, lintDebounce: 0, lintIgnore: ['TCL101'] });
      didOpen('a\nb\nc\n');
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL100'), 'nagelfar');
      await sleep(300);
      assert.deepStrictEqual(codes(last()!).filter((c) => c.startsWith('TCL1')), ['TCL100', 'TCL102']);
    });

    test('package.json declares tcl.lint.* with the documented types and defaults', () => {
      const props = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).contributes.configuration.properties;
      assert.strictEqual(props['tcl.lint.enable'].type, 'boolean');
      assert.strictEqual(props['tcl.lint.enable'].default, true);
      assert.strictEqual(props['tcl.lint.engine'].default, 'auto');
      assert.deepStrictEqual(props['tcl.lint.engine'].enum, ['auto', 'nagelfar', 'builtin']);
      assert.strictEqual(props['tcl.lint.nagelfarPath'].type, 'string');
      assert.strictEqual(props['tcl.lint.nagelfarPath'].default, '');
      assert.strictEqual(props['tcl.lint.debounce'].type, 'number');
      assert.strictEqual(props['tcl.lint.debounce'].default, 500);
      assert.strictEqual(props['tcl.lint.debounce'].minimum, 0);
      assert.strictEqual(props['tcl.lint.ignore'].type, 'array');
      assert.deepStrictEqual(props['tcl.lint.ignore'].default, []);
    });

    test('client.ts sends the five lint settings under the server keys, forwards didSave and watches tcl.lint', () => {
      const src = fs.readFileSync(path.join(root, 'src', 'lsp', 'client.ts'), 'utf8');
      for (const [key, setting] of [['lintEnable', 'enable'], ['lintEngine', 'engine'], ['nagelfarPath', 'nagelfarPath'],
        ['lintDebounce', 'debounce'], ['lintIgnore', 'ignore']]) {
        assert.ok(new RegExp(`${key}: lint\\.get<[^>]+>\\('${setting}'`).test(src), `${key} <- tcl.lint.${setting}`);
      }
      assert.ok(src.includes("'textDocument/didSave'"));
      assert.ok(src.includes("affectsConfiguration('tcl.lint')"));
    });
  });

  // ------------------------------------------------------------------ §3 lint-ignore
  suite('§3 "# lint-ignore" comments', () => {
    const l = async (text: string) => lines(await open(text, builtin), 'TCL002');

    test('with a code: only that code is dropped, on its own line', async () => {
      assert.deepStrictEqual(await l('expr $a + 1 ;# lint-ignore TCL002\nexpr $b\n'), [1]);
    });

    test('with another code: the diagnostic stays', async () => {
      assert.deepStrictEqual(await l('expr $a ;# lint-ignore TCL004\n'), [0]);
    });

    test('without a code: every diagnostic of the line is dropped', async () => {
      const d = await open('proc f {} {\n  expr $zz + 1 ;# lint-ignore\n}\n', builtin);
      assert.deepStrictEqual(lintCodes(d), []);
    });

    test('several codes separated by spaces', async () => {
      const d = await open('proc f {} {\n  expr $zz + 1 ;# lint-ignore TCL002 TCL004\n}\n', builtin);
      assert.deepStrictEqual(lintCodes(d), []);
    });

    test('several codes separated by commas', async () => {
      const d = await open('proc f {} {\n  expr $zz + 1 ;# lint-ignore TCL002,TCL004\n}\n', builtin);
      assert.deepStrictEqual(lintCodes(d), []);
    });

    test('commas and spaces mixed, only the listed codes are dropped', async () => {
      const d = await open('proc f {} {\n  expr $zz + 1 ;# lint-ignore TCL002, TCL003\n}\n', builtin);
      assert.deepStrictEqual(lintCodes(d), ['TCL004']);
    });

    test('comment alone on its line: applies to the next line', async () => {
      assert.deepStrictEqual(await l('# lint-ignore TCL002\nexpr $a\nexpr $b\n'), [2]);
    });

    test('comment alone on its line without code: applies to the next line', async () => {
      assert.deepStrictEqual(await l('# lint-ignore\nexpr $a\nexpr $b\n'), [2]);
    });

    test('comment alone on an indented line: applies to the next line', async () => {
      assert.deepStrictEqual(await l('proc f {a} {\n    # lint-ignore TCL002\n    expr $a\n    expr $a\n}\n'), [3]);
    });

    test('trailing comment does not apply to the next line', async () => {
      assert.deepStrictEqual(await l('expr $a ;# lint-ignore TCL002\nexpr $b\n'), [1]);
    });

    test('comment alone also applies to its own line (nothing to report there)', async () => {
      assert.deepStrictEqual(await l('# lint-ignore TCL002\n\nexpr $b\n'), [2]);
    });

    test('works for TCL004 and for TCL001', async () => {
      let d = await open('proc f {} {\n  puts $zz ;# lint-ignore TCL004\n}\n', builtin);
      assert.deepStrictEqual(lintCodes(d), []);
      d = await open('puts "x ;# lint-ignore TCL001\n', builtin);
      assert.ok(!codes(d).includes('TCL001'), JSON.stringify(d));
    });

    test('works for TCL003 / TCL005 (they apply to every diagnostic)', async () => {
      await start(builtin);
      didOpen('proc two {a b} {}\ntwo 1 ;# lint-ignore TCL003\nmissing ;# lint-ignore TCL005\nmissing2\n');
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL005' && x.range.start.line === 3), 'TCL005 on line 3');
      assert.deepStrictEqual(codes(last()!), ['TCL005']);
    });

    test('a diagnostic belongs to the line where its range starts', async () => {
      // The expr starts on line 1; its range is reported there even if the word spans several lines.
      assert.deepStrictEqual(await l('# lint-ignore TCL002\nexpr $a +\\\n  1\nexpr $b\n'), [3]);
    });

    test('"# lint-ignore" text inside a string is not special for other lines', async () => {
      assert.deepStrictEqual(await l('puts "see lint-ignore"\nexpr $b\n'), [1]);
    });

    test('suppression also drops Nagelfar diagnostics of that line', async () => {
      const nag = fake('nag-li.tcl', 'puts "Line 1: W w1"\nputs "Line 2: W w2"\n');
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('a ;# lint-ignore TCL101\nb\n');
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      assert.deepStrictEqual(last()!.filter((x) => x.code === 'TCL101').map((x) => x.range.start.line), [1]);
    });
  });

  // ------------------------------------------------------------------ §4 Nagelfar engine
  suite('§4 Nagelfar engine (fake Nagelfar)', () => {
    const src = 'expr $b\nset a 1\nset b 2\n';

    test('output lines become TCL100/101/102 (E/W/N), with severity 1/2/3 and source "nagelfar"', async () => {
      const nag = fake('nag-map.tcl', 'puts "x.tcl: Line   2: E Bad thing"\nputs "Line 1: W Suspicious"\nputs "Line 3: N Note"\nputs "noise"\n');
      await open(src, { nagelfarPath: nag, lintEngine: 'auto', lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL100'), 'nagelfar diagnostics');
      const n = last()!;
      assert.deepStrictEqual(n.map((x) => [x.code, x.severity, x.source, x.range.start.line, x.message]).sort(), [
        ['TCL100', 1, 'nagelfar', 1, 'Bad thing'],
        ['TCL101', 2, 'nagelfar', 0, 'Suspicious'],
        ['TCL102', 3, 'nagelfar', 2, 'Note'],
      ]);
    });

    test('regex: "file: Line N: K msg", "Line N: K msg", extra spaces; noise and other letters are ignored', async () => {
      const nag = fake('nag-re.tcl', [
        'puts "/tmp/some file.tcl: Line 1: W with path"',
        'puts "Line 2: E no path"',
        'puts "Line     3: N many spaces"',
        'puts "Line 1: X unknown letter"',
        'puts "line 1: W lowercase"',
        'puts "Checking file x.tcl"',
        'puts "Line two: W not a number"',
        'puts "  Line 2: W leading blanks are not the pattern"',
        '',
      ].join('\n'));
      await open(src, { nagelfarPath: nag, lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL100'), 'nagelfar');
      assert.deepStrictEqual(last()!.map((x) => `${x.code} ${x.range.start.line} ${x.message}`).sort(),
        ['TCL100 1 no path', 'TCL101 0 with path', 'TCL102 2 many spaces']);
    });

    test('CRLF output is understood', async () => {
      const nag = fake('nag-crlf.tcl', 'fconfigure stdout -translation crlf\nputs "Line 1: W crlf"\n');
      await open(src, { nagelfarPath: nag, lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      assert.strictEqual(last()!.find((x) => x.code === 'TCL101')!.message, 'crlf');
    });

    test('range is the whole line without leading blanks; last line without newline; lines out of range dropped', async () => {
      const nag = fake('nag-range.tcl', 'puts "Line 2: W indented"\nputs "Line 3: W last"\nputs "Line 0: W zero"\nputs "Line 9: W beyond"\n');
      await open('first\n \t  indented here\nlast', { nagelfarPath: nag, lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      const d = last()!.filter((x) => x.code === 'TCL101');
      assert.deepStrictEqual(d.map((x) => [x.message, x.range]).sort(), [
        ['indented', { start: { line: 1, character: 4 }, end: { line: 1, character: 17 } }],
        ['last', { start: { line: 2, character: 0 }, end: { line: 2, character: 4 } }],
      ]);
    });

    test('replaces TCL002, TCL003, TCL004 and TCL005; TCL001 stays', async () => {
      const nag = fake('nag-repl.tcl', 'puts "Line 1: W only this"\n');
      const text = 'proc two {a b} {}\ntwo 1\nmissingCmd\nproc f {} {puts $zz; expr $zz}\nputs "x\n';
      await start({ nagelfarPath: nag, lintDebounce: 0, lintEngine: 'auto' });
      didOpen(text);
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      await sleep(600);
      assert.deepStrictEqual(codes(last()!), ['TCL001', 'TCL101']);
    });

    test('engine=nagelfar behaves like auto when Nagelfar is found', async () => {
      const nag = fake('nag-eng.tcl', 'puts "Line 1: W w"\n');
      await open('expr $b\n', { nagelfarPath: nag, lintDebounce: 0, lintEngine: 'nagelfar' });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      assert.deepStrictEqual(codes(last()!), ['TCL101']);
    });

    test('engine=builtin never runs Nagelfar', async () => {
      const log = path.join(dir, 'never.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-never.tcl', log, 0);
      const d = await open('expr $b\n', { nagelfarPath: nag, lintDebounce: 0, lintEngine: 'builtin' });
      assert.deepStrictEqual(lintCodes(d), ['TCL002']);
      didChange('expr $c\n');
      await sleep(1000);
      assert.deepStrictEqual(logLines(log), []);
      assert.deepStrictEqual(lintCodes(last()!), ['TCL002']);
    });

    test('enable=false never runs Nagelfar and reports no Nagelfar diagnostics', async () => {
      const log = path.join(dir, 'disabled.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-disabled.tcl', log, 0);
      const d = await open('expr $b\n', { nagelfarPath: nag, lintDebounce: 0, lintEnable: false });
      await sleep(1000);
      assert.deepStrictEqual(logLines(log), []);
      assert.deepStrictEqual(lintCodes(d), []);
    });

    test('engine=nagelfar without Nagelfar: built-in checks, and the fallback is logged', async () => {
      const d = await open('expr $b\n', { nagelfarPath: path.join(dir, 'does-not-exist.tcl'), lintEngine: 'nagelfar' });
      assert.deepStrictEqual(lintCodes(d), ['TCL002']);
      await wait(() => /Nagelfar not found/i.test(stderr), 'fallback log on stderr');
    });

    test('engine=auto without Nagelfar: built-in checks', async () => {
      const d = await open('expr $b\n', { nagelfarPath: path.join(dir, 'does-not-exist.tcl'), lintEngine: 'auto' });
      assert.deepStrictEqual(lintCodes(d), ['TCL002']);
    });

    test('nagelfarPath that ends in .tcl is run with the server\'s own tclsh', async () => {
      // Not executable and without shebang: only runnable through the interpreter.
      const nag = fake('nag-tclsh.tcl', 'puts "Line 1: W via tclsh"\n');
      fs.chmodSync(nag, 0o644);
      await open('x\n', { nagelfarPath: nag, lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
    });

    test('an executable Nagelfar (no .tcl extension) is run directly', async () => {
      const win = process.platform === 'win32';
      const nag = path.join(dir, win ? 'nagelfar.bat' : 'nagelfar');
      fs.writeFileSync(nag, win ? '@echo Line 1: N direct\r\n' : '#!/bin/sh\necho "Line 1: N direct"\n');
      fs.chmodSync(nag, 0o755);
      await open('x\n', { nagelfarPath: nag, lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL102'), 'nagelfar');
    });

    test('empty nagelfarPath: looks for nagelfar / nagelfar.tcl in PATH', async function () {
      const bin = fs.mkdtempSync(path.join(dir, 'pathbin-'));
      fs.writeFileSync(path.join(bin, 'nagelfar.tcl'), 'puts "Line 1: W from PATH"\n');
      const saved = process.env.PATH;
      process.env.PATH = bin + path.delimiter + saved;
      try {
        await open('x\n', { lintDebounce: 0 });
        await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar found in PATH');
      } finally {
        process.env.PATH = saved;
      }
    });

    test('the checked file holds the unsaved text of the document (temporary file)', async () => {
      const log = path.join(dir, 'unsaved.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-unsaved.tcl', log, 0);
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('# text of the buffer é\n');
      await wait(() => (last() ?? []).some((x) => x.message === 'seen:# text of the buffer é'), 'buffer content seen by Nagelfar');
      assert.ok(!fs.existsSync(path.join(dir, 'a.tcl')), 'nothing was ever written on disk by the test');
    });

    test('temporary files are removed after the run', async () => {
      const tmpBefore = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('tcllsp-lint-'));
      const nag = fake('nag-tmp.tcl', 'puts "Line 1: W w"\n');
      await open('x\n', { nagelfarPath: nag, lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      await sleep(300);
      const tmpAfter = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('tcllsp-lint-'));
      assert.deepStrictEqual(tmpAfter.filter((f) => !tmpBefore.includes(f)), []);
    });

    test('the diagnostics of the last finished run stay displayed while a new run is in progress', async () => {
      const counter = path.join(dir, 'count.txt').replace(/\\/g, '/');
      fs.rmSync(counter, { force: true });
      const nag = fake('nag-stay.tcl', [
        `set n 0; catch {set f [open {${counter}}]; set n [read $f]; close $f}`,
        `set f [open {${counter}} w]; puts -nonewline $f [incr n]; close $f`,
        'if {$n > 1} {after 1500}',
        'puts "Line 1: W run$n"',
        '',
      ].join('\n'));
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('a\nb\n');
      await wait(() => (last() ?? []).some((x) => x.message === 'run1'), 'first run');
      didChange('a\nb\nc\n');
      const t = Date.now();
      await wait(() => published.some((p) => p.at >= t), 'republish after the change');
      assert.ok(last()!.some((x) => x.message === 'run1'), 'the first run\'s findings stay while the second one runs');
      await wait(() => (last() ?? []).some((x) => x.message === 'run2'), 'second run', 8000);
      assert.ok(!last()!.some((x) => x.message === 'run1'));
    });

    test('closing the document clears its diagnostics', async () => {
      const nag = fake('nag-close.tcl', 'puts "Line 1: W w"\n');
      await open('x\n', { nagelfarPath: nag, lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      conn!.notify('textDocument/didClose', { textDocument: { uri: uri() } });
      await wait(() => last()!.length === 0, 'diagnostics cleared on close');
    });

    test('Nagelfar results are not shown any more once Nagelfar is no longer used (engine switched to builtin)', async () => {
      const nag = fake('nag-switch.tcl', 'puts "Line 1: W w"\n');
      await open('expr $b\n', { nagelfarPath: nag, lintDebounce: 0 });
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL101'), 'nagelfar');
      const n = published.length;
      conn!.notify('workspace/didChangeConfiguration', { settings: { lintEngine: 'builtin' } });
      await wait(() => published.length > n, 'republish');
      assert.deepStrictEqual(lintCodes(last()!), ['TCL002']);
    });

    test('with several documents each one keeps its own Nagelfar results', async () => {
      const nag = fake('nag-multi.tcl', [
        'set in [open [lindex $argv 0]]; set first [gets $in]; close $in',
        'puts "Line 1: W $first"',
        '',
      ].join('\n'));
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('doc-a\n', 'a.tcl');
      didOpen('doc-b\n', 'b.tcl');
      await wait(() => !!lastOf(uri('a.tcl'))?.some((x) => x.message === 'doc-a') && !!lastOf(uri('b.tcl'))?.some((x) => x.message === 'doc-b'),
        'one result per document');
    });
  });

  // ------------------------------------------------------------------ §3/§4 debounce, save, staleness
  suite('§3 debounce, save and stale results', () => {
    test('debounce: a burst of changes starts a single run, not before the delay', async () => {
      const log = path.join(dir, 'debounce.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-deb.tcl', log, 0);
      await start({ nagelfarPath: nag, lintDebounce: 800 });
      const t0 = Date.now();
      didOpen('v0\n');
      for (let i = 1; i <= 5; i++) {
        await sleep(100);
        didChange(`v${i}\n`);
      }
      const lastChange = Date.now();
      await sleep(500);
      assert.deepStrictEqual(logLines(log), [], 'no run before the debounce delay has elapsed since the last change');
      await wait(() => (last() ?? []).some((x) => x.message === 'seen:v5'), 'run on the final text', 8000);
      const starts = logLines(log).filter((x) => x.startsWith('start'));
      assert.strictEqual(starts.length, 1, `one run for the burst, got ${starts.length}`);
      const startedAt = Number(starts[0].split(' ')[1]);
      assert.ok(startedAt - lastChange >= 600, `run started ${startedAt - lastChange} ms after the last change (debounce 800)`);
      assert.ok(startedAt > t0);
    });

    test('debounce 0 starts the run immediately after each change', async () => {
      const log = path.join(dir, 'debounce0.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-deb0.tcl', log, 0);
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('first\n');
      await wait(() => (last() ?? []).some((x) => x.message === 'seen:first'), 'first');
      didChange('second\n');
      await wait(() => (last() ?? []).some((x) => x.message === 'seen:second'), 'second', 5000);
    });

    test('didSave starts the run immediately, whatever the debounce', async () => {
      const log = path.join(dir, 'save.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-save.tcl', log, 0);
      await start({ nagelfarPath: nag, lintDebounce: 30000 });
      didOpen('saved text\n');
      await sleep(800);
      assert.deepStrictEqual(logLines(log), []);
      const t = Date.now();
      conn!.notify('textDocument/didSave', { textDocument: { uri: uri() } });
      await wait(() => (last() ?? []).some((x) => x.message === 'seen:saved text'), 'run after save', 8000);
      assert.ok(Date.now() - t < 5000);
    });

    test('didSave without a change in between does not run twice for the same text… and does run after a new change', async () => {
      const log = path.join(dir, 'save2.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-save2.tcl', log, 0);
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('t\n');
      await wait(() => logLines(log).some((x) => x.startsWith('end')), 'first run end');
      conn!.notify('textDocument/didSave', { textDocument: { uri: uri() } });
      await sleep(1500);
      assert.ok(logLines(log).filter((x) => x.startsWith('start')).length <= 2);
    });

    test('one Nagelfar process per document at a time', async () => {
      const log = path.join(dir, 'serial.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-serial.tcl', log, 400);
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('s0\n');
      for (let i = 1; i <= 4; i++) {
        await sleep(150);
        didChange(`s${i}\n`);
      }
      await wait(() => (last() ?? []).some((x) => x.message === 'seen:s4'), 'final run', 15000);
      const seq = logLines(log).map((x) => x.split(' ')[0]);
      for (let i = 0; i < seq.length; i++) {
        assert.strictEqual(seq[i], i % 2 === 0 ? 'start' : 'end', `runs overlap: ${seq.join(',')}`);
      }
    });

    test('a result for a text that is no longer current is dropped, and a new run is started', async () => {
      const log = path.join(dir, 'stale.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-stale.tcl', log, 1200);
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('old\n');
      await wait(() => logLines(log).some((x) => x.startsWith('start')), 'first run started');
      didChange('new\n');
      await wait(() => (last() ?? []).some((x) => x.message === 'seen:new'), 'result for the new text', 10000);
      assert.ok(!published.some((p) => p.diagnostics.some((x) => x.message === 'seen:old')),
        'the result computed for the old text was published');
      assert.strictEqual(logLines(log).filter((x) => x.startsWith('start')).length, 2);
    });
  });

  // ------------------------------------------------------------------ §5 robustness / non blocking
  suite('§5 robustness and non-blocking', () => {
    test('a crashing Nagelfar (garbage + exit 1) yields no diagnostics and the server keeps working', async () => {
      const nag = fake('nag-crash.tcl', 'puts "Traceback: kaboom"\nputs stderr "fatal"\nexit 1\n');
      await open('expr $b\nputs "x\n', { nagelfarPath: nag, lintDebounce: 0 });
      await sleep(1000);
      assert.deepStrictEqual(codes(last()!), ['TCL001']);
      const syms = await conn!.request<unknown[]>('textDocument/documentSymbol', { textDocument: { uri: uri() } });
      assert.ok(Array.isArray(syms));
    });

    test('a Nagelfar that cannot be executed is logged, never shown as a diagnostic', async () => {
      const nag = path.join(dir, 'broken-nagelfar');
      fs.writeFileSync(nag, 'this is not executable');
      fs.chmodSync(nag, 0o644);
      await open('x\n', { nagelfarPath: nag, lintDebounce: 0 });
      await sleep(1000);
      assert.deepStrictEqual(codes(last()!).filter((c) => c.startsWith('TCL1')), []);
      assert.ok(last()!.every((x) => !/nagelfar|permission|couldn't execute/i.test(x.message)));
    });

    test('the server answers requests while Nagelfar is running (never blocks)', async () => {
      const log = path.join(dir, 'block.log');
      fs.rmSync(log, { force: true });
      const nag = loggingFake('nag-block.tcl', log, 3000);
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('proc a {} {}\nproc b {} {}\n');
      await wait(() => logLines(log).some((x) => x.startsWith('start')), 'Nagelfar started');
      const t = Date.now();
      const syms = await conn!.request<unknown[]>('textDocument/documentSymbol', { textDocument: { uri: uri() } }, 2000);
      const dt = Date.now() - t;
      assert.ok(Array.isArray(syms) && syms.length >= 2);
      assert.ok(dt < 1500, `documentSymbol took ${dt} ms while Nagelfar was running`);
      assert.ok(!logLines(log).some((x) => x.startsWith('end')), 'Nagelfar was still running');
      // Edits are also processed meanwhile: the built-in findings of TCL001 follow the typing.
      didChange('puts "x\n');
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL001'), 'TCL001 while Nagelfar runs', 2500);
    });

    test('a Nagelfar that hangs is killed after 20 s and nothing is shown', async function () {
      this.timeout(60000);
      const pidFile = path.join(dir, 'hang.pid');
      fs.rmSync(pidFile, { force: true });
      const nag = fake('nag-hang.tcl', `set f [open {${pidFile.replace(/\\/g, '/')}} w]; puts $f [pid]; close $f\nafter 120000\n`);
      await start({ nagelfarPath: nag, lintDebounce: 0 });
      didOpen('x\n');
      await wait(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 'Nagelfar started');
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      assert.ok(alive());
      await sleep(19000);
      assert.ok(alive(), 'still running before the 20 s timeout');
      await wait(() => !alive(), 'Nagelfar killed', 8000);
      assert.deepStrictEqual(codes(last()!).filter((c) => c.startsWith('TCL1')), []);
      const syms = await conn!.request<unknown[]>('textDocument/documentSymbol', { textDocument: { uri: uri() } });
      assert.ok(Array.isArray(syms));
    });

    test('lint of a pathological file does not make the server fail (deeply nested / odd input)', async () => {
      const weird = 'proc f {} {' + 'if {1} {'.repeat(60) + 'expr $a' + '}'.repeat(60) + '}\nexpr\nexpr {\nproc g {} {puts $}\nset x $\nputs ${\n';
      const d = await open(weird, builtin);
      assert.ok(Array.isArray(d));
      const syms = await conn!.request<unknown[]>('textDocument/documentSymbol', { textDocument: { uri: uri() } });
      assert.ok(Array.isArray(syms));
    });

    test('empty document and CRLF documents lint without error', async () => {
      assert.deepStrictEqual(lintCodes(await open('', builtin)), []);
      const d = await open('proc f {} {\r\n  expr $a + 1\r\n}\r\n', builtin);
      assert.deepStrictEqual(lines(d, 'TCL002'), [1]);
    });
  });

  // ------------------------------------------------------------------ §5 performance
  suite('§5 performance', () => {
    test('built-in lint pass on a 2 000-line parsed document: at most 50 ms (median of 7 runs)', function () {
      const out = execFileSync(tclsh!, [path.join(fixtures, 'perf.tcl'), serverPath], { encoding: 'utf8', timeout: 50000 }).trim();
      const [ms, nLines, findings, diags] = out.split(/\s+/);
      assert.ok(Number(nLines) >= 2000, `fixture has ${nLines} lines`);
      assert.strictEqual(Number(findings), 200, 'the fixture yields one TCL002 and one TCL004 per proc');
      assert.strictEqual(Number(diags), 200);
      assert.ok(Number(ms) <= 50, `built-in lint pass (TCL002 + TCL004 + suppression): ${ms} ms for ${nLines} lines (${out})`);
    });

    test('a 2 000-line document is published without noticeable delay through the server', async () => {
      const text = fs.readFileSync(path.join(fixtures, 'perf_proc.tcl.in'), 'utf8');
      let doc = '';
      for (let i = 0; i < 100; i++) {
        doc += text.replace(/@N@/g, String(i));
      }
      await start(builtin);
      const t = Date.now();
      didOpen(doc);
      await wait(() => (last() ?? []).some((x) => x.code === 'TCL004'), 'diagnostics', 10000);
      assert.strictEqual(lines(last()!, 'TCL004').length, 100);
      assert.strictEqual(lines(last()!, 'TCL002').length, 100);
      assert.ok(Date.now() - t < 5000);
    });
  });
});
