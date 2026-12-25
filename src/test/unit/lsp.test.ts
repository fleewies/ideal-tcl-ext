import * as assert from 'assert';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LspConnection } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const serverPath = path.join(root, 'lsp', 'server.tcl');
const fixtures = path.join(root, 'test', 'fixtures', 'lsp');
const uriOf = (...parts: string[]): string => pathToFileURL(path.join(fixtures, ...parts)).toString();
/** Compares server URIs with ours (drive letter case and %3A differ on Windows). */
const samePath = (uri: string, ...parts: string[]): boolean =>
  decodeURIComponent(uri).toLowerCase() === decodeURIComponent(uriOf(...parts)).toLowerCase();

interface Pos { line: number; character: number }
interface Range { start: Pos; end: Pos }
interface Location { uri: string; range: Range }
interface Diagnostic { range: Range; severity: number; message: string }
interface DocSymbol { name: string; kind: number; children: DocSymbol[]; selectionRange: Range }
interface CompletionItem { label: string; kind: number; detail?: string }

class Client {
  readonly conn = new LspConnection();
  readonly diagnostics = new Map<string, Diagnostic[]>();
  private waiters: Array<() => boolean> = [];
  indexed = false;
  stderr = '';

  constructor(tclsh: string) {
    this.conn.on('notification', (method: string, params: { uri: string; diagnostics: Diagnostic[] }) => {
      if (method === 'textDocument/publishDiagnostics') {
        this.diagnostics.set(decodeURIComponent(params.uri).toLowerCase(), params.diagnostics);
      } else if (method === 'tcl/indexed') {
        this.indexed = true;
      }
      this.waiters = this.waiters.filter((w) => !w());
    });
    this.conn.on('stderr', (t: string) => (this.stderr += t));
    this.conn.start({ interpreter: tclsh, serverPath });
  }

  diagnosticsOf(...parts: string[]): Diagnostic[] | undefined {
    return this.diagnostics.get(decodeURIComponent(uriOf(...parts)).toLowerCase());
  }

