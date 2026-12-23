import * as assert from 'assert';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { LspConnection } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const serverPath = path.join(root, 'lsp', 'server.tcl');
const fixtures = path.join(root, 'test', 'fixtures', 'lsp');

interface Item { label: string; kind: number; detail?: string }
interface Sig { signatures: Array<{ label: string; parameters: Array<{ label: [number, number] }> }>; activeParameter: number }

// Contextual completion and signature help (docs/specs/completion.md). "|" marks the cursor.
suite('Tcl completion', function () {
  this.timeout(60000);
  const conn = new LspConnection();
  let indexed = false;
  let n = 0;

  suiteSetup(async function () {
    const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
    if (!tclsh) {
      this.skip();
    }
    conn.on('notification', (m: string) => { if (m === 'tcl/indexed') { indexed = true; } });
    conn.start({ interpreter: tclsh!, serverPath });
    const uri = pathToFileURL(fixtures).toString();
    await conn.request('initialize', { processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: 'lsp' }], capabilities: {}, initializationOptions: { ignoredCommands: [] } });
    conn.notify('initialized', {});
    for (let i = 0; i < 200 && !indexed; i++) { await new Promise((r) => setTimeout(r, 100)); }
  });
  suiteTeardown(async () => { await conn.stop(); });

  async function at<T>(method: string, src: string): Promise<T> {
    const pos = src.indexOf('|');
    const text = src.replace('|', '');
    const before = text.slice(0, pos).split('\n');
    const uri = pathToFileURL(path.join(fixtures, `scratch_comp${n++}.tcl`)).toString();
    conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text } });
    return conn.request<T>(method, { textDocument: { uri }, position: { line: before.length - 1, character: before[before.length - 1].length } });
  }
  async function labels(src: string): Promise<string[]> {
    const r = await at<{ items: Item[] }>('textDocument/completion', src);
    return r.items.map((i) => i.label);
  }

  test('sub-commands in nested and CRLF contexts', async () => {
    assert.ok((await labels('puts [string |')).includes('compare'));
    assert.ok((await labels('proc p {} {\r\n  if {1} { dict | }\r\n}\r\n')).includes('merge'));
    assert.ok((await labels('set a 1; file |')).includes('dirname'));
    const none = await labels('set x {string |}');
    assert.deepStrictEqual(none, []);
    const sub = await at<{ items: Item[] }>('textDocument/completion', 'string |');
    assert.match(sub.items.find((i) => i.label === 'compare')!.detail!, /string compare \?-nocase\?/);
  });

  test('options, used options and enumerated values', async () => {
    const o = await labels('lsort -integer -|');
    assert.ok(o.includes('-decreasing') && !o.includes('-integer'));
    assert.deepStrictEqual((await labels('button .b -relief |')).slice(0, 3), ['flat', 'groove', 'raised']);
    assert.ok((await labels('pack .b -side |')).includes('left'));
    assert.ok((await labels('.b configure -|')).length === 0, 'unknown widget path has no options');
    assert.ok((await labels('button .b\n.b configure -t|')).includes('-text'));
    assert.ok((await labels('string is |')).includes('integer'));
  });

  test('methods of classes and objects, signature help', async () => {
    const src = 'oo::class create Dog {\n method bark {times {loud 1}} {}\n method eat {} { my | }\n}\nset d [Dog new]\n';
    assert.ok((await labels(src)).includes('bark'));
    const plain = src.replace('|', '');
    assert.ok((await labels(plain + '$d |')).includes('bark'));
    const s = await at<Sig>('textDocument/signatureHelp', plain + '$d bark 1 |');
    assert.strictEqual(s.signatures[0].label, 'bark times ?loud?');
    assert.strictEqual(s.activeParameter, 1);
    const p = await at<Sig>('textDocument/signatureHelp', 'puts -nonewline |');
    assert.strictEqual(p.signatures[0].label, 'puts ?-nonewline? ?channelId? string');
    assert.strictEqual(p.activeParameter, 1);
  });

  test('a request takes less than 30 ms on a large file', async () => {
    const big = 'proc p {} {\n  set a 1\n}\n'.repeat(1000) + 'string |';
    await at('textDocument/completion', big);
    const t = Date.now();
    await at('textDocument/completion', big);
    assert.ok(Date.now() - t < 300, 'sanity bound (30 ms target, measured with the round trip)');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Requirement-by-requirement tests (docs/specs/completion.md). Section numbers refer to that document.

const tclshPath = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
const sorted = (l: string[]) => [...l].sort();

/** Builds `at` / `labels` / `items` helpers on a connection, for documents under `dir`. */
function requester(conn: LspConnection, dir: string, prefix: string) {
  let k = 0;
  async function at<T>(method: string, src: string): Promise<T> {
    const pos = src.indexOf('|');
    const text = src.replace('|', '');
    const before = text.slice(0, pos).split('\n');
    const uri = pathToFileURL(path.join(dir, `${prefix}${k++}.tcl`)).toString();
    conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text } });
    return conn.request<T>(method, { textDocument: { uri }, position: { line: before.length - 1, character: before[before.length - 1].length } });
  }
  const items = async (src: string): Promise<Item[]> => (await at<{ items: Item[] }>('textDocument/completion', src)).items;
  const labels = async (src: string): Promise<string[]> => (await items(src)).map((i) => i.label);
  const sig = (src: string) => at<Sig | null>('textDocument/signatureHelp', src);
  return { at, items, labels, sig };
}

