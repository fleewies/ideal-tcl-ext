import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LspConnection } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });

// Tests derived from docs/specs/hover-docs.md (section 6 and the requirements of sections 1 to 5).

interface Session { conn: LspConnection; uri: string; ws: string; text: string; lines: string[]; }

/** Position {line, character} of the n-th occurrence (default 1st) of `word` inside the line `line`, +offset. */
function at(lines: string[], line: number, word: string, offset = 0, nth = 1): { line: number; character: number } {
  let idx = -1;
  for (let i = 0; i < nth; i++) {
    idx = lines[line].indexOf(word, idx + 1);
  }
  assert.ok(idx >= 0, `"${word}" not found in line ${line}: ${lines[line]}`);
  return { line, character: idx + offset };
}

async function openSession(lines: string[], eol: string, opts: { lsp?: string; libDir?: string; settings?: object } = {}): Promise<Session> {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hspec-'));
  const text = lines.join(eol) + eol;
  fs.writeFileSync(path.join(ws, 'main.tcl'), text);
  const uri = pathToFileURL(path.join(ws, 'main.tcl')).toString();
  const conn = new LspConnection();
  const indexed = new Promise<void>((resolve) => conn.on('notification', (m: string) => { if (m === 'tcl/packagesIndexed') { resolve(); } }));
  conn.start({ interpreter: tclsh!, serverPath: path.join(opts.lsp ?? path.join(root, 'lsp'), 'server.tcl') });
  const u = pathToFileURL(ws).toString();
  await conn.request('initialize', { processId: process.pid, rootUri: u, workspaceFolders: [{ uri: u, name: 'ws' }], capabilities: {},
    initializationOptions: { tclshPath: tclsh, packagesAutoPath: opts.libDir ? [opts.libDir] : [],
      packagesCacheDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hspec-cache-')), ...(opts.settings ?? {}) } });
  conn.notify('initialized', {});
  conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text } });
  if (opts.libDir) {
    await indexed;
  }
  return { conn, uri, ws, text, lines };
}

async function rawHover(s: Session, pos: { line: number; character: number }): Promise<{ contents: { kind?: string; value: string }; range?: any } | null> {
  return s.conn.request('textDocument/hover', { textDocument: { uri: s.uri }, position: pos });
}

async function hover(s: Session, pos: { line: number; character: number }): Promise<string> {
  const r = await rawHover(s, pos);
  return r ? r.contents.value : '';
}

function makeLib(): string {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hspec-lib-'));
  fs.mkdirSync(path.join(lib, 'hspkg'));
  fs.writeFileSync(path.join(lib, 'hspkg', 'pkgIndex.tcl'), 'package ifneeded hspkg 1.2 [list source [file join $dir hspkg.tcl]]\n');
  fs.writeFileSync(path.join(lib, 'hspkg', 'hspkg.tcl'), [
    'package provide hspkg 1.2',
    'namespace eval hspkg {',
    '    # Greets someone politely.',
    '    # Second comment line.',
    '    proc greet {name {how hello}} {}',
    '    proc nodoc {x} {}',
    '    namespace export greet nodoc',
    '    namespace ensemble create -subcommands {greet nodoc}',
    '}',
    'oo::class create hspkg::Counter {',
    '    constructor {start} {set n $start}',
    '    method bump {by} {}',
    '}',
    '',
  ].join('\n'));
  return lib;
}

