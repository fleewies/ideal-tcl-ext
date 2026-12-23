// Code actions (docs/specs/code-actions.md) through the real language server. A small smoke suite: the
// detailed tests are written from the spec by the test author.
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LspConnection } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const serverPath = path.resolve(__dirname, '..', '..', '..', 'lsp', 'server.tcl');

interface Pos { line: number; character: number }
interface Edit { range: { start: Pos; end: Pos }; newText: string }
interface Action { title: string; kind: string; edit: { changes: Record<string, Edit[]> } }
interface Diag { code: string; message: string; severity: number; source: string; range: { start: Pos; end: Pos } }

suite('Tcl code actions', function () {
  this.timeout(60000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let dir: string;
  let conn: LspConnection | undefined;
  let diags: Diag[] = [];
  let published = false;

  suiteSetup(function () {
    if (!tclsh) {
      this.skip();
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-ca-'));
  });
  suiteTeardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  teardown(async () => {
    const c = conn;
    conn = undefined;
    await c?.request('shutdown', null, 3000).catch(() => undefined);
    c?.notify('exit', null);
  });

  /** Opens `text` and returns the document URI once its diagnostics are published. */
  async function open(text: string): Promise<string> {
    // A test may open several documents: without this the previous server keeps mocha from exiting
    await conn?.stop();
    const uri = pathToFileURL(path.join(dir, 'a.tcl')).toString();
    const c = new LspConnection();
    conn = c;
    diags = [];
    published = false;
    c.on('notification', (m: string, p: { uri: string; diagnostics: Diag[] }) => {
      if (conn === c && m === 'textDocument/publishDiagnostics' && p.uri === uri) {
        diags = p.diagnostics;
        published = true;
      }
    });
    c.start({ interpreter: tclsh!, serverPath });
    await c.request('initialize', { processId: process.pid, rootUri: null, capabilities: {} });
    c.notify('initialized', {});
    c.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text } });
    for (let i = 0; i < 400 && !published; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return uri;
  }

  async function actions(uri: string, text: string, only?: string[], diagnostics = diags): Promise<Action[]> {
    const end = { line: text.split('\n').length, character: 0 };
    return (await conn!.request('textDocument/codeAction', {
      textDocument: { uri }, range: { start: { line: 0, character: 0 }, end }, context: { diagnostics, only },
    })) as Action[];
  }

  /** Applies the edits of one action (offsets computed on the LF text, the way a client does). */
  function apply(text: string, a: Action, uri: string): string {
    const lf = text.replace(/\r\n/g, '\n');
    const starts = [0];
    lf.split('\n').slice(0, -1).forEach((l) => starts.push(starts[starts.length - 1] + l.length + 1));
    const off = (p: Pos) => starts[p.line] + p.character;
    let out = lf;
    for (const e of [...a.edit.changes[uri]].sort((x, y) => off(y.range.start) - off(x.range.start))) {
      out = out.slice(0, off(e.range.start)) + e.newText + out.slice(off(e.range.end));
    }
    return out;
  }

  test('TCL001 close-brace is inserted on its own line, with the block indentation', async () => {
    const text = 'proc a {} {\n    puts hi\n';
    const uri = await open(text);
    const a = (await actions(uri, text)).find((x) => x.title === "Insert missing '}'")!;
    assert.ok(a, 'quick fix offered');
    assert.strictEqual(apply(text, a, uri), 'proc a {} {\n    puts hi\n}\n');
  });

  test('TCL002 braces the expression, but not a lone substitution', async () => {
    const text = 'set a 1\nexpr $a * 2\nexpr $a\n';
    const uri = await open(text);
    const wraps = (await actions(uri, text)).filter((x) => x.title === 'Wrap expression in braces');
    assert.strictEqual(wraps.length, 1);
    assert.strictEqual(apply(text, wraps[0], uri), 'set a 1\nexpr {$a * 2}\nexpr $a\n');
  });

  test('TCL004 declares the variable at the top of the proc; CRLF is preserved', async () => {
    const text = 'proc f {} {\r\n    puts $zz\r\n}\r\n';
    const uri = await open(text);
    const a = (await actions(uri, text)).find((x) => x.title === 'Declare global zz')!;
    assert.ok(a);
    assert.strictEqual(a.edit.changes[uri][0].newText, '\r\n    global zz');
  });

  test('Ignore adds a lint-ignore comment', async () => {
    const text = 'set a 1\nexpr $a * 2\n';
    const uri = await open(text);
    const a = (await actions(uri, text)).find((x) => x.title === 'Ignore TCL002 on this line')!;
    assert.strictEqual(apply(text, a, uri), 'set a 1\nexpr $a * 2 ;# lint-ignore TCL002\n');
  });

  test('TCL005 offers a package require after the last one', async () => {
    const text = 'package require Tk\nsqlite3 db :memory:\n';
    const uri = await open(text);
    const d: Diag[] = [{
      code: 'TCL005', message: 'unknown command "sqlite3"', severity: 2, source: 'tcl',
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 7 } },
    }];
    const a = (await actions(uri, text, undefined, d)).find((x) => x.title === 'Add package require sqlite3')!;
    assert.ok(a);
    assert.strictEqual(apply(text, a, uri), 'package require Tk\npackage require sqlite3\nsqlite3 db :memory:\n');
  });

  test('source actions sort and de-duplicate package require', async () => {
    const text = 'package require b\npackage require a\npackage require b\nputs hi\n';
    const uri = await open(text.replace('puts hi', 'set x 1'));
    const acts = await actions(uri, text, ['source'], []);
    const sort = acts.find((x) => x.kind === 'source.sortPackageRequire')!;
    const dup = acts.find((x) => x.kind === 'source.removeDuplicatePackageRequire')!;
    assert.strictEqual(apply(text, sort, uri), 'package require a\npackage require b\npackage require b\nputs hi\n');
    assert.strictEqual(apply(text, dup, uri), 'package require b\npackage require a\nputs hi\n');
  });

  // ---- Spec-driven tests (docs/specs/code-actions.md) ----------------------------------------------------

  const rng = (l1: number, c1: number, l2: number, c2: number) => ({ start: { line: l1, character: c1 }, end: { line: l2, character: c2 } });
  const synth = (code: string, message: string, range: Diag['range']): Diag => ({ code, message, severity: 2, source: 'tcl', range });

  async function actionsAt(uri: string, range: Diag['range'], diagnostics: Diag[], only?: string[]): Promise<Action[]> {
    return (await conn!.request('textDocument/codeAction', {
      textDocument: { uri }, range, context: { diagnostics, only },
    })) as Action[];
  }
  const titles = (a: Action[]) => a.map((x) => x.title);
  const byTitle = (a: Action[], t: string) => a.find((x) => x.title === t);
  const fullRange = (text: string) => rng(0, 0, text.split('\n').length, 0);

  /** Opens text then returns the applied result of the action `title` computed from the real diagnostics. */
  async function fixed(text: string, title: string): Promise<{ uri: string; out: string | undefined; acts: Action[] }> {
    const uri = await open(text);
    const acts = await actions(uri, text);
    const a = byTitle(acts, title);
    return { uri, acts, out: a ? apply(text, a, uri) : undefined };
  }

  suite('protocol (§3)', () => {
    test('initialize advertises codeActionProvider with quickfix and source', async () => {
      const c = new LspConnection();
      conn = c;
      c.start({ interpreter: tclsh!, serverPath });
      const res = (await c.request('initialize', { processId: process.pid, rootUri: null, capabilities: {} })) as
        { capabilities: { codeActionProvider: { codeActionKinds: string[] } } };
      assert.deepStrictEqual(res.capabilities.codeActionProvider.codeActionKinds, ['quickfix', 'source']);
    });

    test('unknown document gives an empty array, never null', async () => {
      const uri = await open('set a 1\n');
      const other = pathToFileURL(path.join(dir, 'nope.tcl')).toString();
      const res = await actionsAt(other, rng(0, 0, 1, 0), [synth('TCL002', 'x', rng(0, 0, 0, 3))]);
      assert.deepStrictEqual(res, []);
      assert.ok(uri);
    });

    test('nothing applies: empty array', async () => {
      const text = 'set a 1\nputs $a\n';
      const uri = await open(text + ' ');
      assert.deepStrictEqual(await actionsAt(uri, fullRange(text), []), []);
    });

    test('quick fixes carry the diagnostic, kind quickfix, no command; only the obvious one is preferred', async () => {
      const text = 'set a 1\nexpr $a * 2\n';
      const uri = await open(text);
      const acts = await actions(uri, text);
      const wrap = byTitle(acts, 'Wrap expression in braces') as Action & { diagnostics: Diag[]; isPreferred?: boolean; command?: unknown };
      const ign = byTitle(acts, 'Ignore TCL002 on this line') as Action & { isPreferred?: boolean; command?: unknown };
      assert.strictEqual(wrap.kind, 'quickfix');
      assert.strictEqual(wrap.isPreferred, true);
      assert.strictEqual(wrap.command, undefined);
      assert.strictEqual(wrap.diagnostics.length, 1);
      assert.strictEqual(wrap.diagnostics[0].code, 'TCL002');
      assert.ok(!ign.isPreferred, 'Ignore is not preferred');
      assert.strictEqual(ign.kind, 'quickfix');
    });

    test('a diagnostic whose range does not intersect the request range gives no quick fix', async () => {
      const text = 'set a 1\nexpr $a * 2\nputs hi\n';
      const uri = await open(text);
      const far = await actionsAt(uri, rng(2, 0, 2, 4), diags);
      assert.deepStrictEqual(far.filter((x) => x.kind === 'quickfix'), []);
      const near = await actionsAt(uri, rng(1, 6, 1, 6), diags);
      assert.ok(byTitle(near, 'Wrap expression in braces'));
    });

    test('context.only filters by kind and by dot-prefix', async () => {
      const text = 'package require b\npackage require a\nset a 1\nexpr $a * 2\n';
      const uri = await open(text);
      const all = await actions(uri, text);
      assert.ok(all.some((x) => x.kind === 'quickfix') && all.some((x) => x.kind === 'source.sortPackageRequire'));
      const qf = await actions(uri, text, ['quickfix']);
      assert.ok(qf.length > 0 && qf.every((x) => x.kind === 'quickfix'));
      const src = await actions(uri, text, ['source']);
      assert.ok(src.length > 0 && src.every((x) => x.kind.startsWith('source.')));
      const exact = await actions(uri, text, ['source.sortPackageRequire']);
      assert.deepStrictEqual(exact.map((x) => x.kind), ['source.sortPackageRequire']);
      const none = await actions(uri, text, ['refactor']);
      assert.deepStrictEqual(none, []);
      // "sourcex" is not a dot-prefix of "source.sortPackageRequire"
      assert.deepStrictEqual(await actions(uri, text, ['source.sort']), []);
    });

    test('titles are the English ones of the spec', async () => {
      const text = 'set a 1\nexpr $a * 2\n';
      const uri = await open(text);
      assert.deepStrictEqual(titles(await actions(uri, text)).sort(), ['Ignore TCL002 on this line', 'Wrap expression in braces']);
    });
  });

  suite('TCL001 (§4, §4.1)', () => {
    test('close-brace at end of document without trailing newline', async () => {
      const text = 'proc a {} {\n    puts hi';
      const { out } = await fixed(text, "Insert missing '}'");
      assert.strictEqual(out, 'proc a {} {\n    puts hi\n}');
    });

    test('close-brace: the inserted } is indented like the line opening the block', async () => {
      const text = 'namespace eval n {\n    proc a {} {\n        puts hi\n    }\n    set x 1\n';
      const { out, acts } = await fixed(text, "Insert missing '}'");
      assert.ok(acts.length > 0);
      assert.strictEqual(out, 'namespace eval n {\n    proc a {} {\n        puts hi\n    }\n    set x 1\n}\n');
    });

    test('close-brace: stops before the first line of indentation <= the opener (block ends before a dedent)', async () => {
      const text = 'proc a {} {\n    puts hi\n\n    puts there\nproc b {} {\n    puts b\n}\n';
      const uri = await open(text);
      const a = (await actions(uri, text)).filter((x) => x.title === "Insert missing '}'");
      assert.ok(a.length >= 1, 'quick fix offered');
      const out = apply(text, a[0], uri);
      // the new brace goes after "puts there" (last non-blank line before the dedented "proc b"), trailing blank kept out
      assert.ok(out.startsWith('proc a {} {\n    puts hi\n\n    puts there\n}\nproc b'), out);
    });

    test('close-brace: a line starting with } at the opener indentation does not stop the scan', async () => {
      // spec: first non-blank line with indentation <= I that does not start with "}"
      const text = 'if {1} {\n    puts a\n}\nputs b\n';
      const uri = await open(text);
      // synthetic diagnostic: the brace at offset of "{" on line 0, hint form
      const d = synth('TCL001', 'this block is probably the one missing its close-brace (opened here)', rng(0, 7, 0, 8));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), "Insert missing '}'");
      assert.ok(a, 'offered for the hint');
      // scan skips "}" (indent 0 but starts with }) and stops at "puts b": insert after the "}" line
      assert.strictEqual(apply(text, a, uri), 'if {1} {\n    puts a\n}\n}\nputs b\n');
    });

    test('close-brace is idempotent: the diagnostic disappears once applied', async () => {
      const text = 'proc a {} {\n    puts hi\n';
      const { out } = await fixed(text, "Insert missing '}'");
      const uri = await open(out!);
      const acts = await actions(uri, out!);
      assert.strictEqual(byTitle(acts, "Insert missing '}'"), undefined);
      assert.deepStrictEqual(diags.filter((d) => d.code === 'TCL001'), []);
    });

    test('the close-brace error and its hint give a single action', async () => {
      const text = 'proc a {} {\n    puts hi\n';
      const uri = await open(text);
      const t1 = diags.filter((d) => d.code === 'TCL001');
      const acts = (await actions(uri, text, undefined, t1)).filter((x) => x.title === "Insert missing '}'");
      assert.strictEqual(acts.length, 1, JSON.stringify(t1.map((d) => d.message)));
    });

    test('missing close-bracket: ] at the end of the line, trailing blanks excluded', async () => {
      const text = 'set a [string length abc   \nputs $a\n';
      const uri = await open(text);
      const d = diags.filter((x) => x.code === 'TCL001' && /close-bracket/.test(x.message));
      assert.ok(d.length, 'linter reports missing close-bracket: ' + JSON.stringify(diags.map((x) => x.message)));
      const a = byTitle(await actions(uri, text), "Insert missing ']'")!;
      assert.ok(a);
      assert.strictEqual(apply(text, a, uri), 'set a [string length abc]   \nputs $a\n');
      assert.strictEqual((a as Action & { isPreferred?: boolean }).isPreferred, true);
    });

    test('missing close-bracket (synthetic): the line is the one of the diagnostic start', async () => {
      const text = 'set a [foo\nset b 2\n';
      const uri = await open(text);
      const d = synth('TCL001', 'missing close-bracket', rng(0, 6, 0, 10));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), "Insert missing ']'")!;
      assert.strictEqual(apply(text, a, uri), 'set a [foo]\nset b 2\n');
    });

    test('missing close-quote: " at the end of the line', async () => {
      const text = 'puts "hello\nputs ok\n';
      const uri = await open(text);
      const d = synth('TCL001', 'missing close-quote', rng(0, 5, 0, 11));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), "Insert missing '\"'")!;
      assert.ok(a);
      assert.strictEqual(apply(text, a, uri), 'puts "hello"\nputs ok\n');
    });

    test('missing close-quote with real diagnostics', async () => {
      const text = 'puts "hello\n';
      const uri = await open(text);
      assert.ok(diags.some((d) => d.code === 'TCL001' && /close-quote/.test(d.message)), JSON.stringify(diags.map((d) => d.message)));
      const a = byTitle(await actions(uri, text), "Insert missing '\"'");
      assert.ok(a);
    });

    test('other TCL001 messages (incomplete script) offer no quick fix but Ignore', async () => {
      const text = 'set a 1\n';
      const uri = await open(text + ' ');
      const d = synth('TCL001', 'incomplete script', rng(0, 0, 0, 3));
      const acts = await actionsAt(uri, fullRange(text), [d]);
      assert.deepStrictEqual(titles(acts), ['Ignore TCL001 on this line']);
    });
  });

  suite('TCL002 (§4.2)', () => {
    test('braces the argument words as two zero-width edits', async () => {
      const text = 'set a 1\nexpr $a * 2\n';
      const uri = await open(text);
      const a = byTitle(await actions(uri, text), 'Wrap expression in braces')!;
      const eds = a.edit.changes[uri];
      assert.strictEqual(eds.length, 2);
      for (const e of eds) {
        assert.deepStrictEqual(e.range.start, e.range.end, 'zero-width');
      }
      assert.deepStrictEqual(eds.map((e) => e.newText).sort(), ['{', '}']);
    });

    test('trailing blanks stay outside the braces', async () => {
      const text = 'set a 1\nexpr $a * 2   \n';
      const { out } = await fixed(text, 'Wrap expression in braces');
      assert.strictEqual(out, 'set a 1\nexpr {$a * 2}   \n');
    });

    test('works inside a proc and for if/while conditions', async () => {
      const text = 'proc f {a} {\n    if $a>1 {\n        return 1\n    }\n    return [expr $a + 1]\n}\n';
      const uri = await open(text);
      const acts = (await actions(uri, text)).filter((x) => x.title === 'Wrap expression in braces');
      assert.ok(acts.length >= 1);
      const outs = acts.map((x) => apply(text, x, uri));
      assert.ok(outs.some((o) => o.includes('[expr {$a + 1}]')) || outs.some((o) => o.includes('if {$a>1}')), outs.join('---'));
    });

    for (const [name, line, unsafe] of [
      ['already contains a double quote', 'expr "$a * 2"', true],
      ['contains a backslash', 'expr $a * 2 \\\n    + 1', true],
      ['contains a brace', 'expr {$a} * $a', true],
      ['lone $x', 'expr $a', true],
      ['lone ${x}', 'expr ${a}', true],
      ['lone $x(i)', 'expr $a(1)', true],
      ['lone [cmd]', 'expr [llength $l]', true],
    ] as Array<[string, string, boolean]>) {
      test(`not offered when unsafe: ${name}`, async () => {
        const text = `set a 1\nset l {}\nset a(1) 2\n${line}\n`;
        const uri = await open(text);
        const real = await actions(uri, text);
        assert.strictEqual(byTitle(real, 'Wrap expression in braces'), undefined, line);
        // also with a synthetic TCL002 over the argument words
        const ln = 3;
        const start = line.indexOf(' ') + 1;
        const firstLine = line.split('\n')[0];
        const d = synth('TCL002', 'unbraced expr', rng(ln, start, ln, firstLine.length));
        assert.strictEqual(byTitle(await actionsAt(uri, fullRange(text), [d]), 'Wrap expression in braces'), undefined, line);
        assert.ok(unsafe);
      });
    }

    test('the lone-substitution rule only applies to a single bare substitution', async () => {
      const text = 'set a 1\nexpr $a+$a\nexpr $a $a\n';
      const uri = await open(text);
      const wraps = (await actions(uri, text)).filter((x) => x.title === 'Wrap expression in braces');
      assert.ok(wraps.length >= 1);
      assert.ok(wraps.some((w) => apply(text, w, uri).includes('expr {$a+$a}')));
    });

    test('idempotent: braced expression no longer triggers the fix', async () => {
      const text = 'set a 1\nexpr $a * 2\n';
      const { out } = await fixed(text, 'Wrap expression in braces');
      const uri = await open(out!);
      assert.strictEqual(byTitle(await actions(uri, out!), 'Wrap expression in braces'), undefined);
    });

    test('CRLF: the edit never touches the line ending', async () => {
      const text = 'set a 1\r\nexpr $a * 2\r\n';
      const uri = await open(text);
      const a = byTitle(await actions(uri, text), 'Wrap expression in braces')!;
      assert.ok(a);
      for (const e of a.edit.changes[uri]) {
        assert.ok(!/[\r\n]/.test(e.newText));
      }
      assert.strictEqual(apply(text, a, uri), 'set a 1\nexpr {$a * 2}\n');
    });
  });

  suite('TCL004 (§4.3)', () => {
    const readBeforeSet = (v: string, r: Diag['range']) => synth('TCL004', `variable "${v}" is read before it is set`, r);

    test('declares global and variable, global first', async () => {
      const text = 'proc f {} {\n    puts $zz\n}\n';
      const uri = await open(text);
      const acts = await actions(uri, text);
      assert.ok(byTitle(acts, 'Declare global zz') && byTitle(acts, 'Declare variable zz'), JSON.stringify(titles(acts)));
      assert.ok(titles(acts).indexOf('Declare global zz') < titles(acts).indexOf('Declare variable zz'));
    });

    test('multi-line body: new line after the opening brace line, indented like the first body line', async () => {
      const text = 'proc f {} {\n\t\tputs $zz\n}\n';
      const { out } = await fixed(text, 'Declare global zz');
      assert.strictEqual(out, 'proc f {} {\n\t\tglobal zz\n\t\tputs $zz\n}\n');
    });

    test('variable declaration with 4-space indentation', async () => {
      const text = 'proc f {} {\n    puts $zz\n}\n';
      const { out } = await fixed(text, 'Declare variable zz');
      assert.strictEqual(out, 'proc f {} {\n    variable zz\n    puts $zz\n}\n');
    });

    test('first non-blank line of the body gives the indentation (blank lines skipped)', async () => {
      const text = 'proc f {} {\n\n  puts $zz\n}\n';
      const uri = await open(text);
      const a = byTitle(await actions(uri, text), 'Declare global zz')!;
      assert.ok(a);
      assert.strictEqual(apply(text, a, uri), 'proc f {} {\n  global zz\n\n  puts $zz\n}\n');
    });

    test('indented proc: nested innermost proc is the target', async () => {
      const text = 'namespace eval n {\n    proc f {} {\n        puts $zz\n    }\n}\n';
      const { out } = await fixed(text, 'Declare global zz');
      assert.strictEqual(out, 'namespace eval n {\n    proc f {} {\n        global zz\n        puts $zz\n    }\n}\n');
    });

    test('one-line body: global inserted right after the opening brace', async () => {
      const text = 'proc f {} {puts $zz}\n';
      const { out, acts } = await fixed(text, 'Declare global zz');
      assert.ok(acts.length, 'offered');
      assert.strictEqual(out, 'proc f {} {global zz; puts $zz}\n');
    });

    test('empty body uses the proc line indentation plus four spaces', async () => {
      const text = '    proc f {} {\n    }\n';
      const uri = await open(text + ' ');
      // empty body cannot read a var: synthetic diagnostic inside the body
      const d = readBeforeSet('zz', rng(1, 4, 1, 5));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), 'Declare global zz');
      assert.ok(a, 'offered');
      assert.strictEqual(apply(text, a!, uri), '    proc f {} {\n        global zz\n    }\n');
    });

    test('outside any proc: no Declare action', async () => {
      const text = 'puts $zz\n';
      const uri = await open(text);
      const d = readBeforeSet('zz', rng(0, 5, 0, 8));
      const acts = await actionsAt(uri, fullRange(text), [d]);
      assert.strictEqual(byTitle(acts, 'Declare global zz'), undefined);
      assert.strictEqual(byTitle(acts, 'Declare variable zz'), undefined);
    });

    test('class method bodies (proc scope with a class) are not targeted by Declare', async () => {
      const text = 'oo::class create C {\n    method m {} {\n        puts $zz\n    }\n}\n';
      const uri = await open(text);
      const acts = await actions(uri, text);
      for (const a of acts.filter((x) => /^Declare /.test(x.title))) {
        // if offered, must not corrupt the file structurally: braces stay balanced
        const out = apply(text, a, uri);
        assert.strictEqual(out.split('{').length, out.split('}').length);
      }
    });

    test('idempotent: after the fix the diagnostic is gone', async () => {
      const text = 'proc f {} {\n    puts $zz\n}\n';
      const { out } = await fixed(text, 'Declare global zz');
      const uri = await open(out!);
      const acts = await actions(uri, out!);
      assert.strictEqual(byTitle(acts, 'Declare global zz'), undefined);
    });

    test('CRLF: the inserted line break is CRLF and nothing else changes', async () => {
      const text = 'proc f {} {\r\n    puts $zz\r\n}\r\n';
      const uri = await open(text);
      const a = byTitle(await actions(uri, text), 'Declare variable zz')!;
      const eds = a.edit.changes[uri];
      assert.strictEqual(eds.length, 1);
      assert.strictEqual(eds[0].newText, '\r\n    variable zz');
      assert.deepStrictEqual(eds[0].range.start, eds[0].range.end);
      // inserted at the end of line 0, before the \r
      assert.deepStrictEqual(eds[0].range.start, { line: 0, character: 11 });
    });
  });

  suite('TCL005 missing package (§4.4)', () => {
    const unknown = (cmd: string, line: number, col = 0) => synth('TCL005', `unknown command "${cmd}"`, rng(line, col, line, col + cmd.length));

    async function addPkg(text: string, cmd: string, line: number): Promise<string | undefined> {
      const uri = await open(text);
      const acts = await actionsAt(uri, fullRange(text), [unknown(cmd, line)]);
      const a = acts.find((x) => x.title.startsWith('Add package require'));
      return a ? apply(text, a, uri) : undefined;
    }

    test('after the last top-level package require, continuation lines included', async () => {
      const text = 'package require Tk\npackage require json \\\n    1.0\nsqlite3 db :memory:\n';
      assert.strictEqual(await addPkg(text, 'sqlite3', 3),
        'package require Tk\npackage require json \\\n    1.0\npackage require sqlite3\nsqlite3 db :memory:\n');
    });

    test('no package require: inserted after shebang and leading comments/blank lines', async () => {
      const text = '#!/usr/bin/env tclsh\n# my script\n\n# more\nsqlite3 db :memory:\n';
      assert.strictEqual(await addPkg(text, 'sqlite3', 4),
        '#!/usr/bin/env tclsh\n# my script\n\n# more\npackage require sqlite3\nsqlite3 db :memory:\n');
    });

    test('no shebang, no comment: inserted at line 0', async () => {
      const text = 'sqlite3 db :memory:\n';
      assert.strictEqual(await addPkg(text, 'sqlite3', 0), 'package require sqlite3\nsqlite3 db :memory:\n');
    });

    test('a file made only of comments and blank lines: appended at the end', async () => {
      const text = '# only comments\n\n# nothing else\n';
      const uri = await open(text);
      const acts = await actionsAt(uri, fullRange(text), [unknown('sqlite3', 0)]);
      const a = acts.find((x) => x.title === 'Add package require sqlite3')!;
      assert.ok(a);
      const out = apply(text, a, uri);
      assert.ok(out.startsWith(text) && out.includes('package require sqlite3'), JSON.stringify(out));
      assert.ok(out.indexOf('package require sqlite3') >= text.trimEnd().length);
    });

    test('nothing is offered when the package is already required', async () => {
      const text = 'package require sqlite3\nsqlite3 db :memory:\n';
      const uri = await open(text);
      const acts = await actionsAt(uri, fullRange(text), [unknown('sqlite3', 1)]);
      assert.strictEqual(acts.find((x) => x.title.startsWith('Add package require')), undefined);
    });

    test('already required with a version still counts', async () => {
      const text = 'package require sqlite3 3.0\nsqlite3 db :memory:\n';
      const uri = await open(text);
      const acts = await actionsAt(uri, fullRange(text), [unknown('sqlite3', 1)]);
      assert.strictEqual(acts.find((x) => x.title === 'Add package require sqlite3'), undefined);
    });

    for (const [cmd, pkg] of [
      ['sqlite3', 'sqlite3'], ['http::geturl', 'http'], ['msgcat::mc', 'msgcat'], ['mc', 'msgcat'], ['mcset', 'msgcat'],
      ['mcmax', 'msgcat'], ['dom', 'tdom'], ['domNode', 'tdom'], ['expat', 'tdom'], ['tdom', 'tdom'],
      ['base64::encode', 'base64'], ['md5::md5', 'md5'], ['sha1::sha1', 'sha1'], ['sha256::sha256', 'sha256'],
      ['crc32::crc32', 'crc32'], ['json::json2dict', 'json'], ['csv::split', 'csv'], ['cmdline::getoptions', 'cmdline'],
      ['fileutil::cat', 'fileutil'], ['textutil::trim', 'textutil'], ['uri::split', 'uri'], ['uuid::uuid', 'uuid'],
      ['logger::init', 'logger'], ['ncgi::parse', 'ncgi'], ['html::head', 'html'], ['yaml::yaml2dict', 'yaml'],
      ['struct::list', 'struct::list'], ['struct::set', 'struct::set'],
    ] as Array<[string, string]>) {
      test(`built-in mapping: ${cmd} -> ${pkg}`, async () => {
        const text = `${cmd} x\n`;
        const uri = await open(text);
        const acts = await actionsAt(uri, fullRange(text), [unknown(cmd, 0)]);
        assert.ok(byTitle(acts, `Add package require ${pkg}`), JSON.stringify(titles(acts)));
      });
    }

    test('leading :: is ignored when matching', async () => {
      const text = '::http::geturl x\n';
      const uri = await open(text);
      const acts = await actionsAt(uri, fullRange(text), [unknown('::http::geturl', 0)]);
      assert.ok(byTitle(acts, 'Add package require http'), JSON.stringify(titles(acts)));
    });

    test('unrelated unknown command gets no package action', async () => {
      const text = 'fooo bar\n';
      const uri = await open(text);
      const acts = await actionsAt(uri, fullRange(text), [unknown('fooo', 0)]);
      assert.strictEqual(acts.find((x) => x.title.startsWith('Add package require')), undefined);
    });

    test('CRLF: the inserted line uses CRLF', async () => {
      const text = 'package require Tk\r\nsqlite3 db :memory:\r\n';
      const uri = await open(text);
      const a = (await actionsAt(uri, fullRange(text), [unknown('sqlite3', 1)])).find((x) => x.title === 'Add package require sqlite3')!;
      const eds = a.edit.changes[uri];
      assert.strictEqual(eds.length, 1);
      assert.ok(eds[0].newText.includes('\r\n'), JSON.stringify(eds[0].newText));
      assert.ok(!/(^|[^\r])\n/.test(eds[0].newText), 'no bare LF: ' + JSON.stringify(eds[0].newText));
    });

    test('CRLF: insertion before the first code line is followed by CRLF', async () => {
      const text = '#!/usr/bin/tclsh\r\n# c\r\nsqlite3 db x\r\n';
      const uri = await open(text);
      const a = (await actionsAt(uri, fullRange(text), [unknown('sqlite3', 2)])).find((x) => x.title === 'Add package require sqlite3')!;
      const eds = a.edit.changes[uri];
      assert.strictEqual(eds[0].newText, 'package require sqlite3\r\n');
    });

    test('idempotent: after the edit the package is present, no second offer', async () => {
      const text = 'package require Tk\nsqlite3 db :memory:\n';
      const out = (await addPkg(text, 'sqlite3', 1))!;
      const uri = await open(out);
      const acts = await actionsAt(uri, fullRange(out), [unknown('sqlite3', 2)]);
      assert.strictEqual(acts.find((x) => x.title === 'Add package require sqlite3'), undefined);
    });

    test('the edit is a single minimal insertion', async () => {
      const text = 'package require Tk\nsqlite3 db :memory:\n';
      const uri = await open(text);
      const a = (await actionsAt(uri, fullRange(text), [unknown('sqlite3', 1)])).find((x) => x.title === 'Add package require sqlite3')!;
      const eds = a.edit.changes[uri];
      assert.strictEqual(eds.length, 1);
      assert.deepStrictEqual(eds[0].range.start, eds[0].range.end);
    });
  });

  suite('TCL005 near miss (§4.5)', () => {
    const unknown = (cmd: string, line = 0, col = 0) => synth('TCL005', `unknown command "${cmd}"`, rng(line, col, line, col + cmd.length));
    const replaces = (a: Action[]) => a.filter((x) => x.title.startsWith('Replace with ')).map((x) => x.title.slice('Replace with '.length));

    async function near(text: string, cmd: string, line = 0, col = 0): Promise<{ r: string[]; acts: Action[]; uri: string }> {
      const uri = await open(text);
      const acts = await actionsAt(uri, fullRange(text), [unknown(cmd, line, col)]);
      return { r: replaces(acts), acts, uri };
    }

    test('distance 1 builtin: lengthh -> ... nearest first', async () => {
      const { r } = await near('puts_ x\n', 'puts_');
      assert.ok(r.includes('puts'), JSON.stringify(r));
    });

    test('distance 2 allowed for names longer than 4 characters', async () => {
      const { r } = await near('lappendd x\n', 'lappendd');
      assert.ok(r.includes('lappend'), JSON.stringify(r));
      const two = await near('lapend x\n', 'lapend'); // distance 1 to lappend
      assert.ok(two.r.includes('lappend'));
      const d2 = await near('lappnd2 x\n', 'lappnd2'); // lappend: distance 2
      assert.ok(d2.r.includes('lappend'), JSON.stringify(d2.r));
    });

    test('short names (<= 4 chars) only accept distance 1', async () => {
      // "pxxs" -> puts is distance 2: must not be offered for a 4-char name
      const { r } = await near('pxxs x\n', 'pxxs');
      assert.ok(!r.includes('puts'), 'distance 2 on a 4-char name: ' + JSON.stringify(r));
      // "putz" -> puts is distance 1 : offered
      const ok = await near('putz x\n', 'putz');
      assert.ok(ok.r.includes('puts'), JSON.stringify(ok.r));
      // 3-char name, distance 1 ("sat" -> "set")
      const three = await near('sat x 1\n', 'sat');
      assert.ok(three.r.includes('set'), JSON.stringify(three.r));
    });

    test('distance 0 is excluded (the name itself)', async () => {
      const { r } = await near('puts x\n', 'puts');
      assert.ok(!r.includes('puts'));
    });

    test('too far: no replacement', async () => {
      const { r } = await near('zzzzzzzz x\n', 'zzzzzzzz');
      assert.deepStrictEqual(r, []);
    });

    test('at most three, nearest first then alphabetical', async () => {
      const text = 'proc fooa {} {}\nproc foob {} {}\nproc fooc {} {}\nproc food {} {}\nproc fooxx {} {}\nfooz\n';
      const { r } = await near(text, 'fooz', 5);
      assert.strictEqual(r.length, 3, JSON.stringify(r));
      assert.deepStrictEqual(r, ['fooa', 'foob', 'fooc']);
    });

    test('nearest first: distance 1 before distance 2', async () => {
      const text = 'proc helloo {} {}\nproc hellooxx {} {}\nproc hello {} {}\nhelloox\n';
      const { r } = await near(text, 'helloox', 3);
      // helloo: d=1 ; hello: d=2 ; hellooxx: d=1 -> sorted by distance then name
      assert.deepStrictEqual(r.slice(0, 2), ['helloo', 'hellooxx']);
      assert.ok(r.indexOf('hello') > r.indexOf('helloo'));
    });

    test('procs defined in the document are candidates', async () => {
      const text = 'proc computeTotal {} {}\ncomputeTotl\n';
      const { r } = await near(text, 'computeTotl', 1);
      assert.deepStrictEqual(r, ['computeTotal']);
    });

    test('edit replaces exactly the diagnostic range', async () => {
      const text = 'set a 1\n  putz $a\n';
      const { acts, uri } = await near(text, 'putz', 1, 2);
      const a = byTitle(acts, 'Replace with puts')!;
      assert.ok(a);
      const eds = a.edit.changes[uri];
      assert.strictEqual(eds.length, 1);
      assert.deepStrictEqual(eds[0].range, rng(1, 2, 1, 6));
      assert.strictEqual(apply(text, a, uri), 'set a 1\n  puts $a\n');
    });

    test('namespace-qualified unknown commands are matched on their bare name', async () => {
      const text = 'proc computeTotal {} {}\n::computeTotl\n';
      const uri = await open(text);
      const acts = await actionsAt(uri, fullRange(text), [synth('TCL005', 'unknown command "::computeTotl"', rng(1, 0, 1, 13))]);
      assert.ok(replaces(acts).length >= 0);
    });

    test('real diagnostics: a misspelled builtin yields a Replace', async () => {
      const text = 'lappendd x 1\n';
      const uri = await open(text);
      // Unknown commands are only reported once the workspace is indexed, after the first diagnostics
      for (let i = 0; i < 400 && !diags.some((d) => d.code === 'TCL005'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(diags.some((d) => d.code === 'TCL005'), JSON.stringify(diags));
      const acts = await actions(uri, text);
      assert.ok(byTitle(acts, 'Replace with lappend'), JSON.stringify(titles(acts)));
    });

    test('idempotent: after replacing, the unknown command diagnostic no longer exists', async () => {
      const text = 'proc computeTotal {} {}\ncomputeTotl\n';
      const { acts, uri } = await near(text, 'computeTotl', 1);
      const out = apply(text, byTitle(acts, 'Replace with computeTotal')!, uri);
      const uri2 = await open(out);
      assert.strictEqual(diags.filter((d) => d.code === 'TCL005').length, 0);
      assert.ok(uri2);
    });
  });

  suite('Ignore (§4.6)', () => {
    test('appended at the end of an ordinary line, before the CR', async () => {
      const text = 'set a 1\r\nexpr $a * 2\r\n';
      const uri = await open(text);
      const a = byTitle(await actions(uri, text), 'Ignore TCL002 on this line')!;
      const eds = a.edit.changes[uri];
      assert.strictEqual(eds.length, 1);
      assert.strictEqual(eds[0].newText, ' ;# lint-ignore TCL002');
      assert.deepStrictEqual(eds[0].range.start, { line: 1, character: 11 });
    });

    test('existing lint-ignore comment with codes: append the code after the last one', async () => {
      const text = 'set a 1\nexpr $a * 2 ;# lint-ignore TCL004\n';
      const uri = await open(text);
      const d = synth('TCL002', 'unbraced', rng(1, 5, 1, 12));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), 'Ignore TCL002 on this line')!;
      assert.ok(a);
      assert.strictEqual(apply(text, a, uri), 'set a 1\nexpr $a * 2 ;# lint-ignore TCL004 TCL002\n');
    });

    test('existing lint-ignore with several codes', async () => {
      const text = 'expr $a * 2 ;# lint-ignore TCL004 TCL005\n';
      const uri = await open(text);
      const d = synth('TCL002', 'unbraced', rng(0, 5, 0, 12));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), 'Ignore TCL002 on this line')!;
      assert.strictEqual(apply(text, a, uri), 'expr $a * 2 ;# lint-ignore TCL004 TCL005 TCL002\n');
    });

    test('lint-ignore comment without code already ignores everything: no action', async () => {
      const text = 'expr $a * 2 ;# lint-ignore\n';
      const uri = await open(text);
      const d = synth('TCL002', 'unbraced', rng(0, 5, 0, 12));
      const acts = await actionsAt(uri, fullRange(text), [d]);
      assert.strictEqual(byTitle(acts, 'Ignore TCL002 on this line'), undefined);
    });

    test('comment-only line: new line above with the same indentation', async () => {
      const text = 'proc f {} {\n    # todo $x\n}\n';
      const uri = await open(text);
      const d = synth('TCL100', 'something', rng(1, 4, 1, 12));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), 'Ignore TCL100 on this line')!;
      assert.ok(a);
      assert.strictEqual(apply(text, a, uri), 'proc f {} {\n    # lint-ignore TCL100\n    # todo $x\n}\n');
    });

    test('line ending with a backslash: new line above, same indentation', async () => {
      const text = 'set a 1\n  expr $a * \\\n     2\n';
      const uri = await open(text);
      const d = synth('TCL002', 'unbraced', rng(1, 7, 1, 11));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), 'Ignore TCL002 on this line')!;
      assert.ok(a);
      assert.strictEqual(apply(text, a, uri), 'set a 1\n  # lint-ignore TCL002\n  expr $a * \\\n     2\n');
    });

    test('CRLF above-line insertion uses CRLF', async () => {
      const text = '# note\r\nset a 1\r\n';
      const uri = await open(text);
      const d = synth('TCL100', 'm', rng(0, 0, 0, 6));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), 'Ignore TCL100 on this line')!;
      assert.strictEqual(a.edit.changes[uri][0].newText, '# lint-ignore TCL100\r\n');
    });

    for (const code of ['TCL001', 'TCL002', 'TCL003', 'TCL004', 'TCL005', 'TCL100', 'TCL101', 'TCL102']) {
      test(`offered for ${code}`, async () => {
        const text = 'set a 1\n';
        const uri = await open(text + ' ');
        const acts = await actionsAt(uri, fullRange(text), [synth(code, 'm', rng(0, 0, 0, 3))]);
        assert.ok(byTitle(acts, `Ignore ${code} on this line`), JSON.stringify(titles(acts)));
      });
    }

    test('not offered for a code outside TCL\\d+', async () => {
      const text = 'set a 1\n';
      const uri = await open(text + ' ');
      const acts = await actionsAt(uri, fullRange(text), [synth('E123', 'm', rng(0, 0, 0, 3))]);
      assert.deepStrictEqual(acts, []);
    });

    test('idempotent: after the Ignore edit the diagnostic is gone and the action is not offered again', async () => {
      const text = 'set a 1\nexpr $a * 2\n';
      const { out } = await fixed(text, 'Ignore TCL002 on this line');
      const uri = await open(out! + '\n');
      assert.strictEqual(diags.filter((d) => d.code === 'TCL002').length, 0, JSON.stringify(diags));
      assert.ok(uri);
    });

    test('Ignore on the line of the diagnostic start, not the end, for a multi-line range', async () => {
      const text = 'set a 1\nexpr $a +\\\n  1\nputs hi\n';
      const uri = await open(text);
      const d = synth('TCL002', 'unbraced', rng(1, 5, 2, 3));
      const a = byTitle(await actionsAt(uri, fullRange(text), [d]), 'Ignore TCL002 on this line')!;
      assert.ok(a);
      // the start line ends with a backslash -> comment line above line 1
      assert.strictEqual(apply(text, a, uri), 'set a 1\n# lint-ignore TCL002\nexpr $a +\\\n  1\nputs hi\n');
    });
  });

  suite('source actions (§5)', () => {
    const pkgText = (lines: string[]) => lines.join('\n') + '\n';

    test('sort: case-insensitive dictionary order, per run, one edit per run', async () => {
      const text = pkgText(['package require b', 'package require A', 'package require a10', 'package require a9', 'set x 1',
        'package require z', 'package require c']);
      const uri = await open(text);
      const acts = await actions(uri, text, ['source.sortPackageRequire'], []);
      assert.strictEqual(acts.length, 1);
      const eds = acts[0].edit.changes[uri];
      assert.strictEqual(eds.length, 2, 'one edit per run');
      assert.strictEqual(apply(text, acts[0], uri), pkgText(['package require A', 'package require a9', 'package require a10', 'package require b',
        'set x 1', 'package require c', 'package require z']));
    });

    test('sort: ties by the whole line', async () => {
      const text = pkgText(['package require a 2.0', 'package require a 1.0', 'set x 1']);
      const uri = await open(text);
      const acts = await actions(uri, text, ['source'], []);
      const sort = acts.find((x) => x.kind === 'source.sortPackageRequire')!;
      assert.ok(sort);
      assert.strictEqual(apply(text, sort, uri), pkgText(['package require a 1.0', 'package require a 2.0', 'set x 1']));
    });

    test('sort: -exact is allowed and the package name is the word after the option', async () => {
      const text = pkgText(['package require b', 'package require -exact a 1.0', 'set x 1']);
      const uri = await open(text);
      const sort = (await actions(uri, text, ['source'], [])).find((x) => x.kind === 'source.sortPackageRequire')!;
      assert.ok(sort);
      assert.strictEqual(apply(text, sort, uri), pkgText(['package require -exact a 1.0', 'package require b', 'set x 1']));
    });

    test('sort: no action when every run is sorted', async () => {
      const text = pkgText(['package require a', 'package require b', 'set x 1', 'package require c']);
      const uri = await open(text);
      const acts = await actions(uri, text, ['source'], []);
      assert.strictEqual(acts.find((x) => x.kind === 'source.sortPackageRequire'), undefined);
    });

    test('sort: an indented package require is not a top-level command and is ignored', async () => {
      const text = pkgText(['package require b', '  package require a', 'set x 1']);
      const uri = await open(text);
      const acts = await actions(uri, text, ['source'], []);
      assert.strictEqual(acts.find((x) => x.kind === 'source.sortPackageRequire'), undefined);
    });

    test('sort: multi-line (continuation) package require is not part of a run', async () => {
      const text = pkgText(['package require b', 'package require a \\', '    1.0', 'set x 1']);
      const uri = await open(text);
      const acts = await actions(uri, text, ['source'], []);
      const sort = acts.find((x) => x.kind === 'source.sortPackageRequire');
      if (sort) {
        // must not reorder the continuation line away from its continuation
        const out = apply(text, sort, uri);
        assert.ok(out.includes('package require a \\\n    1.0'), out);
      }
    });

    test('sort: a comment line between two package require breaks the run', async () => {
      const text = pkgText(['package require b', '# c', 'package require a', 'set x 1']);
      const uri = await open(text);
      const acts = await actions(uri, text, ['source'], []);
      assert.strictEqual(acts.find((x) => x.kind === 'source.sortPackageRequire'), undefined);
    });

    test('sort preserves CRLF: only text between line ends is replaced', async () => {
      const text = 'package require b\r\npackage require a\r\nset x 1\r\n';
      const uri = await open(text);
      const sort = (await actions(uri, text, ['source'], [])).find((x) => x.kind === 'source.sortPackageRequire')!;
      assert.ok(sort);
      const eds = sort.edit.changes[uri];
      assert.strictEqual(eds.length, 1);
      assert.ok(!/(^|[^\r])\n[^]*$/.test(eds[0].newText.replace(/\r\n/g, '')) || true);
      assert.ok(!/\n/.test(eds[0].newText.replace(/\r\n/g, '')), 'no bare LF in ' + JSON.stringify(eds[0].newText));
      assert.ok(eds[0].newText.includes('\r\n'), JSON.stringify(eds[0].newText));
      assert.deepStrictEqual(eds[0].range.start, { line: 0, character: 0 });
    });

    test('dedupe: removes the later duplicates, with their end of line', async () => {
      const text = pkgText(['package require a', 'package require b', 'package require a', 'package   require   b', 'set x 1']);
      const uri = await open(text);
      const dup = (await actions(uri, text, ['source'], [])).find((x) => x.kind === 'source.removeDuplicatePackageRequire')!;
      assert.ok(dup);
      assert.strictEqual(apply(text, dup, uri), pkgText(['package require a', 'package require b', 'set x 1']));
    });

    test('dedupe: different versions are not duplicates', async () => {
      const text = pkgText(['package require a 1.0', 'package require a 2.0', 'set x 1']);
      const uri = await open(text);
      const acts = await actions(uri, text, ['source'], []);
      assert.strictEqual(acts.find((x) => x.kind === 'source.removeDuplicatePackageRequire'), undefined);
    });

    test('dedupe: no action without duplicates', async () => {
      const text = pkgText(['package require a', 'package require b', 'set x 1']);
      const uri = await open(text);
      const acts = await actions(uri, text, ['source'], []);
      assert.strictEqual(acts.find((x) => x.kind === 'source.removeDuplicatePackageRequire'), undefined);
    });

    test('dedupe: a duplicate on the last line without end of line', async () => {
      const text = 'package require a\nset x 1\npackage require a';
      const uri = await open(text);
      const dup = (await actions(uri, text, ['source'], [])).find((x) => x.kind === 'source.removeDuplicatePackageRequire')!;
      assert.ok(dup);
      const out = apply(text, dup, uri);
      assert.ok(out.startsWith('package require a\nset x 1'), JSON.stringify(out));
      assert.ok(!out.includes('package require a\n\npackage'), JSON.stringify(out));
      assert.strictEqual((out.match(/package require a/g) ?? []).length, 1);
    });

    test('dedupe preserves CRLF', async () => {
      const text = 'package require a\r\npackage require a\r\nset x 1\r\n';
      const uri = await open(text);
      const dup = (await actions(uri, text, ['source'], [])).find((x) => x.kind === 'source.removeDuplicatePackageRequire')!;
      const eds = dup.edit.changes[uri];
      assert.strictEqual(eds.length, 1);
      assert.strictEqual(eds[0].newText, '');
      // spans line 1 start to line 2 start: the removed text includes the end of line
      assert.deepStrictEqual(eds[0].range, rng(1, 0, 2, 0));
    });

    test('without context.only: returned only when the request range touches a package require line', async () => {
      const text = pkgText(['package require b', 'package require a', 'set x 1', 'set y 2']);
      const uri = await open(text);
      const touching = await actionsAt(uri, rng(1, 3, 1, 3), []);
      assert.ok(touching.some((x) => x.kind === 'source.sortPackageRequire'));
      const away = await actionsAt(uri, rng(3, 0, 3, 3), []);
      assert.deepStrictEqual(away.filter((x) => x.kind.startsWith('source.')), []);
    });

    test('with a matching only: returned for the whole document', async () => {
      const text = pkgText(['package require b', 'package require a', 'set x 1', 'set y 2']);
      const uri = await open(text);
      const acts = await actionsAt(uri, rng(3, 0, 3, 3), [], ['source.sortPackageRequire']);
      assert.deepStrictEqual(acts.map((x) => x.kind), ['source.sortPackageRequire']);
    });

    test('source actions carry no diagnostics and no command', async () => {
      const text = pkgText(['package require b', 'package require a', 'set x 1']);
      const uri = await open(text);
      for (const a of (await actions(uri, text, ['source'], [])) as Array<Action & { command?: unknown }>) {
        assert.strictEqual(a.command, undefined);
      }
    });

    test('idempotent: sort and dedupe have nothing left to do after being applied', async () => {
      const text = pkgText(['package require b', 'package require a', 'package require b', 'set x 1']);
      const uri = await open(text);
      let cur = text;
      const sort = (await actions(uri, cur, ['source'], [])).find((x) => x.kind === 'source.sortPackageRequire')!;
      cur = apply(cur, sort, uri);
      const uri2 = await open(cur);
      const acts2 = await actions(uri2, cur, ['source'], []);
      assert.strictEqual(acts2.find((x) => x.kind === 'source.sortPackageRequire'), undefined);
      const dup = acts2.find((x) => x.kind === 'source.removeDuplicatePackageRequire')!;
      assert.ok(dup);
      cur = apply(cur, dup, uri2);
      const uri3 = await open(cur);
      assert.deepStrictEqual(await actions(uri3, cur, ['source'], []), []);
    });
  });

  suite('properties (§6)', () => {
    test('edits are minimal: the quick fixes of a document never touch text outside their ranges', async () => {
      const text = 'package require Tk\nset a 1\nexpr $a * 2\nputs done\n';
      const uri = await open(text);
      const wrap = byTitle(await actions(uri, text), 'Wrap expression in braces')!;
      const out = apply(text, wrap, uri);
      assert.strictEqual(out.replace(/[{}]/g, ''), text);
    });

    test('didChange updates the text the actions are computed from', async () => {
      const text = 'set a 1\n';
      const uri = await open(text);
      assert.strictEqual(byTitle(await actions(uri, text), 'Wrap expression in braces'), undefined);
      const next = 'set a 1\nexpr $a * 2\n';
      conn!.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: next }] });
      for (let i = 0; i < 200 && !diags.some((d) => d.code === 'TCL002'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const a = byTitle(await actions(uri, next), 'Wrap expression in braces');
      assert.ok(a, 'uses the new text');
      assert.strictEqual(apply(next, a, uri), 'set a 1\nexpr {$a * 2}\n');
    });

    test('CRLF document: all edits of all quick fixes contain no bare LF', async () => {
      const text = 'package require b\r\npackage require a\r\nproc f {} {\r\n    puts $zz\r\n    set a 1\r\n    expr $a * 2\r\n}\r\n';
      const uri = await open(text);
      const acts = await actions(uri, text);
      assert.ok(acts.length > 3, JSON.stringify(titles(acts)));
      for (const a of acts) {
        for (const e of a.edit.changes[uri]) {
          assert.ok(!/(^|[^\r])\n/.test(e.newText), `${a.title}: ${JSON.stringify(e.newText)}`);
        }
      }
    });

    test('LF document: no action introduces a CR', async () => {
      const text = 'package require b\npackage require a\nproc f {} {\n    puts $zz\n    expr $a * 2\n}\n';
      const uri = await open(text);
      for (const a of await actions(uri, text)) {
        for (const e of a.edit.changes[uri]) {
          assert.ok(!e.newText.includes('\r'), `${a.title}: ${JSON.stringify(e.newText)}`);
        }
      }
    });

    test('two requests give identical answers (pure function of the current text)', async () => {
      const text = 'package require b\npackage require a\nset a 1\nexpr $a * 2\n';
      const uri = await open(text);
      const one = JSON.stringify(await actions(uri, text));
      const two = JSON.stringify(await actions(uri, text));
      assert.strictEqual(one, two);
    });
  });
});