/** Parameter labels of a signature, cut out of the label by their [start, end] offsets. */
function paramTexts(s: Sig): string[] {
  const label = s.signatures[0].label;
  return s.signatures[0].parameters.map((p) => label.slice(p.label[0], p.label[1]));
}

suite('Tcl completion: identifying the command (spec 1)', function () {
  this.timeout(60000);
  const conn = new LspConnection();
  let indexed = false;
  let r: ReturnType<typeof requester>;
  suiteSetup(async function () {
    if (!tclshPath) { this.skip(); }
    conn.on('notification', (m: string) => { if (m === 'tcl/indexed') { indexed = true; } });
    conn.start({ interpreter: tclshPath!, serverPath });
    const uri = pathToFileURL(fixtures).toString();
    await conn.request('initialize', { processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: 'lsp' }], capabilities: {}, initializationOptions: { ignoredCommands: [] } });
    conn.notify('initialized', {});
    for (let i = 0; i < 200 && !indexed; i++) { await new Promise((res) => setTimeout(res, 100)); }
    r = requester(conn, fixtures, 'scratch_id');
  });
  suiteTeardown(async () => { await conn.stop(); });

  test('command inside [...], also nested', async () => {
    assert.ok((await r.labels('set x [string |')).includes('compare'));
    assert.ok((await r.labels('puts [expr {1}] [dict |')).includes('merge'));
    assert.ok((await r.labels('set x [list [file |')).includes('dirname'));
  });

  test('command in proc, if, else, while, for, foreach, catch, namespace eval, uplevel, eval bodies', async () => {
    const bodies = [
      'proc p {} { string | }',
      'if {1} { string | }',
      'if {1} { puts a } else { string | }',
      'if {1} { puts a } elseif {2} { string | }',
      'while {1} { string | }',
      'for {set i 0} {$i < 3} {incr i} { string | }',
      'foreach x $l { string | }',
      'lmap x $l { string | }',
      'catch { string | } err',
      'try { string | } finally { puts a }',
      'namespace eval ns { string | }',
      'uplevel 1 { string | }',
      'eval { string | }',
      'after 10 { string | }',
      'oo::class create C {\n method m {} { string | }\n}',
      'oo::class create C {\n constructor {} { string | }\n}',
      'proc p {} { if {$x} { foreach y $l { string | } } }'
    ];
    for (const b of bodies) {
      assert.ok((await r.labels(b)).includes('compare'), `no sub-commands for: ${b}`);
    }
  });

  test('data braces offer nothing', async () => {
    for (const d of ['dict create {string |}', 'if {string |}', 'proc name {string |} {}', 'set x {string |}', 'foreach {string |} $l {}']) {
      assert.deepStrictEqual(await r.labels(d), [], `data brace: ${d}`);
    }
  });

  test('double-quoted word and unclosed data brace: no completion, empty signature help', async () => {
    assert.deepStrictEqual(await r.labels('puts "string |'), []);
    assert.deepStrictEqual(await r.labels('set x {string |'), []);
    for (const s of ['puts "string |', 'set x {string compare |']) {
      const h = await r.sig(s);
      assert.ok(h === null || h.signatures.length === 0, `signature help should be empty for: ${s}`);
    }
  });

  test('command after a semicolon', async () => {
    assert.ok((await r.labels('set a 1; string |')).includes('compare'));
    assert.ok((await r.labels('puts a;string |')).includes('compare'));
    assert.ok((await r.labels('puts a ; dict |')).includes('merge'));
    assert.ok((await r.labels('proc p {} { set a 1; dict | }')).includes('merge'));
  });

  test('line continuation (LF and CRLF)', async () => {
    assert.ok((await r.labels('string \\\n    |')).includes('compare'));
    assert.ok((await r.labels('string \\\r\n    |')).includes('compare'));
    assert.ok((await r.labels('proc p {} {\r\n  dict \\\r\n    |\r\n}\r\n')).includes('merge'));
    // the command is the continued one, not the previous line
    const l = await r.labels('puts a\nlsort -integer \\\n  -|');
    assert.ok(l.includes('-decreasing') && !l.includes('-integer'));
  });

  test('CRLF documents', async () => {
    assert.ok((await r.labels('set a 1\r\nset b 2\r\nstring |')).includes('compare'));
    assert.ok((await r.labels('foreach x $l {\r\n  puts $x\r\n  file |\r\n}\r\n')).includes('dirname'));
  });

  test('argument index: sub-command only at the first argument', async () => {
    assert.ok((await r.labels('string |')).includes('compare'));
    assert.ok(!(await r.labels('string compare |')).includes('compare'));
    assert.ok((await r.labels('string is |')).includes('integer'));
    assert.ok(!(await r.labels('string is integer |')).includes('integer'));
  });

  test('leading :: of the command name is ignored', async () => {
    assert.ok((await r.labels('::string |')).includes('compare'));
  });

  test('partial word under the cursor is the replaced range', async () => {
    const it = await r.items('string comp|');
    const c = it.find((i) => i.label === 'compare');
    assert.ok(c, 'compare offered for partial "comp"');
    const edit: any = c as any;
    const rg = (edit.textEdit && edit.textEdit.range) || undefined;
    assert.ok(rg, 'item carries a text edit range');
    assert.strictEqual(rg.end.character - rg.start.character, 4, 'range covers the partial word');
  });

  test('variables still complete after $', async () => {
    const l = await r.labels('set alpha 1\nputs $al|');
    assert.ok(l.includes('alpha'));
  });
});