suite('Hover documentation: manual database (spec section 1)', function () {
  const db = JSON.parse(fs.readFileSync(path.join(root, 'resources', 'docs', 'tcl86.json'), 'utf8'));

  test('top-level shape and version', () => {
    assert.strictEqual(db.version, '8.6');
    for (const k of ['commands', 'widgets', 'options']) {
      assert.ok(db[k] && typeof db[k] === 'object', k);
    }
  });

  test('every command has kind, page, summary, syntax; descriptions are bounded', () => {
    const names = Object.keys(db.commands);
    const emptySyntax: string[] = [];
    assert.ok(names.length > 150, `${names.length} commands`);
    for (const n of names) {
      const c = db.commands[n];
      assert.ok(c.kind === 'tcl' || c.kind === 'tk', `${n}.kind`);
      assert.ok(typeof c.page === 'string' && c.page.length > 0 && !/\.(n|htm)/.test(c.page), `${n}.page`);
      assert.ok(typeof c.summary === 'string', `${n}.summary`);
      assert.ok(Array.isArray(c.syntax) && c.syntax.length <= 10, `${n}.syntax`);
      if (!c.syntax.length) {
        emptySyntax.push(n); // pages about variables or concepts (argc, env, tk_version, colors, ...)
      }
      assert.ok(!n.startsWith('::'), `${n} has a leading ::`);
      if (c.description !== undefined) {
        assert.ok(c.description.length <= 330, `${n}.description is ${c.description.length} characters`);
      }
    }
    assert.ok(emptySyntax.length <= 40 && emptySyntax.length < names.length / 5, `entries without syntax: ${emptySyntax.join(' ')}`);
    for (const real of ['string', 'dict', 'proc', 'button', 'wm', 'ttk::button', 'after']) {
      assert.ok(db.commands[real].syntax.length > 0, `${real} has syntax`);
    }
  });

  test('known commands, namespaced names and kinds', () => {
    assert.strictEqual(db.commands.string.kind, 'tcl');
    assert.strictEqual(db.commands.string.page, 'string');
    for (const n of ['ttk::button', 'tcl::prefix']) {
      assert.ok(db.commands[n], n);
    }
    assert.strictEqual(db.commands.wm.kind, 'tk');
    assert.ok(db.commands.pack);
  });

  test('namespaced TclOO command oo::class is documented (spec section 1 example)', () => {
    assert.ok(db.commands['oo::class'], 'oo::class missing: its page has the title "TclOO Commands", which the generator filters out');
  });

  test('ensemble-like commands have literal sub-command keys', () => {
    const want: Record<string, string[]> = {
      string: ['map', 'match', 'length'], dict: ['get', 'set', 'exists'], info: ['exists', 'procs'], file: ['join', 'exists'],
      array: ['get', 'set'], namespace: ['eval', 'current'], chan: ['puts'], clock: ['seconds', 'format'], after: ['cancel'],
      wm: ['title', 'geometry'], winfo: ['exists', 'children'],
    };
    for (const [cmd, subs] of Object.entries(want)) {
      const sc = db.commands[cmd].subcommands;
      assert.ok(sc, `${cmd}.subcommands`);
      for (const s of subs) {
        assert.ok(sc[s], `${cmd} ${s}`);
        assert.ok(Array.isArray(sc[s].syntax) && sc[s].syntax.length > 0, `${cmd} ${s} syntax`);
        assert.ok(typeof sc[s].summary === 'string', `${cmd} ${s} summary`);
      }
    }
    assert.strictEqual(db.commands.string.subcommands.map.syntax[0], 'string map ?-nocase? mapping string');
  });

  test('widget classes, ttk::widget and standard options', () => {
    for (const w of ['button', 'label', 'entry', 'canvas', 'text', 'ttk::button', 'ttk::widget']) {
      assert.ok(db.widgets[w], `widget ${w}`);
    }
    const b = db.widgets.button;
    assert.strictEqual(b.page, 'button');
    assert.ok(b.methods.invoke && b.methods.invoke.syntax.length);
    assert.ok(b.options['-command']);
    assert.ok(Array.isArray(b.standard) && b.standard.includes('-activebackground'));
    assert.ok(db.options['-text']);
    assert.ok(Object.keys(db.options).length >= 25);
    for (const o of Object.keys(db.options)) {
      assert.ok(o.startsWith('-'), o);
    }
  });

  test('Markdown conversion: no raw nroff or font escapes remain', () => {
    const blob = JSON.stringify(db);
    assert.ok(!/\\f[BIRP]/.test(blob), 'font escape');
    assert.ok(!/\\\(/.test(blob.replace(/\\\\/g, '')), 'special-character escape');
    assert.ok(!/\.(TP|SH|PP|BI|RS|RE)\b/.test(JSON.stringify(Object.values(db.commands).map((c: any) => c.description))), 'nroff request');
  });

  test('the standard options of a widget are not syntax lines', () => {
    for (const [name, c] of Object.entries<any>(db.commands)) {
      assert.ok(!c.syntax.some((l: string) => /^-\w/.test(l)), `${name}: ${c.syntax.join(' | ')}`);
    }
  });

  test('the generator is deterministic and turns manual pages into the documented shape', () => {
    // Small pages written for this test: the real manual is not in the repository
    const pages = path.join(root, 'test', 'fixtures', 'hover-man');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hspec-gen-'));
    const gen = (name: string) => {
      const f = path.join(out, name);
      cp.execFileSync(process.execPath, [path.join(root, 'scripts', 'build-hover-docs.js'), pages, '--out', f], { stdio: 'pipe' });
      return fs.readFileSync(f, 'utf8');
    };
    try {
      const a = gen('a.json');
      assert.strictEqual(a, gen('b.json'), 'two runs differ');
      assert.deepStrictEqual(JSON.parse(a), {
        version: '8.6',
        commands: {
          demo: {
            kind: 'tcl', page: 'demo', summary: 'Show how a page is read',
            syntax: ['demo option arg ?arg ...?'], description: 'Runs `demo` on _arg_ and returns a value.',
            subcommands: { map: { syntax: ['demo map ?-nocase? mapping'], summary: 'Maps _mapping_.' } },
          },
          gadget: {
            kind: 'tk', page: 'gadget', summary: 'Create a gadget',
            syntax: ['gadget pathName ?options?'], description: 'Creates a window.',
          },
        },
        widgets: {
          gadget: {
            page: 'gadget', methods: { invoke: { syntax: ['pathName invoke'], summary: 'Runs the command.' } },
            options: { '-command': 'Script to run.' }, standard: ['-text', '-font'],
          },
        },
        options: { '-text': 'Text to show.' },
      });
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});

suite('Hover documentation: cases (spec sections 2 to 5)', function () {
  this.timeout(90000);
  const lines = [
    /* 0 */ 'package require hspkg',
    /* 1 */ 'set n [string map {a b} $x]',
    /* 2 */ 'dict get $d key',
    /* 3 */ 'info exists v',
    /* 4 */ 'file join a b',
    /* 5 */ 'button .b -text Hi -command run',
    /* 6 */ '.b configure -state disabled',
    /* 7 */ '.b invoke',
    /* 8 */ 'hspkg::greet who',
    /* 9 */ 'hspkg greet who',
    /* 10 */ 'hspkg::Counter new 3',
    /* 11 */ '# Adds two numbers.',
    /* 12 */ 'proc add {a b} {expr {$a + $b}}',
    /* 13 */ 'add 1 2',
    /* 14 */ '# A proc named like a built-in.',
    /* 15 */ 'proc lsearch {l x} {return 0}',
    /* 16 */ 'lsearch $l x',
    /* 17 */ 'puts "plain string $x"; set count 42',
    /* 18 */ 'if {1} {puts inside}  ;# comment text',
    /* 19 */ 'label .l -textvariable v -bogusopt 1',
    /* 20 */ 'ttk::button .tb -text Go',
    /* 21 */ 'hspkg::nodoc 1',
    /* 22 */ 'class .w -text x',
  ];
  let s: Session;

  suiteSetup(async function () {
    if (!tclsh) {
      this.skip();
    }
    s = await openSession(lines, '\n', { libDir: makeLib() });
  });
  suiteTeardown(async () => { await s?.conn.stop(); });

  test('§6.1 command word: syntax, summary and manual link', async () => {
    const h = await hover(s, at(lines, 1, 'string', 2));
    assert.match(h, /```tcl\n[^`]*string option arg \?arg \.\.\.\?/);
    assert.match(h, /https:\/\/www\.tcl-lang\.org\/man\/tcl8\.6\/TclCmd\/string\.htm\b/);
    assert.match(h, /Tcl manual: \[string\]/);
    const r = await rawHover(s, at(lines, 1, 'string', 2));
    assert.strictEqual(r!.contents.kind, 'markdown');
  });

  test('§2 hover range is the word', async () => {
    const r = await rawHover(s, at(lines, 1, 'string', 2));
    assert.ok(r!.range, 'range');
    assert.deepStrictEqual(r!.range.start, { line: 1, character: 7 });
    assert.deepStrictEqual(r!.range.end, { line: 1, character: 13 });
  });

  test('§6.2 sub-commands of string, dict, info, file', async () => {
    assert.match(await hover(s, at(lines, 1, 'map', 1)), /string map \?-nocase\? mapping string/);
    assert.match(await hover(s, at(lines, 2, 'get', 1)), /dict get dictionaryValue/);
    assert.match(await hover(s, at(lines, 3, 'exists', 1)), /info exists varName/);
    assert.match(await hover(s, at(lines, 4, 'join', 1)), /file join name \?name \.\.\.\?/);
    // the link of a sub-command is the page of the command
    assert.match(await hover(s, at(lines, 2, 'get', 1)), /TclCmd\/dict\.htm/);
  });

  test('§6.3 widget options on the creation line and on configure (class inferred)', async () => {
    assert.match(await hover(s, at(lines, 5, '-text', 2)), /Specifies a string to be displayed/);
    assert.match(await hover(s, at(lines, 5, '-command', 2)), /Specifies a Tcl command to associate with the button/);
    assert.match(await hover(s, at(lines, 6, '-state', 2)), /Specifies one of three states for the button/);
    assert.match(await hover(s, at(lines, 5, '-text', 2)), /Tk manual/);
  });

  test('§2 options: standard option fallback, ttk widget and unknown option', async () => {
    assert.match(await hover(s, at(lines, 19, '-textvariable', 3)), /variable/i); // standard option of label
    assert.match(await hover(s, at(lines, 20, '-text', 2)), /string|text/i);      // ttk::button
    assert.strictEqual(await hover(s, at(lines, 19, '-bogusopt', 3)), '');
  });

  test('§6.4 widget method', async () => {
    assert.match(await hover(s, at(lines, 6, 'configure', 2)), /pathName configure \?option\? \?value option value \.\.\.\?/);
    assert.match(await hover(s, at(lines, 7, 'invoke', 2)), /pathName invoke/);
  });

  test('§6.5 package command: signature, version, comment, footer', async () => {
    const h = await hover(s, at(lines, 8, 'greet', 1));
    assert.match(h, /proc hspkg::greet \{name \{how hello\}\}/);
    assert.match(h, /Package `hspkg` 1\.2/);
    assert.match(h, /Greets someone politely\./);
    assert.match(h, /Second comment line\./);
    assert.ok(!/^\s*#/m.test(h), 'comment markers must be removed');
    assert.ok(!/_read from the sources_/.test(h), 'dynamic data carries no static-analysis note');
    // no comment, no text
    const n = await hover(s, at(lines, 21, 'nodoc', 1));
    assert.match(n, /proc hspkg::nodoc \{x\}/);
    assert.ok(!/Greets someone/.test(n));
  });

  test('§6.5 package ensemble sub-command', async () => {
    const h = await hover(s, at(lines, 9, 'greet', 1));
    assert.match(h, /hspkg greet/);
    assert.match(h, /Package `hspkg` 1\.2/);
  });

  test('§6.5 package class: constructor and method', async () => {
    const c = await hover(s, at(lines, 10, 'Counter', 1));
    assert.match(c, /class hspkg::Counter/);
    assert.match(c, /Package `hspkg` 1\.2/);
    assert.match(c, /start/);
  });

  test('§3 documentation links of known packages', async () => {
    // the package footer links are exercised through the card of the Tcl-manual packages below
    const s2 = await openSession(['package require sqlite3', 'sqlite3 db :memory:', 'package require http', 'http::geturl x', 'package require json', 'json::json2dict x'], '\n');
    try {
      await new Promise((r) => setTimeout(r, 15000)); // packages are analyzed in the background
      const a = await hover(s2, at(s2.lines, 1, 'sqlite3', 2));
      assert.match(a, /https:\/\/www\.sqlite\.org\/tclsqlite\.html/);
      const b = await hover(s2, at(s2.lines, 3, 'geturl', 1));
      assert.match(b, /tcl8\.6\/TclCmd\/http\.htm/);
    } finally {
      await s2.conn.stop();
    }
  });

  test('§6.6 workspace proc: signature, comment, file name', async () => {
    const h = await hover(s, at(lines, 13, 'add', 1));
    assert.match(h, /proc add \{a b\}/);
    assert.match(h, /Adds two numbers\./);
    assert.match(h, /main\.tcl/);
  });

  test('§6.6 a workspace proc named like a built-in wins', async () => {
    const h = await hover(s, at(lines, 16, 'lsearch', 2));
    assert.match(h, /proc lsearch \{l x\}/);
    assert.match(h, /A proc named like a built-in\./);
    assert.ok(!/TclCmd\/lsearch/.test(h));
  });

  test('§6.9 no card for variable, string literal, comment, brace body, number', async () => {
    assert.strictEqual(await hover(s, at(lines, 1, '$x', 1)), '');               // variable
    assert.strictEqual(await hover(s, at(lines, 17, 'plain string', 3)), '');   // string literal
    assert.strictEqual(await hover(s, at(lines, 17, '42', 1)), '');             // number
    assert.strictEqual(await hover(s, at(lines, 18, 'comment text', 3)), '');   // comment
    assert.strictEqual(await hover(s, at(lines, 1, 'a b', 0)), '');             // brace body
    assert.strictEqual(await hover(s, at(lines, 17, 'count', 2)), '');          // plain argument
    assert.strictEqual(await hover(s, { line: 99, character: 0 }), '');         // past the end
  });

  test('§2 a command word with a substitution or inside a comment line is not documented', async () => {
    assert.strictEqual(await hover(s, at(lines, 11, 'Adds', 1)), '');
  });

  test('§5 hover is fast (median < 20 ms over 20 hovers)', async () => {
    await hover(s, at(lines, 1, 'string', 2));
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t = process.hrtime.bigint();
      await hover(s, at(lines, 1, 'map', 1));
      times.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    times.sort((x, y) => x - y);
    assert.ok(times[10] < 20, `median ${times[10]} ms`);
  });
});

suite('Hover documentation: settings, CRLF, fallback, size', function () {
  this.timeout(90000);

  test('§6.7 manualVersion 9.0 changes Tcl and Tk links, and back to 8.6; descriptions unchanged', async function () {
    if (!tclsh) { this.skip(); }
    const lines = ['string length x', 'button .b -text x', 'wm title . x'];
    const s = await openSession(lines, '\n');
    try {
      const before = await hover(s, at(lines, 0, 'string', 2));
      assert.match(before, /tcl8\.6\/TclCmd\/string\.htm\b/);
      s.conn.notify('workspace/didChangeConfiguration', { settings: { hoverManualVersion: '9.0' } });
      const tcl9 = await hover(s, at(lines, 0, 'string', 2));
      assert.match(tcl9, /https:\/\/www\.tcl-lang\.org\/man\/tcl9\.0\/TclCmd\/string\.html\b/);
      assert.ok(!/tcl8\.6/.test(tcl9));
      assert.match(await hover(s, at(lines, 1, 'button', 2)), /tcl9\.0\/TkCmd\/button\.html\b/);
      assert.match(await hover(s, at(lines, 1, '-text', 2)), /tcl9\.0\/TkCmd\//);
      // same description in both versions
      const strip = (t: string) => t.replace(/tcl(8\.6|9\.0)\/TclCmd\/string\.html?/g, 'X');
      assert.strictEqual(strip(tcl9), strip(before));
      s.conn.notify('workspace/didChangeConfiguration', { settings: { hoverManualVersion: '8.6' } });
      assert.match(await hover(s, at(lines, 0, 'string', 2)), /tcl8\.6\/TclCmd\/string\.htm\b/);
    } finally {
      await s.conn.stop();
    }
  });

  test('§4 manualVersion given in initializationOptions', async function () {
    if (!tclsh) { this.skip(); }
    const lines = ['string length x'];
    const s = await openSession(lines, '\n', { settings: { hoverManualVersion: '9.0' } });
    try {
      assert.match(await hover(s, at(lines, 0, 'string', 2)), /tcl9\.0\/TclCmd\/string\.html/);
    } finally {
      await s.conn.stop();
    }
  });

  test('§6.8 LF and CRLF documents give the same hovers', async function () {
    if (!tclsh) { this.skip(); }
    const lines = ['set n [string map {a b} $x]', 'dict get $d key', 'button .b -text Hi', '.b configure -state x',
      '# Adds.', 'proc add {a b} {expr {$a + $b}}', 'add 1 2'];
    const probes = [at(lines, 0, 'string', 2), at(lines, 0, 'map', 1), at(lines, 1, 'get', 1), at(lines, 2, '-text', 2),
      at(lines, 3, '-state', 2), at(lines, 3, 'configure', 2), at(lines, 6, 'add', 1), at(lines, 5, 'expr', 1)];
    const lf = await openSession(lines, '\n');
    const crlf = await openSession(lines, '\r\n');
    try {
      for (const p of probes) {
        const a = await hover(lf, p);
        const b = await hover(crlf, p);
        assert.strictEqual(b, a, `line ${p.line} char ${p.character}`);
        assert.notStrictEqual(a, '', `line ${p.line} char ${p.character} has no hover`);
      }
      const ra = await rawHover(lf, probes[0]);
      const rb = await rawHover(crlf, probes[0]);
      assert.deepStrictEqual(rb!.range, ra!.range);
    } finally {
      await lf.conn.stop();
      await crlf.conn.stop();
    }
  });

  test('§6.10 without the database file the builtins.tcl text is used, no error', async function () {
    if (!tclsh) { this.skip(); }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hspec-nodb-'));
    fs.cpSync(path.join(root, 'lsp'), path.join(tmp, 'lsp'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'resources'));
    for (const f of fs.readdirSync(path.join(root, 'resources'))) {
      if (f !== 'docs') {
        fs.cpSync(path.join(root, 'resources', f), path.join(tmp, 'resources', f), { recursive: true });
      }
    }
    const lines = ['string length x', 'button .b -text x'];
    const s = await openSession(lines, '\n', { lsp: path.join(tmp, 'lsp') });
    try {
      await new Promise((r) => setTimeout(r, 600)); // the background load has run (and failed)
      const withDb = await openSession(lines, '\n');
      let ref = '';
      try { ref = await hover(withDb, at(lines, 0, 'string', 2)); } finally { await withDb.conn.stop(); }
      const h = await hover(s, at(lines, 0, 'string', 2));
      assert.notStrictEqual(h, '', 'builtins.tcl text expected');
      assert.ok(!/tcl-lang\.org\/man/.test(h), 'no manual link without the database');
      assert.notStrictEqual(h, ref);
      assert.match(h, /string/);
      // the server is still alive
      assert.ok(await rawHover(s, at(lines, 1, 'button', 2)) !== undefined);
    } finally {
      await s.conn.stop();
    }
  });

  test('§5 median of 20 hovers < 20 ms on a 2000-line file (LF and CRLF)', async function () {
    if (!tclsh) { this.skip(); }
    const lines: string[] = [];
    for (let i = 0; i < 400; i++) {
      lines.push(`# helper ${i}`, `proc p${i} {a b} {expr {$a + $b}}`, `set v${i} [string map {a b} $a]`, `dict get $d k${i}`, `button .b${i} -text T${i} -command p${i}`);
    }
    assert.strictEqual(lines.length, 2000);
    for (const eol of ['\n', '\r\n']) {
      const s = await openSession(lines, eol);
      try {
        await new Promise((r) => setTimeout(r, 600));
        const probe = at(lines, 1902, 'string', 2);
        await hover(s, probe);
        const times: number[] = [];
        for (let i = 0; i < 20; i++) {
          const t = process.hrtime.bigint();
          const h = await hover(s, i % 2 ? at(lines, 1904, '-text', 2) : at(lines, 1902, 'map', 1));
          times.push(Number(process.hrtime.bigint() - t) / 1e6);
          assert.notStrictEqual(h, '');
        }
        times.sort((x, y) => x - y);
        assert.ok(times[10] < 20, `${JSON.stringify(eol)}: median ${times[10]} ms`);
      } finally {
        await s.conn.stop();
      }
    }
  });
});