  waitFor(cond: () => boolean, timeoutMs = 20000): Promise<void> {
    if (cond()) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout; server stderr:\n${this.stderr}`)), timeoutMs);
      this.waiters.push(() => {
        if (cond()) {
          clearTimeout(timer);
          resolve();
          return true;
        }
        return false;
      });
    });
  }

  open(text: string, ...parts: string[]): string {
    const uri = uriOf(...parts);
    this.conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text } });
    return uri;
  }

  at(uri: string, line: number, character: number): object {
    return { textDocument: { uri }, position: { line, character } };
  }
}

suite('Tcl language server', function () {
  this.timeout(60000);
  let client: Client;
  const fs = require('fs') as typeof import('fs');
  const read = (...parts: string[]): string => fs.readFileSync(path.join(fixtures, ...parts), 'utf8');

  suiteSetup(async function () {
    const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
    if (!tclsh) {
      this.skip();
    }
    client = new Client(tclsh!);
    const init = await client.conn.request<{ capabilities: Record<string, unknown> }>('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(fixtures).toString(),
      workspaceFolders: [{ uri: pathToFileURL(fixtures).toString(), name: 'lsp' }],
      capabilities: {},
      initializationOptions: { ignoredCommands: [] },
    });
    for (const cap of ['documentSymbolProvider', 'definitionProvider', 'referencesProvider', 'hoverProvider', 'completionProvider', 'workspaceSymbolProvider']) {
      assert.ok(init.capabilities[cap], `missing capability ${cap}`);
    }
    client.conn.notify('initialized', {});
    await client.waitFor(() => client.indexed);
  });

  suiteTeardown(async () => {
    await client?.conn.stop();
  });

  test('document symbols: namespaces, procs, classes and methods', async () => {
    const uri = client.open(read('lib.tcl'), 'lib.tcl');
    const syms = await client.conn.request<DocSymbol[]>('textDocument/documentSymbol', { textDocument: { uri } });
    const names = syms.map((s) => `${s.kind}:${s.name}`);
    assert.deepStrictEqual(names, ['3:::geo', '5:Shape', '12:log']);
    assert.deepStrictEqual(syms[0].children.map((s) => `${s.kind}:${s.name}`), ['13:unit', '12:area', '12:perimeter']);
    assert.deepStrictEqual(syms[1].children.map((s) => `${s.kind}:${s.name}`), ['8:name', '9:constructor', '6:describe', '6:label']);
    assert.deepStrictEqual(syms[0].children[1].selectionRange, { start: { line: 8, character: 9 }, end: { line: 8, character: 13 } });
  });

  test('document symbols: TclOO forward, self methods, oo::define and oo::objdefine merged into the class, variables', async () => {
    const uri = client.open(read('shapes.tcl'), 'shapes.tcl');
    const syms = await client.conn.request<Array<DocSymbol & { detail: string }>>('textDocument/documentSymbol', { textDocument: { uri } });
    const tree = (list: Array<DocSymbol & { detail?: string }>): string[] =>
      list.map((s) => `${s.kind}:${s.name}${s.detail ? ` (${s.detail})` : ''}${s.children.length ? ` [${tree(s.children).join(', ')}]` : ''}`);
    assert.deepStrictEqual(tree(syms), [
      '3:::draw [13:count, 13:pen, 12:reset]',
      // oo::define and oo::objdefine of the class go into its node, as one line per class.
      '5:::draw::Canvas (oo::class) [8:items, 9:constructor, 6:add (item), 6:say (forward puts), 6:create_default (self), 6:clear, 6:instances (self)]',
    ]);
  });

  test('go to definition across files (indexed from disk, path with a space)', async () => {
    const uri = client.open(read('main.tcl'), 'main.tcl');
    // "geo::area" on line 9 (0-based 8).
    const defs = await client.conn.request<Location[]>('textDocument/definition', client.at(uri, 8, 20));
    assert.strictEqual(defs.length, 1);
    assert.ok(samePath(defs[0].uri, 'lib.tcl'), defs[0].uri);
    assert.deepStrictEqual(defs[0].range.start, { line: 8, character: 9 });

    const util = await client.conn.request<Location[]>('textDocument/definition', client.at(uri, 16, 13));
    assert.ok(samePath(util[0].uri, 'sub dir', 'util.tcl'), util[0].uri);
    // After the accented comment line, columns are still right.
    assert.deepStrictEqual(util[0].range, { start: { line: 1, character: 5 }, end: { line: 1, character: 18 } });
  });

  test('definition of a method called with my', async () => {
    const uri = uriOf('lib.tcl');
    const defs = await client.conn.request<Location[]>('textDocument/definition', client.at(uri, 24, 21));
    assert.strictEqual(defs[0].range.start.line, 26);
  });

  test('find references includes the declaration and qualified calls', async () => {
    const uri = uriOf('lib.tcl');
    const refs = await client.conn.request<Location[]>('textDocument/references',
      { ...client.at(uri, 13, 11), context: { includeDeclaration: true } });
    const where = refs.map((r) => `${path.basename(decodeURIComponent(r.uri))}:${r.range.start.line}`).sort();
    assert.deepStrictEqual(where, ['lib.tcl:13', 'main.tcl:9']);

    const noDecl = await client.conn.request<Location[]>('textDocument/references',
      { ...client.at(uri, 31, 7), context: { includeDeclaration: false } });
    assert.deepStrictEqual(noDecl.map((r) => r.range.start.line), [9]);
  });

  test('hover shows the proc signature and its comment', async () => {
    const uri = uriOf('main.tcl');
    const h = await client.conn.request<{ contents: { value: string } }>('textDocument/hover', client.at(uri, 8, 18));
    assert.match(h.contents.value, /proc geo::area \{width \{height 1\}\}/);
    assert.match(h.contents.value, /Area of a rectangle\.\nReturns width \* height\./);
    const b = await client.conn.request<{ contents: { value: string } }>('textDocument/hover', client.at(uri, 11, 5));
    assert.match(b.contents.value, /puts \?-nonewline\? \?channelId\? string/);
  });

  test('completion: commands, variables, subcommands', async () => {
    const uri = client.open('proc p {alpha beta} {\n    set gamma 1\n    \n    puts $\n    string \n}\n', 'scratch.tcl');
    const cmds = await client.conn.request<{ items: CompletionItem[] }>('textDocument/completion', client.at(uri, 2, 4));
    const labels = cmds.items.map((i) => i.label);
    for (const l of ['geo::area', 'log', 'Shape', 'puts', 'lsearch', 'ttk::button', 'p']) {
      assert.ok(labels.includes(l), `missing ${l}`);
    }
    const vars = await client.conn.request<{ items: CompletionItem[] }>('textDocument/completion', client.at(uri, 3, 10));
    assert.deepStrictEqual(vars.items.map((i) => i.label).sort(), ['alpha', 'beta', 'gamma']);
    const subs = await client.conn.request<{ items: CompletionItem[] }>('textDocument/completion', client.at(uri, 4, 11));
    const subLabels = subs.items.map((i) => i.label);
    assert.ok(subLabels.includes('toupper') && subLabels.includes('length'), subLabels.join(' '));
  });

  test('document symbols: one node per class when only oo::define commands define it', async () => {
    const uri = client.open('oo::define Fill method load {} {}\noo::define Fill method check {} {}\n'
      + 'namespace eval ns { proc a {} {} }\nnamespace eval ns { proc b {} {} }\n', 'scratch_merge.tcl');
    const syms = await client.conn.request<Array<DocSymbol & { detail: string }>>('textDocument/documentSymbol', { textDocument: { uri } });
    assert.deepStrictEqual(syms.map((s) => `${s.kind}:${s.name} ${s.detail} [${s.children.map((c) => c.name).join(', ')}]`),
      ['5:Fill oo::define [load, check]', '3:ns  [a, b]']);
    // The class inside a namespace eval gets the oo::define commands written outside it.
    const uri2 = client.open('namespace eval app {\n  oo::class create Fill { method a {} {} }\n}\n'
      + 'oo::define app::Fill method load {} {}\noo::define ::app::Fill { method check {} {} }\n', 'scratch_merge2.tcl');
    const syms2 = await client.conn.request<DocSymbol[]>('textDocument/documentSymbol', { textDocument: { uri: uri2 } });
    assert.deepStrictEqual(syms2.map((s) => `${s.name} [${s.children.map((c) => `${c.name} [${c.children.map((m) => m.name).join(', ')}]`).join(', ')}]`),
      ['app [Fill [a, load, check]]']);
    client.conn.notify('textDocument/didClose', { textDocument: { uri: uri2 } });
    client.conn.notify('textDocument/didClose', { textDocument: { uri } });
  });

  test('oo::define in another file is linked to its class', async () => {
    const uri = client.open(read('shapes_ext.tcl'), 'shapes_ext.tcl');
    const syms = await client.conn.request<Array<DocSymbol & { detail: string }>>('textDocument/documentSymbol', { textDocument: { uri } });
    assert.deepStrictEqual(syms.map((s) => `${s.kind}:${s.name} ${s.detail} [${s.children.map((c) => c.name).join(', ')}]`),
      ['5:::draw::Canvas oo::define \u00b7 shapes.tcl:11 [count]']);
    // Go to definition on the class name goes to "oo::class create".
    const defs = await client.conn.request<Location[]>('textDocument/definition', client.at(uri, 2, 20));
    assert.strictEqual(defs.length, 1);
    assert.ok(samePath(defs[0].uri, 'shapes.tcl'), defs[0].uri);
    assert.deepStrictEqual(defs[0].range.start, { line: 10, character: 17 });
    // The method is a member of the class for Ctrl+T.
    const ws = await client.conn.request<Array<{ name: string; containerName: string }>>('workspace/symbol', { query: 'canvas::count' });
    assert.deepStrictEqual(ws.map((s) => `${s.name} in ${s.containerName}`), ['draw::Canvas::count in draw::Canvas']);
    await client.waitFor(() => !!client.diagnosticsOf('shapes_ext.tcl'));
    assert.deepStrictEqual(client.diagnosticsOf('shapes_ext.tcl'), []);
  });

  test('workspace symbols', async () => {
    const r = await client.conn.request<Array<{ name: string }>>('workspace/symbol', { query: 'perim' });
    assert.deepStrictEqual(r.map((s) => s.name), ['geo::perimeter']);
    // Characters in order, case ignored, as VS Code matches.
    const fuzzy = await client.conn.request<Array<{ name: string }>>('workspace/symbol', { query: 'GPer' });
    assert.deepStrictEqual(fuzzy.map((s) => s.name), ['geo::perimeter']);
  });

  test('workspace symbols: namespaces, forwards, self and object methods', async () => {
    const r = await client.conn.request<Array<{ name: string; kind: number; containerName: string; location: Location }>>(
      'workspace/symbol', { query: 'draw' });
    const got = r.map((s) => `${s.kind}:${s.name}:${s.containerName}`);
    for (const want of ['3:draw:', '5:draw::Canvas:draw', '6:draw::Canvas::add:draw::Canvas', '6:draw::Canvas::say:draw::Canvas',
      '6:draw::Canvas::create_default:draw::Canvas', '6:draw::Canvas::instances:draw::Canvas', '12:draw::reset:draw']) {
      assert.ok(got.includes(want), `missing ${want} in ${got.join(' ')}`);
    }
    const ns = r.find((s) => s.name === 'draw')!;
    assert.ok(samePath(ns.location.uri, 'shapes.tcl'), ns.location.uri);
    assert.deepStrictEqual(ns.location.range.start, { line: 2, character: 15 });
  });

  test('diagnostics: braces, unknown commands, argument counts', async () => {
    client.open(read('errors.tcl'), 'errors.tcl');
    await client.waitFor(() => !!client.diagnosticsOf('errors.tcl'));
    const d = client.diagnosticsOf('errors.tcl')!.map((x) => `${x.range.start.line}:${x.range.start.character} ${x.severity} ${x.message}`);
    assert.deepStrictEqual(d, [
      '7:15 1 missing close-brace',
      '8:11 2 this block is probably the one missing its close-brace (see indentation)',
      '3:0 2 wrong # args: should be "twoArgs a b"',
      '4:0 2 wrong # args: should be "twoArgs a b"',
      '5:0 2 wrong # args: should be "llength list"',
      '6:0 2 unknown command "undefinedThing"',
    ]);
  });

  test('no false positives on packages, handles, widgets and imports', async () => {
    await client.waitFor(() => !!client.diagnosticsOf('main.tcl'));
    assert.deepStrictEqual(client.diagnosticsOf('main.tcl'), []);
    await client.waitFor(() => !!client.diagnosticsOf('lib.tcl'));
    assert.deepStrictEqual(client.diagnosticsOf('lib.tcl'), []);
    await client.waitFor(() => !!client.diagnosticsOf('shapes.tcl'));
    assert.deepStrictEqual(client.diagnosticsOf('shapes.tcl'), []);
  });

  test('CRLF: a backslash before CRLF continues the command (dict keys are not commands)', async () => {
    const text = [
      'set d [dict create \\',
      '    name "carre" \\',
      '    size 10]',
      'proc two {a b} {}',
      'two 1 \\',
      '    2',
      'two 1',
      '',
    ].join('\r\n');
    client.open(text, 'crlf.tcl');
    await client.waitFor(() => !!client.diagnosticsOf('crlf.tcl'));
    const d = client.diagnosticsOf('crlf.tcl')!.map((x) => `${x.range.start.line}:${x.range.start.character} ${x.message}`);
    assert.deepStrictEqual(d, ['6:0 wrong # args: should be "two a b"']);
    client.conn.notify('textDocument/didClose', { textDocument: { uri: uriOf('crlf.tcl') } });
  });

  test('braces in the comments of a block count, as in Tcl', async () => {
    const check = async (name: string, text: string): Promise<string[]> => {
      client.open(text, name);
      await client.waitFor(() => !!client.diagnosticsOf(name));
      const d = client.diagnosticsOf(name)!.map((x) => `${x.range.start.line}:${x.range.start.character} ${x.message}`);
      client.conn.notify('textDocument/didClose', { textDocument: { uri: uriOf(name) } });
      return d;
    };
    // Tcl: missing close-brace
    assert.deepStrictEqual(await check('comment1.tcl', 'proc f {} {\n    # if {$x} {\n    set a 1\n}\nf\n'), [
      '0:10 missing close-brace',
      '1:14 unbalanced brace in a comment: Tcl counts the braces of comments inside a braced block',
    ]);
    // Tcl: invalid command name "}"
    assert.deepStrictEqual(await check('comment2.tcl', 'proc f {} {\n    # }\n    set a 1\n}\nf\n'),
      ['3:0 unmatched close-brace: the block above ends earlier (Tcl counts the braces of comments)']);
    assert.deepStrictEqual(await check('comment3.tcl',
      '# if {$x} {\nproc f {} {\n    # if {$x} { a } ) ]\n    # \\{\n    set a {#ff0000}\n}\nf\nset colors {\n    #ff0000\n    #00ff00 }\n'), []);
  });

  test('tdom commands are known', async () => {
    client.open('package require tdom\nset doc [dom parse $xml]\ndomNode [$doc documentElement] asXML\n', 'tdom.tcl');
    await client.waitFor(() => !!client.diagnosticsOf('tdom.tcl'));
    assert.deepStrictEqual(client.diagnosticsOf('tdom.tcl'), []);
    client.conn.notify('textDocument/didClose', { textDocument: { uri: uriOf('tdom.tcl') } });
  });

  test('TclOO helpers are known', async () => {
    client.open('oo::configurable create P {\n    constructor {} { classvariable n; link show; after 1 [callback show]; mymethod show }\n}\n', 'oo.tcl');
    await client.waitFor(() => !!client.diagnosticsOf('oo.tcl'));
    assert.deepStrictEqual(client.diagnosticsOf('oo.tcl'), []);
    client.conn.notify('textDocument/didClose', { textDocument: { uri: uriOf('oo.tcl') } });
  });

  test('NaN as a word and [namespace path] do not stop the analysis of the workspace', async () => {
    client.open([
      'set v NaN', 'lappend l nan', 'if {$v eq "NaN"} {}', 'puts [namespace path]', 'NaN::f nan',
      'proc nan {nan} { return $nan }', 'oo::class create C { forward NaN nan; constructor NaN {} }', 'unknownOdd', ''].join('\n'), 'odd_words.tcl');
    client.open('proc p {} {}\nunknownOther\n', 'odd_other.tcl');
    await client.waitFor(() => !!client.diagnosticsOf('odd_words.tcl') && !!client.diagnosticsOf('odd_other.tcl'));
    const messages = (name: string) => client.diagnosticsOf(name)!.map((x) => x.message);
    assert.ok(messages('odd_words.tcl').includes('unknown command "unknownOdd"'));
    assert.deepStrictEqual(messages('odd_other.tcl'), ['unknown command "unknownOther"']);
    for (const name of ['odd_words.tcl', 'odd_other.tcl']) {
      client.conn.notify('textDocument/didClose', { textDocument: { uri: uriOf(name) } });
    }
  });

  test('edits update diagnostics and the index', async () => {
    const uri = uriOf('scratch.tcl');
    client.diagnostics.clear();
    client.conn.notify('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: 'proc fresh {x} {}\nfresh 1\nfresh\nunknownOne\n' }],
    });
    // A flush of the previous text may still arrive: wait for the new one
    await client.waitFor(() => !!client.diagnosticsOf('scratch.tcl')?.some((x) => x.message.includes('fresh')));
    const d = client.diagnosticsOf('scratch.tcl')!.map((x) => `${x.range.start.line} ${x.message}`);
    assert.deepStrictEqual(d, ['2 wrong # args: should be "fresh x"', '3 unknown command "unknownOne"']);
    client.conn.notify('workspace/didChangeConfiguration', { settings: { ignoredCommands: ['unknown*'], argumentCount: false } });
    client.diagnostics.clear();
    await client.waitFor(() => client.diagnosticsOf('scratch.tcl')?.length === 0);
    assert.deepStrictEqual(client.diagnosticsOf('scratch.tcl'), []);
    client.conn.notify('textDocument/didClose', { textDocument: { uri } });
  });
});