suite('Tcl completion: sub-commands, widgets, classes (spec 2)', function () {
  this.timeout(60000);
  const conn = new LspConnection();
  let indexed = false;
  let r: ReturnType<typeof requester>;
  suiteSetup(async function () {
    if (!tclshPath) { this.skip(); }
    conn.on('notification', (m: string) => { if (m === 'tcl/indexed') { indexed = true; } });
    conn.start({ interpreter: tclshPath!, serverPath });
    const uri = pathToFileURL(fixtures).toString();
    await conn.request('initialize', { processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: 'lsp' }], capabilities: {}, initializationOptions: { ignoredCommands: [] } });
    conn.notify('initialized', {});
    for (let i = 0; i < 200 && !indexed; i++) { await new Promise((res) => setTimeout(res, 100)); }
    r = requester(conn, fixtures, 'scratch_sub');
  });
  suiteTeardown(async () => { await conn.stop(); });

  const core: Array<[string, string[]]> = [
    ['string', ['compare', 'equal', 'map', 'is', 'length', 'tolower']],
    ['dict', ['get', 'set', 'merge', 'create', 'exists']],
    ['info', ['exists', 'commands', 'procs', 'args', 'body']],
    ['file', ['dirname', 'join', 'exists', 'tail']],
    ['array', ['names', 'get', 'set', 'exists']],
    ['namespace', ['eval', 'current', 'export']],
    ['chan', ['puts', 'gets', 'close']],
    ['clock', ['seconds', 'format', 'scan']],
    ['binary', ['format', 'scan']],
    ['encoding', ['names', 'system']],
    ['package', ['require', 'provide']],
    ['interp', ['create', 'eval']],
    ['trace', ['add', 'remove']],
    ['after', ['idle', 'cancel']],
    ['wm', ['title', 'geometry', 'protocol']],
    ['winfo', ['exists', 'width', 'children']],
    ['pack', ['configure', 'forget']],
    ['grid', ['configure', 'columnconfigure', 'rowconfigure']],
    ['place', ['configure', 'forget']],
    ['image', ['create', 'names']],
    ['font', ['create', 'configure', 'measure']],
    ['event', ['generate', 'add']],
    ['clipboard', ['append', 'clear', 'get']],
    ['selection', ['get', 'own']],
    ['ttk::style', ['configure', 'map', 'theme']],
    ['tk', ['scaling', 'windowingsystem']]
  ];
  for (const [cmd, subs] of core) {
    test(`core sub-commands: ${cmd}`, async () => {
      const l = await r.labels(`${cmd} |`);
      for (const s of subs) { assert.ok(l.includes(s), `${cmd} should offer ${s}, got ${l.slice(0, 12).join(' ')}`); }
    });
  }

  test('self sub-commands inside a method', async () => {
    const l = await r.labels('oo::class create C {\n method m {} { self | }\n}');
    assert.ok(l.includes('object') && l.includes('class'), l.join(' '));
  });

  test('sub-commands are kind Method with a signature as detail', async () => {
    for (const cmd of ['string', 'dict', 'wm']) {
      const it = await r.items(`${cmd} |`);
      assert.ok(it.length > 3);
      for (const i of it) { assert.strictEqual(i.kind, 2, `${cmd} ${i.label} kind`); }
      assert.ok(it.every((i) => (i.detail ?? '').startsWith(`${cmd} ${i.label}`)), `${cmd}: detail begins with the signature`);
    }
  });

  test('words after a sub-command match its own sub-commands, options and enumerations', async () => {
    assert.ok((await r.labels('string is integer -|')).includes('-strict'));
    assert.ok((await r.labels('string map -|')).includes('-nocase'));
    assert.ok((await r.labels('string compare -|')).includes('-length'));
    assert.ok((await r.labels('string is |')).includes('alpha'));
    assert.ok((await r.labels('dict |')).includes('for'));
  });

  test('widget created in the file: its own methods', async () => {
    const b = await r.labels('button .w\n.w |');
    for (const m of ['configure', 'cget', 'invoke', 'flash']) { assert.ok(b.includes(m), `button: ${m}`); }
    assert.ok(!b.includes('curselection'), 'a button has no curselection');
    const e = await r.labels('ttk::entry .e\n.e |');
    for (const m of ['configure', 'cget', 'insert', 'delete', 'get']) { assert.ok(e.includes(m), `ttk::entry: ${m}`); }
    const l = await r.labels('listbox .l\n.l |');
    for (const m of ['curselection', 'insert', 'configure']) { assert.ok(l.includes(m), `listbox: ${m}`); }
    const c = await r.labels('canvas .c\n.c |');
    assert.ok(c.includes('create') && c.includes('coords'));
  });

  test('widget path unknown: configure and cget only', async () => {
    assert.deepStrictEqual(sorted(await r.labels('.nowhere |')), ['cget', 'configure']);
  });

  test('widget in a variable: set w [button ...]', async () => {
    const l = await r.labels('set w [button .w]\n$w |');
    assert.ok(l.includes('invoke') && l.includes('cget'));
    const l2 = await r.labels('proc p {} {\n  set t [ttk::entry .e]\n  $t |\n}');
    assert.ok(l2.includes('insert'));
  });

  test('Class new / create for workspace classes', async () => {
    const l = await r.labels('oo::class create Foo {\n method m {} {}\n}\nFoo |');
    assert.ok(l.includes('new') && l.includes('create'), l.join(' '));
  });

  test('sub-commands of procs and unknown commands: nothing', async () => {
    assert.deepStrictEqual(await r.labels('proc area {w h} {}\narea |'), []);
    assert.deepStrictEqual(await r.labels('nosuchcommand |'), []);
  });
});

suite('Tcl completion: options and values (spec 3)', function () {
  this.timeout(60000);
  const conn = new LspConnection();
  let indexed = false;
  let r: ReturnType<typeof requester>;
  suiteSetup(async function () {
    if (!tclshPath) { this.skip(); }
    conn.on('notification', (m: string) => { if (m === 'tcl/indexed') { indexed = true; } });
    conn.start({ interpreter: tclshPath!, serverPath });
    const uri = pathToFileURL(fixtures).toString();
    await conn.request('initialize', { processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: 'lsp' }], capabilities: {}, initializationOptions: { ignoredCommands: [] } });
    conn.notify('initialized', {});
    for (let i = 0; i < 200 && !indexed; i++) { await new Promise((res) => setTimeout(res, 100)); }
    r = requester(conn, fixtures, 'scratch_opt');
  });
  suiteTeardown(async () => { await conn.stop(); });

  const optionCases: Array<[string, string[]]> = [
    ['lsort -', ['-integer', '-decreasing', '-index', '-command']],
    ['lsearch -', ['-exact', '-glob', '-regexp', '-all']],
    ['regexp -', ['-nocase', '-all', '-inline']],
    ['regsub -', ['-all', '-nocase']],
    ['switch -', ['-exact', '-glob', '-regexp']],
    ['puts -', ['-nonewline']],
    ['glob -', ['-directory', '-nocomplain', '-types']],
    ['subst -', ['-nocommands', '-novariables']],
    ['exec -', ['-keepnewline']],
    ['return -', ['-code', '-level']],
    ['fconfigure stdout -', ['-buffering', '-translation', '-encoding']],
    ['unset -', ['-nocomplain']],
    ['string compare -', ['-nocase', '-length']],
    ['string equal -', ['-nocase', '-length']],
    ['string map -', ['-nocase']],
    ['string is integer -', ['-strict', '-failindex']],
    ['button .b -', ['-text', '-command', '-relief', '-background']],
    ['label .l -', ['-text', '-image', '-anchor']],
    ['entry .e -', ['-textvariable', '-width', '-show']],
    ['ttk::button .b -', ['-text', '-command']],
    ['ttk::entry .e -', ['-textvariable']],
    ['frame .f -', ['-padx', '-relief']],
    ['listbox .l -', ['-selectmode']],
    ['pack .b -', ['-side', '-fill', '-expand', '-padx']],
    ['grid .b -', ['-row', '-column', '-sticky', '-columnspan']],
    ['place .b -', ['-x', '-y', '-relwidth']],
    ['tk_messageBox -', ['-message', '-type', '-icon', '-title']]
  ];
  for (const [src, opts] of optionCases) {
    test(`options: ${src}`, async () => {
      const l = await r.labels(src + '|');
      for (const o of opts) { assert.ok(l.includes(o), `${src} should offer ${o}, got ${l.slice(0, 15).join(' ')}`); }
      assert.ok(l.every((x) => x.startsWith('-')), `only options after "-": ${l.filter((x) => !x.startsWith('-')).join(' ')}`);
    });
  }

  test('empty word at a leading position offers options', async () => {
    assert.ok((await r.labels('lsort |')).includes('-integer'));
    assert.ok((await r.labels('regexp |')).includes('-nocase'));
    assert.ok((await r.labels('lsort -integer |')).includes('-decreasing'), 'a flag takes no value');
  });

  test('leading commands: no options after the first non-option word', async () => {
    assert.ok(!(await r.labels('lsort $l |')).some((x) => x.startsWith('-')));
    assert.ok(!(await r.labels('regexp -all {a} |')).some((x) => x.startsWith('-')));
  });

  test('trailing commands: no options on the positional words', async () => {
    assert.ok(!(await r.labels('button |')).some((x) => x.startsWith('-')), 'pathName position');
    assert.ok((await r.labels('button .b |')).includes('-text'), 'after pathName');
    assert.ok((await r.labels('pack .a .b -|')).includes('-side'), 'after several widgets');
  });

  test('options already present are not offered again, aliases count as one', async () => {
    const a = await r.labels('lsort -integer -decreasing -|');
    assert.ok(!a.includes('-integer') && !a.includes('-decreasing') && a.includes('-index'));
    const b = await r.labels('button .b -bg red -|');
    assert.ok(!b.includes('-bg') && !b.includes('-background'), 'alias -bg hides -background');
    const c = await r.labels('button .b -background red -|');
    assert.ok(!c.includes('-background') && !c.includes('-bg'), '-background hides -bg');
    const d = await r.labels('button .b -text hi -|');
    assert.ok(!d.includes('-text') && d.includes('-command'));
    const e = await r.labels('string compare -nocase -|');
    assert.ok(!e.includes('-nocase') && e.includes('-length'));
  });

  test('an option that takes a value is followed by its value: free value offers nothing', async () => {
    assert.deepStrictEqual(await r.labels('button .b -text |'), []);
    assert.deepStrictEqual(await r.labels('lsort -index |'), []);
    assert.deepStrictEqual(await r.labels('pack .b -padx |'), []);
    const afterValue = await r.labels('button .b -text hi |');
    assert.ok(afterValue.includes('-command'), 'once the value is typed, options are offered again');
  });

  const enums: Array<[string, string[]]> = [
    ['button .b -relief ', ['flat', 'groove', 'raised', 'ridge', 'solid', 'sunken']],
    ['pack .b -side ', ['left', 'right', 'top', 'bottom']],
    ['button .b -state ', ['normal', 'active', 'disabled']],
    ['button .b -anchor ', ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw', 'center']],
    ['pack .b -fill ', ['none', 'x', 'y', 'both']],
    ['scale .s -orient ', ['horizontal', 'vertical']],
    ['label .l -justify ', ['left', 'center', 'right']],
    ['button .b -compound ', ['none', 'bottom', 'top', 'left', 'right', 'center']],
    ['text .t -wrap ', ['none', 'char', 'word']],
    ['listbox .l -selectmode ', ['single', 'browse', 'multiple', 'extended']],
    ['fconfigure stdout -buffering ', ['full', 'line', 'none']],
    ['fconfigure stdout -translation ', ['auto', 'binary', 'cr', 'crlf', 'lf']],
    ['return -code ', ['ok', 'error', 'return', 'break', 'continue']]
  ];
  for (const [src, values] of enums) {
    test(`enumerated values: ${src.trim()}`, async () => {
      const l = await r.labels(src + '|');
      for (const v of values) { assert.ok(l.includes(v), `${src}should offer ${v}, got ${l.join(' ')}`); }
      assert.ok(l.every((x) => !x.startsWith('-')), 'values, not options');
    });
  }

  test('enumerated value with a partial word', async () => {
    const l = await r.labels('button .b -relief su|');
    assert.ok(l.includes('sunken'));
  });

  test('.w cget offers option names only; .w configure offers options of the widget', async () => {
    const g = await r.labels('button .b\n.b cget |');
    assert.ok(g.includes('-text') && g.every((x) => x.startsWith('-')), g.join(' '));
    const c = await r.labels('button .b\n.b configure -|');
    assert.ok(c.includes('-text') && c.includes('-command'));
    const v = await r.labels('button .b\n.b configure -relief |');
    assert.ok(v.includes('raised'));
    const e = await r.labels('ttk::entry .e\n.e configure -|');
    assert.ok(e.includes('-textvariable'));
  });

  test('an option offered twice never appears in the list', async () => {
    const l = await r.labels('button .b -');
    // unrelated to the cursor: sanity check of de-duplication on the list of a fresh request
    const l2 = await r.labels('button .b -|');
    assert.strictEqual(new Set(l2).size, l2.length, 'no duplicate labels');
    assert.ok(Array.isArray(l));
  });
});

suite('Tcl completion: procs, methods, inheritance (spec 4, 6)', function () {
  this.timeout(60000);
  const conn = new LspConnection();
  let indexed = false;
  let r: ReturnType<typeof requester>;
  suiteSetup(async function () {
    if (!tclshPath) { this.skip(); }
    conn.on('notification', (m: string) => { if (m === 'tcl/indexed') { indexed = true; } });
    conn.start({ interpreter: tclshPath!, serverPath });
    const uri = pathToFileURL(fixtures).toString();
    await conn.request('initialize', { processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: 'lsp' }], capabilities: {}, initializationOptions: { ignoredCommands: [] } });
    conn.notify('initialized', {});
    for (let i = 0; i < 200 && !indexed; i++) { await new Promise((res) => setTimeout(res, 100)); }
    r = requester(conn, fixtures, 'scratch_oo');
  });
  suiteTeardown(async () => { await conn.stop(); });

  const dog = 'oo::class create Dog {\n  constructor {name {age 1}} {}\n  method bark {times {loud 1}} {}\n  method eat {} { my | }\n}\n';
  const cat = 'oo::class create Cat {\n  method meow {} {}\n}\n';

  test('my: methods of the class plus destroy, eval, varname, variable', async () => {
    const l = await r.labels(dog);
    for (const m of ['bark', 'eat', 'destroy', 'eval', 'varname', 'variable']) { assert.ok(l.includes(m), `my should offer ${m}: ${l.join(' ')}`); }
  });

  test('my does not offer the methods of another class', async () => {
    const l = await r.labels(cat + dog);
    assert.ok(l.includes('bark') && !l.includes('meow'));
  });

  test('methods are kind Method with the signature as detail', async () => {
    const it = await r.items(dog);
    const bark = it.find((i) => i.label === 'bark')!;
    assert.strictEqual(bark.kind, 2);
    assert.match(bark.detail ?? '', /bark times \?loud\?/);
  });

  test('$obj after set obj [Class new ...]', async () => {
    const l = await r.labels(cat + dog.replace('my |', '') + 'set d [Dog new rex]\n$d |');
    assert.ok(l.includes('bark') && l.includes('destroy') && !l.includes('meow'), l.join(' '));
  });

  test('$obj after Class create obj', async () => {
    const l = await r.labels(dog.replace('my |', '') + 'Dog create fido rex\n$fido |');
    assert.ok(l.includes('bark'), `Class create obj, then $obj: ${l.join(' ')}`);
  });

  test('$obj inside a proc body', async () => {
    const l = await r.labels(dog.replace('my |', '') + 'proc walk {} {\n  set d [Dog new rex]\n  $d |\n}');
    assert.ok(l.includes('bark'));
  });

  test('methods of a method call position only (not further arguments)', async () => {
    const l = await r.labels(dog.replace('my |', '') + 'set d [Dog new rex]\n$d bark |');
    assert.ok(!l.includes('bark'), 'second word is an argument, not a method');
  });

  test('inherited TclOO methods (superclass) are offered on my and on $obj', async () => {
    const src = 'oo::class create Animal {\n  method breathe {} {}\n  method eat {food} {}\n}\n' +
      'oo::class create Dog {\n  superclass Animal\n  method bark {} {}\n  method run {} { my | }\n}\n';
    const l = await r.labels(src);
    for (const m of ['bark', 'breathe', 'eat']) { assert.ok(l.includes(m), `my should offer inherited ${m}: ${l.join(' ')}`); }
    const o = await r.labels(src.replace('my |', '') + 'set d [Dog new]\n$d |');
    for (const m of ['bark', 'breathe', 'eat']) { assert.ok(o.includes(m), `$d should offer ${m}: ${o.join(' ')}`); }
  });

  test('inheritance over several levels and superclass given as a class argument', async () => {
    const src = 'oo::class create A {\n  method a {} {}\n}\noo::class create B {\n  superclass A\n  method b {} {}\n}\n' +
      'oo::class create C {\n  superclass B\n  method c {} {}\n}\nset o [C new]\n$o |';
    const l = await r.labels(src);
    for (const m of ['a', 'b', 'c']) { assert.ok(l.includes(m), `$o should offer ${m}: ${l.join(' ')}`); }
    const base = await r.labels('oo::class create A {\n  method a {} {}\n}\nset o [A new]\n$o |');
    assert.ok(!base.includes('b'));
  });

  test('inherited method signature in signature help', async () => {
    const src = 'oo::class create Animal {\n  method eat {food {qty 1}} {}\n}\noo::class create Dog {\n  superclass Animal\n}\nset d [Dog new]\n$d eat |';
    const s = await r.sig(src);
    assert.ok(s && s.signatures.length === 1, 'signature help for an inherited method');
    assert.match(s!.signatures[0].label, /eat food \?qty\?/);
  });

  test('itcl: methods after the object name, inherited methods (inherit)', async () => {
    const src = 'itcl::class Base {\n  public method hello {name} {}\n}\nitcl::class Derived {\n  inherit Base\n  public method run {x {y 1}} {}\n}\nDerived obj\n$obj |';
    const l = await r.labels(src);
    for (const m of ['run', 'hello']) { assert.ok(l.includes(m), `itcl $obj should offer ${m}: ${l.join(' ')}`); }
  });

  test('workspace procs: arguments are not completed', async () => {
    assert.deepStrictEqual(await r.labels('proc area {w {h 1}} {}\narea |'), []);
  });

  test('signature help of workspace procs: defaults give ?name?, last args gives ?arg ...?', async () => {
    const a = await r.sig('proc area {w {h 1} args} {}\narea 1 |');
    assert.strictEqual(a!.signatures[0].label, 'area w ?h? ?arg ...?');
    assert.deepStrictEqual(paramTexts(a!), ['w', '?h?', '?arg ...?']);
    assert.strictEqual(a!.activeParameter, 1);
    const b = await r.sig('proc area {w {h 1}} {}\narea |');
    assert.strictEqual(b!.signatures[0].label, 'area w ?h?');
    assert.strictEqual(b!.activeParameter, 0);
    const c = await r.sig('proc nothing {} {}\nnothing |');
    assert.ok(c === null || c.signatures[0].parameters.length === 0);
  });

  test('signature help: the active parameter follows the typed words', async () => {
    const p = 'proc area {w h {d 1}} {}\n';
    assert.strictEqual((await r.sig(p + 'area |'))!.activeParameter, 0);
    assert.strictEqual((await r.sig(p + 'area 1 |'))!.activeParameter, 1);
    assert.strictEqual((await r.sig(p + 'area 1 2 |'))!.activeParameter, 2);
    assert.strictEqual((await r.sig(p + 'area 1 2|'))!.activeParameter, 1, 'cursor on the 2nd word');
    assert.strictEqual((await r.sig('proc a {x args} {}\na 1 2 3 4 |'))!.activeParameter, 1, 'stays on the repeatable last token');
    assert.strictEqual((await r.sig('lappend v a b c |'))!.activeParameter, 1, 'builtin ?value ...?');
  });

  test('signature help in nested contexts', async () => {
    const p = 'proc area {w h} {}\n';
    assert.strictEqual((await r.sig(p + 'set x [area 1 |'))!.activeParameter, 1);
    assert.strictEqual((await r.sig(p + 'if {1} { area 1 | }'))!.activeParameter, 1);
    assert.strictEqual((await r.sig(p + 'puts a; area |'))!.activeParameter, 0);
    assert.strictEqual((await r.sig(p + 'area \\\n  1 |'))!.activeParameter, 1);
  });

  test('signature help of builtins and sub-commands: parameters are the top-level tokens', async () => {
    const p = await r.sig('puts |');
    assert.deepStrictEqual(paramTexts(p!), ['?-nonewline?', '?channelId?', 'string']);
    const s = await r.sig('string compare x|');
    assert.match(s!.signatures[0].label, /^string compare \?-nocase\? \?-length int\? string1 string2$/);
    assert.deepStrictEqual(paramTexts(s!), ['?-nocase?', '?-length int?', 'string1', 'string2']);
    assert.strictEqual(s!.activeParameter, 2, 'options are skipped when the word is not an option');
    assert.strictEqual((await r.sig('string compare x |'))!.activeParameter, 3);
    assert.strictEqual((await r.sig('string compare -nocase x |'))!.activeParameter, 3);
    assert.strictEqual((await r.sig('string compare -length 3 x |'))!.activeParameter, 3, 'an option consumes its value');
    assert.strictEqual((await r.sig('puts -nonewline stdout |'))!.activeParameter, 2);
  });

  test('signature help of a method: label and parameters', async () => {
    const src = dog.replace('my |', '') + 'set d [Dog new rex]\n';
    const s = await r.sig(src + '$d bark |');
    assert.match(s!.signatures[0].label, /bark times \?loud\?/);
    assert.strictEqual(s!.activeParameter, 0);
    assert.deepStrictEqual(paramTexts(s!), ['times', '?loud?']);
    assert.strictEqual((await r.sig(src + '$d bark 1 |'))!.activeParameter, 1);
  });

  test('signature help of the constructor through Class new / create', async () => {
    const src = dog.replace('my |', '');
    const s = await r.sig(src + 'Dog new |');
    assert.ok(s, 'constructor signature help for new');
    assert.deepStrictEqual(paramTexts(s!), ['name', '?age?']);
    const c = await r.sig(src + 'Dog create fido |');
    assert.ok(c, 'constructor signature help for create');
    assert.deepStrictEqual(paramTexts(c!), ['name', '?age?']);
  });

  test('signature help shape: activeSignature 0 and one signature', async () => {
    const s: any = await r.sig('puts |');
    assert.strictEqual(s.activeSignature, 0);
    assert.strictEqual(s.signatures.length, 1);
    assert.ok(typeof s.activeParameter === 'number');
  });

  test('signature help is null for an unknown command', async () => {
    const s = await r.sig('nosuchcommand_xyz 1 |');
    assert.ok(s === null || s.signatures.length === 0);
  });
});

suite('Tcl completion: real packages (spec 2, 4, 5, 6)', function () {
  this.timeout(90000);
  const dirs: string[] = [];
  let ws = '';
  let conn: LspConnection;
  let r: ReturnType<typeof requester>;
  let initResult: any;
  let nIndexed = 0;

  /** A real package written to disk, found by `package require` and analysed through the Packages API. */
  function writePackage(root: string): void {
    const dir = path.join(root, 'lib', 'tpkg_real');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pkgIndex.tcl'), 'package ifneeded tpkg_real 1.0 [list source [file join $dir tpkg_real.tcl]]\n');
    fs.writeFileSync(path.join(dir, 'tpkg_real.tcl'), [
      'package provide tpkg_real 1.0',
      'namespace eval tpkg_real {',
      '  proc add {a {b 2} args} {}',
      '  proc greet {name} {}',
      '  namespace ensemble create -map {add ::tpkg_real::add greet ::tpkg_real::greet}',
      '}',
      'proc tpkg_real_calc {x {y 1} args} {}',
      'oo::class create tpkg_real::Base {',
      '  method hello {name {greeting hi}} {}',
      '  method wave {} {}',
      '}',
      'oo::class create tpkg_real::Child {',
      '  superclass tpkg_real::Base',
      '  constructor {a {b 2}} {}',
      '  method run {x} {}',
      '}',
      ''
    ].join('\n'));
  }

  suiteSetup(async function () {
    if (!tclshPath) { this.skip(); }
    ws = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-comp-pkg-'));
    dirs.push(ws);
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-comp-cache-'));
    dirs.push(cache);
    const pkgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-comp-lib-'));
    dirs.push(pkgRoot);
    writePackage(pkgRoot);
    fs.writeFileSync(path.join(ws, 'main.tcl'), 'package require tpkg_real\n');
    conn = new LspConnection();
    conn.on('notification', (m: string) => { if (m === 'tcl/packagesIndexed') { nIndexed++; } });
    conn.start({ interpreter: tclshPath!, serverPath });
    const uri = pathToFileURL(ws).toString();
    initResult = await conn.request('initialize', { processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: 'ws' }], capabilities: {}, initializationOptions: { tclshPath, packagesCacheDir: cache, packagesAutoPath: [path.join(pkgRoot, 'lib')] } });
    conn.notify('initialized', {});
    for (let i = 0; i < 300 && nIndexed < 1; i++) { await new Promise((res) => setTimeout(res, 100)); }
    r = requester(conn, ws, 'doc');
  });
  suiteTeardown(async () => {
    if (conn) { await conn.stop(); }
    dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  });

  test('the package was really analysed (Packages API)', async () => {
    const res = await conn.request<{ packages: Array<{ name: string; status: string; error: string; signature: { commands: Array<{ name: string; kind: string }> } | null }> }>('tcl/packages', {});
    const p = res.packages.find((x) => x.name === 'tpkg_real');
    assert.ok(p, 'tpkg_real listed');
    assert.strictEqual(p!.status, 'ok', p!.error);
    const kinds = new Map(p!.signature!.commands.map((c) => [c.name.replace(/^::/, ''), c.kind]));
    assert.strictEqual(kinds.get('tpkg_real'), 'ensemble');
    assert.strictEqual(kinds.get('tpkg_real_calc'), 'proc');
    assert.strictEqual(kinds.get('tpkg_real::Child'), 'oo-class');
  });

  const use = 'package require tpkg_real\n';

  test('package commands are added to command-name completion (kind Function, detail "package name")', async () => {
    const it = await r.items(use + 'tpkg_real_ca|');
    const c = it.find((i) => i.label === 'tpkg_real_calc');
    assert.ok(c, `tpkg_real_calc offered: ${it.map((i) => i.label).join(' ')}`);
    assert.strictEqual(c!.kind, 3);
    assert.match(c!.detail ?? '', /package tpkg_real/);
  });

  test('package ensemble: sub-commands', async () => {
    const l = await r.labels(use + 'tpkg_real |');
    assert.ok(l.includes('add') && l.includes('greet'), l.join(' '));
  });

  test('package ensemble: signature help of the sub-command', async () => {
    const s = await r.sig(use + 'tpkg_real add 1 |');
    assert.ok(s, 'signature help');
    assert.strictEqual(s!.signatures[0].label, 'tpkg_real add a ?b? ?arg ...?');
    assert.strictEqual(s!.activeParameter, 1);
  });

  test('package proc: signature help from its args', async () => {
    const s = await r.sig(use + 'tpkg_real_calc 1 2 3 |');
    assert.strictEqual(s!.signatures[0].label, 'tpkg_real_calc x ?y? ?arg ...?');
    assert.deepStrictEqual(paramTexts(s!), ['x', '?y?', '?arg ...?']);
    assert.strictEqual(s!.activeParameter, 2);
    assert.deepStrictEqual(await r.labels(use + 'tpkg_real_calc |'), [], 'arguments are not completed');
  });

  test('package class: new / create', async () => {
    const l = await r.labels(use + 'tpkg_real::Child |');
    assert.ok(l.includes('new') && l.includes('create'), l.join(' '));
  });

  test('package class: constructor signature help', async () => {
    const s = await r.sig(use + 'tpkg_real::Child new |');
    assert.ok(s, 'constructor signature help');
    assert.deepStrictEqual(paramTexts(s!), ['a', '?b?']);
  });

  test('package class: own and inherited methods on $obj (superclass analysed from the package)', async () => {
    const l = await r.labels(use + 'set c [tpkg_real::Child new 1]\n$c |');
    for (const m of ['run', 'hello', 'wave', 'destroy']) { assert.ok(l.includes(m), `$c should offer ${m}: ${l.join(' ')}`); }
  });

  test('package class: signature help of an inherited method', async () => {
    const s = await r.sig(use + 'set c [tpkg_real::Child new 1]\n$c hello |');
    assert.ok(s, 'signature help for inherited package method');
    assert.deepStrictEqual(paramTexts(s!), ['name', '?greeting?']);
  });

  test('a workspace class deriving from a package class offers the package methods', async () => {
    const src = use + 'oo::class create Mine {\n  superclass tpkg_real::Base\n  method own {} { my | }\n}\n';
    const l = await r.labels(src);
    for (const m of ['own', 'hello', 'wave']) { assert.ok(l.includes(m), `my should offer ${m}: ${l.join(' ')}`); }
  });

  test('trigger characters are announced in the capabilities (spec 8)', async () => {
    const caps = initResult.capabilities;
    assert.deepStrictEqual(sorted(caps.completionProvider.triggerCharacters), sorted(['$', ':', ' ', '-', '.']));
    assert.deepStrictEqual(sorted(caps.signatureHelpProvider.triggerCharacters), sorted([' ', '-']));
    assert.deepStrictEqual(caps.signatureHelpProvider.retriggerCharacters, [' ']);
  });
});

suite('Tcl completion: performance (spec 8)', function () {
  this.timeout(120000);

  test('a request takes less than 30 ms on a 2000-line file, measured inside the server', function () {
    if (!tclshPath) { this.skip(); }
    const out = execFileSync(tclshPath!, [path.join(fixtures, '..', 'completion', 'bench.tcl'), serverPath], { encoding: 'utf8', timeout: 100000 });
    const rows = out.trim().split(/\r?\n/).map((l) => l.split(' '));
    assert.ok(rows.length >= 8, `bench output: ${out}`);
    for (const [name, median, max] of rows) {
      assert.ok(parseFloat(median) < 30, `${name}: median ${median} ms`);
      assert.ok(parseFloat(max) < 30, `${name}: worst case ${max} ms`);
    }
  });
});
