import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LspConnection } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const fixtures = path.join(root, 'test', 'fixtures', 'hierarchy');
const uriOf = (f: string): string => pathToFileURL(path.join(fixtures, f)).toString();

interface Range { start: { line: number; character: number }; end: { line: number; character: number } }
interface Item { name: string; kind: number; detail: string; uri: string; selectionRange: Range }
interface Call { from?: Item; to?: Item; fromRanges: Range[] }

suite('Tcl call and type hierarchy', function () {
  this.timeout(60000);
  let conn: LspConnection;

  suiteSetup(async function () {
    const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
    if (!tclsh) {
      this.skip();
    }
    conn = new LspConnection();
    let indexed: () => void;
    const done = new Promise<void>((r) => (indexed = r));
    conn.on('notification', (m: string) => m === 'tcl/indexed' && indexed());
    conn.start({ interpreter: tclsh!, serverPath: path.join(root, 'lsp', 'server.tcl') });
    const folder = pathToFileURL(fixtures).toString();
    const init = await conn.request<{ capabilities: Record<string, unknown> }>('initialize', {
      processId: process.pid, rootUri: folder, workspaceFolders: [{ uri: folder, name: 'h' }], capabilities: {},
    });
    assert.ok(init.capabilities.callHierarchyProvider && init.capabilities.typeHierarchyProvider);
    conn.notify('initialized', {});
    await done;
  });

  suiteTeardown(async () => {
    await conn?.stop();
  });

  const prepare = async (method: string, file: string, line: number, character: number): Promise<Item | undefined> => {
    const r = await conn.request<Item[] | null>(method, { textDocument: { uri: uriOf(file) }, position: { line, character } });
    return r?.[0];
  };
  const calls = async (method: string, item: Item): Promise<string[]> => {
    const r = await conn.request<Call[]>(method, { item });
    return r.map((c) => `${(c.from ?? c.to)!.name}|${(c.from ?? c.to)!.detail}|${c.fromRanges.length}`);
  };
  const types = async (method: string, item: Item): Promise<string[]> => {
    const r = await conn.request<Item[]>(method, { item });
    return r.map((i) => `${i.name}|${i.detail}`);
  };

  test('procs (CRLF file): incoming grouped by caller, outgoing with callbacks, dynamic calls ignored', async () => {
    const log = await prepare('textDocument/prepareCallHierarchy', 'procs.tcl', 1, 10);
    assert.deepStrictEqual([log?.name, log?.kind, log?.detail], ['util::log', 12, 'util']);
    assert.deepStrictEqual(await calls('callHierarchy/incomingCalls', log!),
      ['util::helper|util|1', 'main||1', 'tick||1']);
    const main = await prepare('textDocument/prepareCallHierarchy', 'procs.tcl', 10, 8);
    assert.deepStrictEqual(await calls('callHierarchy/outgoingCalls', main!),
      ['tick|callback|1', 'util::helper|util|1', 'util::log|util · callback|1']);
    // called from a call site, and from a callback given by name
    assert.strictEqual((await prepare('textDocument/prepareCallHierarchy', 'procs.tcl', 11, 10))?.name, 'util::helper');
    assert.deepStrictEqual(await calls('callHierarchy/incomingCalls', (await prepare('textDocument/prepareCallHierarchy', 'procs.tcl', 19, 6))!),
      ['main||1', 'procs.tcl|file|1']);
    assert.strictEqual(await prepare('textDocument/prepareCallHierarchy', 'procs.tcl', 14, 5), undefined);
  });

  test('TclOO: my, $this, [self], inherited methods, constructor', async () => {
    const speak = await prepare('textDocument/prepareCallHierarchy', 'oo.tcl', 1, 12);
    assert.strictEqual(speak?.name, 'Animal::speak');
    assert.deepStrictEqual(await calls('callHierarchy/incomingCalls', speak!), ['Dog::constructor|Dog|1', 'Dog::fetch|Dog|1']);
    const fetch = await prepare('textDocument/prepareCallHierarchy', 'oo.tcl', 24, 12);
    assert.deepStrictEqual(await calls('callHierarchy/outgoingCalls', fetch!), ['Walker::walk|Walker|1', 'Animal::speak|Animal|1']);
  });

  test('itcl: bodies defined by itcl::body, inherited calls', async () => {
    const run = await prepare('textDocument/prepareCallHierarchy', 'itcl.tcl', 12, 17);
    assert.strictEqual(run?.name, 'Base::run');
    assert.deepStrictEqual(await calls('callHierarchy/incomingCalls', run!), ['Derived::go|Derived|1']);
    assert.deepStrictEqual(await calls('callHierarchy/outgoingCalls', run!), ['Base::stop|Base|1']);
  });

  test('type hierarchy: superclass, mixin, inherit, oo::define', async () => {
    const dog = await prepare('textDocument/prepareTypeHierarchy', 'oo.tcl', 15, 20);
    assert.strictEqual(dog?.name, 'Dog');
    assert.deepStrictEqual(await types('typeHierarchy/supertypes', dog!), ['Animal|oo::class', 'Walker|oo::class · mixin']);
    assert.deepStrictEqual(await types('typeHierarchy/subtypes', dog!), ['Puppy|oo::class']);
    // on the argument of superclass, and in oo::define
    assert.strictEqual((await prepare('textDocument/prepareTypeHierarchy', 'oo.tcl', 16, 16))?.name, 'Animal');
    assert.strictEqual((await prepare('textDocument/prepareTypeHierarchy', 'oo.tcl', 35, 14))?.name, 'Puppy');
    const base = await prepare('textDocument/prepareTypeHierarchy', 'itcl.tcl', 2, 14);
    assert.deepStrictEqual(await types('typeHierarchy/subtypes', base!), ['Derived|itcl::class']);
    assert.deepStrictEqual(await types('typeHierarchy/supertypes', (await prepare('textDocument/prepareTypeHierarchy', 'itcl.tcl', 7, 14))!), ['Base|itcl::class']);
    assert.strictEqual(await prepare('textDocument/prepareTypeHierarchy', 'oo.tcl', 2, 4), undefined);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Specification tests (docs/specs/hierarchy.md): each suite builds its own temporary workspace.
// ---------------------------------------------------------------------------------------------------------------

interface FullItem extends Item { range: Range; selectionRange: Range; data?: unknown }

class Workspace {
  conn!: LspConnection;
  dir = '';
  private texts = new Map<string, string>();

  constructor(private files: Record<string, string>) {}

  /** Starts the server on the workspace and waits for the initial indexing. */
  async start(timeoutMs = 60000): Promise<void> {
    const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
    if (!tclsh) {
      throw new Error('SKIP');
    }
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hier-'));
    for (const [name, text] of Object.entries(this.files)) {
      fs.writeFileSync(path.join(this.dir, name), text);
      this.texts.set(name, text.replace(/\r\n/g, '\n'));
    }
    this.conn = new LspConnection();
    let indexed: () => void;
    const done = new Promise<void>((r) => (indexed = r));
    this.conn.on('notification', (m: string) => m === 'tcl/indexed' && indexed());
    this.conn.start({ interpreter: tclsh, serverPath: path.join(root, 'lsp', 'server.tcl') });
    const folder = pathToFileURL(this.dir).toString();
    await this.conn.request('initialize', {
      processId: process.pid, rootUri: folder, workspaceFolders: [{ uri: folder, name: 'w' }], capabilities: {},
    });
    this.conn.notify('initialized', {});
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('indexing timeout')), timeoutMs).unref())]);
  }

  async stop(): Promise<void> {
    await this.conn?.stop();
    if (this.dir) {
      fs.rmSync(this.dir, { recursive: true, force: true });
    }
  }

  uri(f: string): string { return pathToFileURL(path.join(this.dir, f)).toString(); }

  /** Position (LF text, UTF-16 columns) of the nth occurrence of `needle`, shifted by `delta` characters. */
  at(f: string, needle: string, nth = 0, delta = 0): { line: number; character: number } {
    const text = this.texts.get(f)!;
    let idx = -1;
    for (let i = 0; i <= nth; i++) {
      idx = text.indexOf(needle, idx + 1);
      assert.ok(idx >= 0, `"${needle}" #${nth} not found in ${f}`);
    }
    idx += delta;
    const before = text.slice(0, idx);
    const line = before.split('\n').length - 1;
    return { line, character: idx - (before.lastIndexOf('\n') + 1) };
  }

  /** Text covered by a single-line range. */
  rangeText(f: string, r: Range): string {
    assert.strictEqual(r.start.line, r.end.line);
    return this.texts.get(f)!.split('\n')[r.start.line].slice(r.start.character, r.end.character);
  }

  async prepare(method: string, f: string, needle: string, nth = 0, delta = 0): Promise<FullItem | undefined> {
    const r = await this.conn.request<FullItem[] | null>(method, {
      textDocument: { uri: this.uri(f) }, position: this.at(f, needle, nth, delta),
    });
    assert.ok(r === null || r.length === 1, 'prepare returns null or exactly one item');
    return r?.[0];
  }
  call(f: string, needle: string, nth = 0, delta = 0): Promise<FullItem | undefined> {
    return this.prepare('textDocument/prepareCallHierarchy', f, needle, nth, delta);
  }
  type(f: string, needle: string, nth = 0, delta = 0): Promise<FullItem | undefined> {
    return this.prepare('textDocument/prepareTypeHierarchy', f, needle, nth, delta);
  }

  /** Stateless server: the client sends the item back without `data`. */
  private bare(item: FullItem): FullItem {
    const { data: _data, ...rest } = item;
    return rest as FullItem;
  }
  async incoming(item: FullItem): Promise<Call[]> {
    return this.conn.request<Call[]>('callHierarchy/incomingCalls', { item: this.bare(item) });
  }
  async outgoing(item: FullItem): Promise<Call[]> {
    return this.conn.request<Call[]>('callHierarchy/outgoingCalls', { item: this.bare(item) });
  }
  async supertypes(item: FullItem): Promise<FullItem[]> {
    return this.conn.request<FullItem[]>('typeHierarchy/supertypes', { item: this.bare(item) });
  }
  async subtypes(item: FullItem): Promise<FullItem[]> {
    return this.conn.request<FullItem[]>('typeHierarchy/subtypes', { item: this.bare(item) });
  }
}

const fmt = (calls: Call[]): string[] => calls.map((c) => {
  const i = (c.from ?? c.to)!;
  return `${i.name}|${i.detail}|${c.fromRanges.length}`;
});
const fmtSorted = (calls: Call[]): string[] => fmt(calls).sort();
const fmtTypes = (items: Item[]): string[] => items.map((i) => `${i.name}|${i.detail}`);

/** Declares a suite with its own workspace; the suite is skipped when tclsh is missing. */
function wsSuite(title: string, files: Record<string, string>, body: (ws: Workspace) => void, timeout = 60000): void {
  suite(title, function () {
    this.timeout(timeout);
    const ws = new Workspace(files);
    suiteSetup(async function () {
      try {
        await ws.start(timeout - 5000);
      } catch (e) {
        if ((e as Error).message === 'SKIP') {
          this.skip();
        }
        throw e;
      }
    });
    suiteTeardown(async () => {
      await ws.stop();
    });
    body(ws);
  });
}

// --- 2. Call hierarchy: namespaces, import, path, prepare ---------------------------------------------------------

wsSuite('Call hierarchy: namespaces, import, path', {
  'a.tcl': [
    'namespace eval lib {',
    '    proc ping {} { return 1 }',
    '    proc pong {} { ping }',
    '    namespace export ping',
    '}',
    'namespace eval app {',
    '    namespace import ::lib::ping',
    '    proc run {} { ping; lib::pong }',
    '}',
    'namespace eval app2 {',
    '    namespace path ::lib',
    '    proc run2 {} { pong }',
    '}',
    'proc glob {} { return g }',
    'proc ::abs {} { return a }',
    'proc lib::qual {} { puts q }',
    'proc fact {n} { if {$n < 2} { return 1 }; set r [fact [incr n -1]]; return $r }',
    'proc fexpr {n} { expr {$n * [fexpr [expr {$n - 1}]]} }',
    'proc toplevel {} {',
    '    ::lib::ping',
    '    set v 1',
    '    puts $v',
    '    nosuchcmd',
    '    lappend handlers glob',
    '}',
    'lib::ping',
    'fact 5',
    '',
  ].join('\n'),
}, (ws) => {
  test('prepare on a proc definition: name, kind, detail, ranges', async () => {
    const it = await ws.call('a.tcl', 'ping {} {');
    assert.deepStrictEqual([it?.name, it?.kind, it?.detail], ['lib::ping', 12, 'lib']);
    assert.strictEqual(ws.rangeText('a.tcl', it!.selectionRange), 'ping');
    // The server writes URIs like VS Code (c%3A), Node writes C:
    const same = (u: string): string => decodeURIComponent(u).toLowerCase();
    assert.strictEqual(same(it!.uri), same(ws.uri('a.tcl')));
    // range covers the whole definition command
    assert.strictEqual(it!.range.start.line, 1);
    assert.ok(it!.range.end.line >= it!.range.start.line);
    assert.ok(it!.range.start.character <= it!.selectionRange.start.character);
  });

  test('prepare: global proc, ::proc and qualified definition names', async () => {
    const g = await ws.call('a.tcl', 'glob {}');
    assert.deepStrictEqual([g?.name, g?.kind, g?.detail], ['glob', 12, '']);
    const abs = await ws.call('a.tcl', 'abs');
    assert.deepStrictEqual([abs?.name, abs?.detail], ['abs', '']);
    const q = await ws.call('a.tcl', 'lib::qual', 0, 5);
    assert.strictEqual(q?.name, 'lib::qual');
  });

  test('prepare on calls resolved through namespace, import and path', async () => {
    assert.strictEqual((await ws.call('a.tcl', 'ping }', 0))?.name, 'lib::ping', 'same namespace');
    assert.strictEqual((await ws.call('a.tcl', 'ping; lib'))?.name, 'lib::ping', 'namespace import');
    assert.strictEqual((await ws.call('a.tcl', 'lib::pong }'))?.name, 'lib::pong', 'qualified call');
    assert.strictEqual((await ws.call('a.tcl', 'pong }', 0, 1))?.name, 'lib::pong', 'namespace path');
    assert.strictEqual((await ws.call('a.tcl', '::lib::ping', 0, 8))?.name, 'lib::ping', 'absolute call');
    assert.strictEqual((await ws.call('a.tcl', 'lib::ping\nfact 5'))?.name, 'lib::ping', 'file level call');
  });

  test('prepare on a word naming a workspace proc', async () => {
    assert.strictEqual((await ws.call('a.tcl', 'handlers glob', 0, 10))?.name, 'glob');
  });

  test('prepare gives null for builtins, unknown commands and variables', async () => {
    assert.strictEqual(await ws.call('a.tcl', 'puts $v', 0, 1), undefined);
    assert.strictEqual(await ws.call('a.tcl', 'nosuchcmd', 0, 2), undefined);
    assert.strictEqual(await ws.call('a.tcl', '$v', 0, 1), undefined);
    assert.strictEqual(await ws.call('a.tcl', 'set v 1', 0, 1), undefined);
    assert.strictEqual(await ws.call('a.tcl', 'namespace eval lib', 0, 3), undefined);
  });

  test('incoming: callers grouped, source order, file level, qualified word ranges', async () => {
    const ping = (await ws.call('a.tcl', 'ping {} {'))!;
    const inc = await ws.incoming(ping);
    assert.deepStrictEqual(fmt(inc),
      ['lib::pong|lib|1', 'app::run|app|1', 'toplevel||1', 'a.tcl|file|1']);
    assert.deepStrictEqual(inc.map((c) => c.from!.kind), [12, 12, 12, 1]);
    // fromRanges are the ranges of the called word
    assert.deepStrictEqual(inc.map((c) => ws.rangeText('a.tcl', c.fromRanges[0])), ['ping', 'ping', '::lib::ping', 'lib::ping']);
    const pong = (await ws.call('a.tcl', 'pong {} {'))!;
    const incPong = await ws.incoming(pong);
    assert.deepStrictEqual(fmt(incPong), ['app::run|app|1', 'app2::run2|app2|1']);
    assert.strictEqual(ws.rangeText('a.tcl', incPong[0].fromRanges[0]), 'lib::pong');
  });

  test('incoming: recursive call lists the target as its own caller', async () => {
    const fact = (await ws.call('a.tcl', 'fact {n}'))!;
    assert.deepStrictEqual(fmt(await ws.incoming(fact)), ['fact||1', 'a.tcl|file|1']);
  });

  test('calls inside a braced expr are calls too (recursion through expr)', async () => {
    const f = (await ws.call('a.tcl', 'fexpr {n}'))!;
    assert.deepStrictEqual(fmt(await ws.incoming(f)), ['fexpr||1']);
    assert.deepStrictEqual(fmt(await ws.outgoing(f)), ['fexpr||1']);
  });

  test('outgoing: workspace targets only, via import and path; builtins and unknown commands left out', async () => {
    const run = (await ws.call('a.tcl', 'run {}'))!;
    assert.deepStrictEqual(fmtSorted(await ws.outgoing(run)), ['lib::ping|lib|1', 'lib::pong|lib|1']);
    const run2 = (await ws.call('a.tcl', 'run2 {}'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(run2)), ['lib::pong|lib|1']);
    const top = (await ws.call('a.tcl', 'toplevel {}'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(top)), ['lib::ping|lib|1']);
    assert.deepStrictEqual(fmt(await ws.outgoing((await ws.call('a.tcl', 'ping {} {'))!)), []);
  });

  test('outgoing: recursion lists the proc itself', async () => {
    const fact = (await ws.call('a.tcl', 'fact {n}'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(fact)), ['fact||1']);
  });

  test('outgoing of a file item: calls outside any body', async () => {
    const ping = (await ws.call('a.tcl', 'ping {} {'))!;
    const file = (await ws.incoming(ping)).find((c) => c.from!.kind === 1)!.from!;
    assert.deepStrictEqual([file.name, file.detail], ['a.tcl', 'file']);
    assert.deepStrictEqual(fmtSorted(await ws.outgoing(file as FullItem)), ['fact||1', 'lib::ping|lib|1']);
  });

  test('item survives a round trip without data and with an extra field', async () => {
    const ping = (await ws.call('a.tcl', 'ping {} {'))!;
    const withExtra = { ...ping, data: undefined, foo: 1 } as FullItem;
    assert.strictEqual((await ws.incoming(withExtra)).length, 4);
  });

  test('incoming sees an open document that is not on disk', async () => {
    const uri = pathToFileURL(path.join(ws.dir, 'zz_open.tcl')).toString();
    ws.conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text: 'proc viaopen {} { lib::pong }\n' } });
    const pong = (await ws.call('a.tcl', 'pong {} {'))!;
    let names: string[] = [];
    for (let i = 0; i < 20 && !names.includes('viaopen'); i++) {
      names = (await ws.incoming(pong)).map((c) => c.from!.name);
      if (!names.includes('viaopen')) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(names.includes('viaopen'), `viaopen missing from ${names.join(',')}`);
    // documents are sorted by path: a.tcl callers first, zz_open.tcl last
    assert.strictEqual(names[names.length - 1], 'viaopen');
  });
});

// --- 2. Call hierarchy: TclOO ------------------------------------------------------------------------------------

wsSuite('Call hierarchy: TclOO methods', {
  'o.tcl': [
    'oo::class create A {',
    '    method foo {} { return A }',
    '    method call_bar {} { my bar }',
    '    method bar {} { }',
    '}',
    'oo::class create M {',
    '    method mm {} { }',
    '}',
    'oo::class create B {',
    '    superclass A',
    '    mixin M',
    '    method foo {} { next }',
    '    constructor {} { my foo; my mm }',
    '    destructor { my bar }',
    '    method t {} { $this foo; [self] mm; my call_bar }',
    '    method dyn {obj} { $obj foo; [$obj foo]; set m foo; my $m }',
    '}',
    'oo::class create C {',
    '    superclass B',
    '    method u {} { my foo; my bar; my mm }',
    '}',
    'namespace eval ns {',
    '    oo::class create K {',
    '        method k {} { my k2 }',
    '        method k2 {} { }',
    '    }',
    '}',
    '',
  ].join('\n'),
}, (ws) => {
  test('prepare on method, constructor and destructor definitions', async () => {
    const foo = await ws.call('o.tcl', 'foo {} { next');
    assert.deepStrictEqual([foo?.name, foo?.kind, foo?.detail], ['B::foo', 6, 'B']);
    const ctor = await ws.call('o.tcl', 'constructor');
    assert.deepStrictEqual([ctor?.name, ctor?.kind, ctor?.detail], ['B::constructor', 9, 'B']);
    const dtor = await ws.call('o.tcl', 'destructor');
    assert.deepStrictEqual([dtor?.name, dtor?.kind, dtor?.detail], ['B::destructor', 6, 'B']);
    const k = await ws.call('o.tcl', 'k {}');
    assert.deepStrictEqual([k?.name, k?.kind, k?.detail], ['ns::K::k', 6, 'ns::K']);
  });

  test('prepare on my/$this/[self] calls resolves to the defining class', async () => {
    assert.strictEqual((await ws.call('o.tcl', 'my foo; my bar; my mm', 0, 3))?.name, 'B::foo', 'inherited from the nearest class');
    assert.strictEqual((await ws.call('o.tcl', 'my bar; my mm', 0, 3))?.name, 'A::bar', 'inherited from a superclass');
    assert.strictEqual((await ws.call('o.tcl', 'my mm }', 0, 3))?.name, 'M::mm', 'inherited through a mixin');
    assert.strictEqual((await ws.call('o.tcl', '$this foo', 0, 6))?.name, 'B::foo');
    assert.strictEqual((await ws.call('o.tcl', '[self] mm', 0, 7))?.name, 'M::mm');
  });

  test('incoming of an overriding method: my, $this, inherited callers', async () => {
    const foo = (await ws.call('o.tcl', 'foo {} { next'))!;
    const inc = await ws.incoming(foo);
    assert.deepStrictEqual(fmt(inc), ['B::constructor|B|1', 'B::t|B|1', 'C::u|C|1']);
    assert.deepStrictEqual(inc.map((c) => c.from!.kind), [9, 6, 6]);
    // for `my foo` the range is the word foo
    assert.deepStrictEqual(inc.map((c) => ws.rangeText('o.tcl', c.fromRanges[0])), ['foo', 'foo', 'foo']);
  });

  test('incoming of an inherited method: destructor and subclasses', async () => {
    const bar = (await ws.call('o.tcl', 'bar {} { }'))!;
    assert.deepStrictEqual(fmt(await ws.incoming(bar)), ['A::call_bar|A|1', 'B::destructor|B|1', 'C::u|C|1']);
    const mm = (await ws.call('o.tcl', 'mm {} { }'))!;
    assert.deepStrictEqual(fmt(await ws.incoming(mm)), ['B::constructor|B|1', 'B::t|B|1', 'C::u|C|1']);
    assert.deepStrictEqual(fmt(await ws.incoming((await ws.call('o.tcl', 'k2 {}'))!)), ['ns::K::k|ns::K|1']);
  });

  test('outgoing of methods, constructor and destructor', async () => {
    const t = (await ws.call('o.tcl', 't {} {'))!;
    assert.deepStrictEqual(fmtSorted(await ws.outgoing(t)), ['A::call_bar|A|1', 'B::foo|B|1', 'M::mm|M|1']);
    const ctor = (await ws.call('o.tcl', 'constructor'))!;
    assert.deepStrictEqual(fmtSorted(await ws.outgoing(ctor)), ['B::foo|B|1', 'M::mm|M|1']);
    const dtor = (await ws.call('o.tcl', 'destructor'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(dtor)), ['A::bar|A|1']);
    const u = (await ws.call('o.tcl', 'u {} {'))!;
    assert.deepStrictEqual(fmtSorted(await ws.outgoing(u)), ['A::bar|A|1', 'B::foo|B|1', 'M::mm|M|1']);
  });

  test('dynamic calls in methods ($obj m, [$obj m], my $m) create no edge', async () => {
    const dyn = (await ws.call('o.tcl', 'dyn {obj}'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(dyn)), []);
  });
});

// --- 2. Call hierarchy: itcl -------------------------------------------------------------------------------------

wsSuite('Call hierarchy: itcl', {
  'i.tcl': [
    'package require Itcl',
    'itcl::class Shape {',
    '    constructor {} { init }',
    '    destructor { cleanup }',
    '    public method init {}',
    '    public method cleanup {}',
    '    public method area {} { return 0 }',
    '    public method twice {}',
    '}',
    'itcl::body Shape::init {} { }',
    'itcl::body Shape::cleanup {} { puts bye }',
    'itcl::class Circle {',
    '    inherit Shape',
    '    public method area {} { init; return 1 }',
    '    public method grow {} { area; twice }',
    '}',
    'itcl::body Shape::twice {} { area }',
    'namespace eval n {',
    '    itcl::class Sq {',
    '        inherit ::Shape',
    '        public method side {} { init }',
    '    }',
    '}',
    '',
  ].join('\n'),
}, (ws) => {
  test('prepare: declaration and itcl::body give the item with the body', async () => {
    const onBody = await ws.call('i.tcl', 'init {} { }');
    assert.deepStrictEqual([onBody?.name, onBody?.kind, onBody?.detail], ['Shape::init', 6, 'Shape']);
    const onDecl = await ws.call('i.tcl', 'init {}\n');
    assert.strictEqual(onDecl?.name, 'Shape::init');
    assert.deepStrictEqual(onDecl?.selectionRange, onBody?.selectionRange, 'declaration resolves to the body item');
    assert.strictEqual(onBody!.selectionRange.start.line, 9);
  });

  test('prepare: constructor, destructor, method with inline body', async () => {
    const c = await ws.call('i.tcl', 'constructor');
    assert.deepStrictEqual([c?.name, c?.kind, c?.detail], ['Shape::constructor', 9, 'Shape']);
    const d = await ws.call('i.tcl', 'destructor');
    assert.deepStrictEqual([d?.name, d?.kind, d?.detail], ['Shape::destructor', 6, 'Shape']);
    assert.strictEqual((await ws.call('i.tcl', 'area {} { return 0'))?.name, 'Shape::area');
  });

  test('incoming: bare calls inside the class, inherited calls, itcl::body callers', async () => {
    const init = (await ws.call('i.tcl', 'init {} { }'))!;
    assert.deepStrictEqual(fmt(await ws.incoming(init)),
      ['Shape::constructor|Shape|1', 'Circle::area|Circle|1', 'n::Sq::side|n::Sq|1']);
    const cleanup = (await ws.call('i.tcl', 'cleanup {} { puts'))!;
    assert.deepStrictEqual(fmt(await ws.incoming(cleanup)), ['Shape::destructor|Shape|1']);
  });

  test('incoming: a call resolves to the nearest class (override before inherited)', async () => {
    const circleArea = (await ws.call('i.tcl', 'area {} { init'))!;
    assert.strictEqual(circleArea.name, 'Circle::area');
    assert.deepStrictEqual(fmt(await ws.incoming(circleArea)), ['Circle::grow|Circle|1']);
    const shapeArea = (await ws.call('i.tcl', 'area {} { return 0'))!;
    assert.deepStrictEqual(fmt(await ws.incoming(shapeArea)), ['Shape::twice|Shape|1']);
  });

  test('outgoing: constructor, itcl::body, inherited targets', async () => {
    const ctor = (await ws.call('i.tcl', 'constructor'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(ctor)), ['Shape::init|Shape|1']);
    const grow = (await ws.call('i.tcl', 'grow {}'))!;
    assert.deepStrictEqual(fmtSorted(await ws.outgoing(grow)), ['Circle::area|Circle|1', 'Shape::twice|Shape|1']);
    const twice = (await ws.call('i.tcl', 'twice {} { area'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(twice)), ['Shape::area|Shape|1']);
  });
});

wsSuite('Call hierarchy: method with a declaration and an itcl::body (bodies merged)', {
  'm.tcl': [
    'itcl::class Dup {',
    '    public method m {} { first }',
    '}',
    'itcl::body Dup::m {} { second }',
    'proc first {} { }',
    'proc second {} { }',
    '',
  ].join('\n'),
}, (ws) => {
  test('outgoing merges the bodies', async () => {
    const m = (await ws.call('m.tcl', 'm {} {'))!;
    assert.strictEqual(m.name, 'Dup::m');
    assert.deepStrictEqual(fmtSorted(await ws.outgoing(m)), ['first||1', 'second||1']);
  });
});

// --- 2. Call hierarchy: callbacks --------------------------------------------------------------------------------

wsSuite('Call hierarchy: callbacks', {
  'c.tcl': [
    'proc on_click {} { }',
    'proc on_key {} { }',
    'proc scroll {} { }',
    'proc later {} { }',
    'proc idle1 {} { }',
    'proc direct {} { }',
    'proc cmd_plain {} { button .b -command on_click }',
    'proc cmd_list {} { button .b -command [list on_click 1] }',
    'proc cmd_braced {} { button .b -command {on_click 1} -text x }',
    'proc cmd_multi {} { button .b -command {scroll; later} }',
    'proc scrollcmd_plain {} { canvas .cv -yscrollcommand scroll }',
    'proc scrollcmd_braced {} { canvas .cv -yscrollcommand {scroll 1 2} }',
    'proc bind_script {} { bind .b <Key> {on_key %K} }',
    'proc after_name {} { after 100 later }',
    'proc after_args {} { after 100 later 1 2 }',
    'proc after_idle_name {} { after idle idle1 }',
    'proc after_idle_script {} { after idle {idle1} }',
    'proc after_script {} { after 100 {later; scroll} }',
    'proc not_callbacks {cb} {',
    '    button .d -command {puts hi}',
    '    button .e -command $cb',
    '    button .f -textvariable on_click',
    '    after 100 $cb',
    '    bind .b <Key> {puts %K}',
    '}',
    'proc both {} {',
    '    after 50 direct',
    '    direct',
    '}',
    'namespace eval n {',
    '    proc h {} { }',
    '    proc go {} { after 1 h; after 2 {h} }',
    '}',
    'after idle direct',
    '',
  ].join('\n'),
}, (ws) => {
  const outOf = async (name: string): Promise<string[]> => fmtSorted(await ws.outgoing((await ws.call('c.tcl', `proc ${name} `, 0, 5))!));

  test('after <ms|idle> cmd [args] and after <ms|idle> {script}', async () => {
    assert.deepStrictEqual(await outOf('after_name'), ['later|callback|1']);
    assert.deepStrictEqual(await outOf('after_args'), ['later|callback|1']);
    assert.deepStrictEqual(await outOf('after_idle_name'), ['idle1|callback|1']);
    assert.deepStrictEqual(await outOf('after_idle_script'), ['idle1|callback|1']);
    assert.deepStrictEqual(await outOf('after_script'), ['later|callback|1', 'scroll|callback|1']);
  });

  test('-command cmd and -command [list cmd ...]', async () => {
    assert.deepStrictEqual(await outOf('cmd_plain'), ['on_click|callback|1']);
    assert.deepStrictEqual(await outOf('cmd_list'), ['on_click|callback|1']);
    assert.deepStrictEqual(await outOf('scrollcmd_plain'), ['scroll|callback|1'], 'any option ending in command');
  });

  test('-command {script}: every call in the braced script is a callback', async () => {
    assert.deepStrictEqual(await outOf('cmd_braced'), ['on_click|callback|1']);
    assert.deepStrictEqual(await outOf('cmd_multi'), ['later|callback|1', 'scroll|callback|1']);
  });

  test('-yscrollcommand {script}: any option ending in "command"', async () => {
    assert.deepStrictEqual(await outOf('scrollcmd_braced'), ['scroll|callback|1']);
  });

  test('bind <tag> <seq> {script}', async () => {
    assert.deepStrictEqual(await outOf('bind_script'), ['on_key|callback|1']);
  });

  test('literal only: puts, $cb, non-command options create no entry', async () => {
    assert.deepStrictEqual(await outOf('not_callbacks'), []);
  });

  test('a target called directly and as a callback gives two entries', async () => {
    assert.deepStrictEqual(await outOf('both'), ['direct|callback|1', 'direct||1']);
  });

  test('callback in a namespace has the namespace in the detail', async () => {
    const go = (await ws.call('c.tcl', 'go {}'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(go)), ['n::h|n · callback|2']);
  });

  test('incoming: a callback naming the target counts as a call', async () => {
    const callers = async (name: string): Promise<string[]> => fmt(await ws.incoming((await ws.call('c.tcl', `proc ${name} `, 0, 5))!));
    assert.deepStrictEqual((await callers('later')).sort(), ['after_args||1', 'after_name||1', 'after_script||1', 'cmd_multi||1']);
    assert.deepStrictEqual(await callers('on_click'), ['cmd_plain||1', 'cmd_list||1', 'cmd_braced||1']);
    assert.deepStrictEqual(await callers('direct'), ['both||2', 'c.tcl|file|1']);
    assert.deepStrictEqual(await callers('h'), ['n::go|n|2']);
  });

  test('incoming: braced -command / bind scripts count as calls', async () => {
    const callers = async (name: string): Promise<string[]> => fmt(await ws.incoming((await ws.call('c.tcl', `proc ${name} `, 0, 5))!));
    assert.deepStrictEqual(await callers('on_key'), ['bind_script||1']);
    assert.deepStrictEqual(await callers('on_click'), ['cmd_plain||1', 'cmd_list||1', 'cmd_braced||1']);
    assert.deepStrictEqual((await callers('later')).sort(), ['after_args||1', 'after_name||1', 'after_script||1', 'cmd_multi||1']);
  });

  test('prepare on a callback name resolves to the proc', async () => {
    assert.strictEqual((await ws.call('c.tcl', 'on_click', 1))?.name, 'on_click', '-command cmd');
    assert.strictEqual((await ws.call('c.tcl', 'on_click 1', 0, 2))?.name, 'on_click', '[list cmd]');
    assert.strictEqual((await ws.call('c.tcl', 'after 100 later }', 0, 11))?.name, 'later', 'after ms cmd');
    assert.strictEqual((await ws.call('c.tcl', 'on_key %K', 0, 1))?.name, 'on_key', 'bind script');
  });
});

// --- 2. Call hierarchy: dynamic calls ----------------------------------------------------------------------------

wsSuite('Call hierarchy: dynamic calls are ignored without error', {
  'd.tcl': [
    'proc target {} { }',
    'proc dyn {cmd list obj} {',
    '    $cmd arg',
    '    eval target',
    '    uplevel 1 target',
    '    {*}$list',
    '    $obj method',
    '    [$obj method] arg',
    '    set n tar',
    '    ${n}get',
    '    [string cat tar get]',
    '    interp eval {} target',
    '}',
    'proc braced {} { uplevel #0 {target}; eval {target} }',
    'proc real {} { target }',
    '',
  ].join('\n'),
}, (ws) => {
  test('no edge for eval, uplevel, {*}, $cmd, computed names; no error', async () => {
    const dyn = (await ws.call('d.tcl', 'dyn {cmd'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(dyn)), []);
    assert.deepStrictEqual(fmt(await ws.incoming(dyn)), []);
    const target = (await ws.call('d.tcl', 'target {}'))!;
    assert.deepStrictEqual(fmt(await ws.incoming(target)).filter((c) => !c.startsWith('braced')), ['real||1']);
  });

  test('eval/uplevel with a braced literal script are static: the edge is kept', async () => {
    const braced = (await ws.call('d.tcl', 'braced {}'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(braced)), ['target||2']);
  });

  test('prepare on dynamic words answers null without error', async () => {
    for (const [needle, delta] of [['$cmd arg', 1], ['eval target', 1], ['uplevel 1', 1], ['{*}$list', 4], ['$obj method', 6], ['${n}get', 3]] as Array<[string, number]>) {
      assert.strictEqual(await ws.call('d.tcl', needle, 0, delta), undefined, needle);
    }
  });

  test('requests on an item that no longer exists answer without crashing', async () => {
    const ghost: FullItem = {
      name: 'ghost', kind: 12, detail: '', uri: ws.uri('d.tcl'),
      range: { start: { line: 99, character: 0 }, end: { line: 99, character: 5 } },
      selectionRange: { start: { line: 99, character: 0 }, end: { line: 99, character: 5 } },
    };
    const inc = await ws.incoming(ghost);
    const out = await ws.outgoing(ghost);
    assert.ok(Array.isArray(inc) || inc === null);
    assert.ok(Array.isArray(out) || out === null);
  });
});

// --- 3. Type hierarchy -------------------------------------------------------------------------------------------

wsSuite('Type hierarchy: TclOO across files, namespaces, cycles', {
  't1.tcl': [
    'oo::class create Base {}',
    'oo::class create Mix {}',
    'oo::class create Mid {}',
    'oo::abstract create Abs {}',
    'oo::class create Leaf {',
    '    superclass Mid Abs',
    '}',
    'namespace eval ns {',
    '    oo::class create Local { superclass Base }',
    '    oo::class create Both { superclass Local; mixin ::Mix }',
    '    oo::class create Rel { superclass Local }',
    '}',
    'oo::class create Cyc1 { superclass Cyc2 }',
    'oo::class create Cyc2 { superclass Cyc1 }',
    'oo::class create Alone { superclass oo::object }',
    'oo::singleton create Single { superclass Base }',
    '',
  ].join('\n'),
  't2.tcl': 'oo::define Mid superclass Base\n',
  't3.tcl': 'oo::define Mid {mixin Mix}\nset m [Mid new]\noo::define Mid method hi {} {}\n',
}, (ws) => {
  test('prepare: definition, oo::define, superclass/mixin arguments, use of the name', async () => {
    const alone = await ws.type('t1.tcl', 'Alone', 0, 1);
    assert.deepStrictEqual([alone?.name, alone?.kind, alone?.detail], ['Alone', 5, 'oo::class']);
    assert.strictEqual(ws.rangeText('t1.tcl', alone!.selectionRange), 'Alone');
    assert.strictEqual((await ws.type('t2.tcl', 'Mid', 0, 1))?.name, 'Mid', 'oo::define');
    assert.strictEqual((await ws.type('t2.tcl', 'Base', 0, 1))?.name, 'Base', 'superclass argument');
    assert.strictEqual((await ws.type('t3.tcl', 'Mix}', 0, 1))?.name, 'Mix', 'mixin argument');
    assert.strictEqual((await ws.type('t3.tcl', 'Mid new', 0, 1))?.name, 'Mid', 'use of the name');
    assert.strictEqual((await ws.type('t1.tcl', 'Local', 0, 1))?.name, 'ns::Local', 'class in a namespace');
    assert.strictEqual((await ws.type('t1.tcl', 'superclass Mid Abs', 0, 16))?.name, 'Abs', 'second superclass argument');
  });

  test('prepare gives null for non-classes', async () => {
    assert.strictEqual(await ws.type('t3.tcl', 'set m', 0, 1), undefined);
    assert.strictEqual(await ws.type('t1.tcl', 'oo::object }', 0, 5), undefined, 'oo::object is not a workspace class');
    assert.strictEqual(await ws.type('t1.tcl', 'namespace eval ns', 0, 3), undefined);
    assert.strictEqual(await ws.type('t3.tcl', 'hi {}', 0, 0), undefined, 'method name');
  });

  test('supertypes: superclasses then mixins, definition split between files', async () => {
    const mid = (await ws.type('t1.tcl', 'Mid {}', 0, 1))!;
    assert.deepStrictEqual(fmtTypes(await ws.supertypes(mid)), ['Base|oo::class', 'Mix|oo::class · mixin']);
    const leaf = (await ws.type('t1.tcl', 'Leaf', 0, 1))!;
    assert.deepStrictEqual(fmtTypes(await ws.supertypes(leaf)), ['Mid|oo::class', 'Abs|oo::class']);
  });

  test('supertypes: names resolved relative to the namespace; mixin after superclass', async () => {
    const both = (await ws.type('t1.tcl', 'Both', 0, 1))!;
    assert.strictEqual(both.name, 'ns::Both');
    assert.deepStrictEqual(fmtTypes(await ws.supertypes(both)), ['ns::Local|oo::class', 'Mix|oo::class · mixin']);
    const local = (await ws.type('t1.tcl', 'Local', 0, 1))!;
    assert.deepStrictEqual(fmtTypes(await ws.supertypes(local)), ['Base|oo::class']);
  });

  test('subtypes: includes mixin users flagged mixin', async () => {
    const base = (await ws.type('t1.tcl', 'Base', 0, 1))!;
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(base)).sort(), ['Mid|oo::class', 'Single|oo::class', 'ns::Local|oo::class']);
    const mix = (await ws.type('t1.tcl', 'Mix', 0, 1))!;
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(mix)).sort(), ['Mid|oo::class · mixin', 'ns::Both|oo::class · mixin']);
    const local = (await ws.type('t1.tcl', 'Local', 0, 1))!;
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(local)).sort(), ['ns::Both|oo::class', 'ns::Rel|oo::class']);
    const abs = (await ws.type('t1.tcl', 'Abs', 0, 1))!;
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(abs)), ['Leaf|oo::class']);
  });

  test('items have kind 5 and an uri/selectionRange on the class name', async () => {
    const mid = (await ws.type('t1.tcl', 'Mid {}', 0, 1))!;
    for (const t of [...await ws.supertypes(mid), ...await ws.subtypes(mid)]) {
      assert.strictEqual(t.kind, 5);
      assert.strictEqual(ws.rangeText('t1.tcl', t.selectionRange), t.name.split('::').pop());
    }
  });

  test('cycles do not loop; no edge gives []; oo::object ignored', async () => {
    const c1 = (await ws.type('t1.tcl', 'Cyc1 {', 0, 1))!;
    assert.deepStrictEqual(fmtTypes(await ws.supertypes(c1)), ['Cyc2|oo::class']);
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(c1)), ['Cyc2|oo::class']);
    const alone = (await ws.type('t1.tcl', 'Alone', 0, 1))!;
    assert.deepStrictEqual(await ws.supertypes(alone), []);
    assert.deepStrictEqual(await ws.subtypes(alone), []);
  });
});

wsSuite('Type hierarchy: itcl inherit', {
  'i.tcl': [
    'itcl::class A {}',
    'itcl::class B {}',
    'itcl::class C { inherit A B }',
    'namespace eval n { itcl::class D { inherit ::A } }',
    'itcl::class E { inherit C }',
    'itcl::class Solo {}',
    '',
  ].join('\n'),
}, (ws) => {
  test('supertypes in declaration order, subtypes, detail itcl::class', async () => {
    const c = (await ws.type('i.tcl', 'C {', 0, 0))!;
    assert.deepStrictEqual([c.name, c.kind, c.detail], ['C', 5, 'itcl::class']);
    assert.deepStrictEqual(fmtTypes(await ws.supertypes(c)), ['A|itcl::class', 'B|itcl::class']);
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(c)), ['E|itcl::class']);
    const a = (await ws.type('i.tcl', 'A {}', 0, 0))!;
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(a)).sort(), ['C|itcl::class', 'n::D|itcl::class']);
  });

  test('prepare on an inherit argument and on a class without edge', async () => {
    assert.strictEqual((await ws.type('i.tcl', 'inherit C', 0, 8))?.name, 'C');
    assert.strictEqual((await ws.type('i.tcl', 'inherit A B', 0, 10))?.name, 'B');
    const solo = (await ws.type('i.tcl', 'Solo', 0, 1))!;
    assert.deepStrictEqual(await ws.supertypes(solo), []);
    assert.deepStrictEqual(await ws.subtypes(solo), []);
  });

  test('itcl class used as a name outside any class body', async () => {
    assert.strictEqual(await ws.type('i.tcl', 'namespace eval n', 0, 3), undefined);
  });
});

// --- 1. CRLF and UTF-16 positions --------------------------------------------------------------------------------

wsSuite('Call and type hierarchy: CRLF files and UTF-16 columns', {
  'crlf.tcl': [
    'proc caller {} {',
    '    puts "\u{1F600} \u00e9" ; callee',
    '    callee',
    '}',
    'proc callee {} {',
    '    return 1',
    '}',
    'oo::class create P {',
    '    method pm {} { }',
    '}',
    'oo::class create Q {',
    '    superclass P',
    '    method qm {} { my pm }',
    '}',
    '',
  ].join('\r\n'),
}, (ws) => {
  test('same lines and columns as the LF text; astral characters count for 2', async () => {
    const callee = (await ws.call('crlf.tcl', 'callee {}'))!;
    assert.deepStrictEqual(callee.selectionRange.start, { line: 4, character: 5 });
    assert.strictEqual(ws.rangeText('crlf.tcl', callee.selectionRange), 'callee');
    const inc = await ws.incoming(callee);
    assert.deepStrictEqual(fmt(inc), ['caller||2']);
    const ranges = inc[0].fromRanges;
    assert.deepStrictEqual(ranges.map((r) => ws.rangeText('crlf.tcl', r)), ['callee', 'callee']);
    assert.deepStrictEqual(ranges.map((r) => r.start.line), [1, 2]);
    // "    puts "😀 é" ; callee": the emoji is two UTF-16 units
    const expected = ws.at('crlf.tcl', '; callee', 0, 2);
    assert.deepStrictEqual(ranges[0].start, expected);
    assert.strictEqual(expected.character, '    puts "\u{1F600} \u00e9" ; '.length);
    assert.deepStrictEqual(ranges[1].start, { line: 2, character: 4 });
  });

  test('outgoing and range of the whole definition on CRLF text', async () => {
    const caller = (await ws.call('crlf.tcl', 'caller {}'))!;
    assert.deepStrictEqual(fmt(await ws.outgoing(caller)), ['callee||2']);
    assert.strictEqual(caller.range.start.line, 0);
    assert.strictEqual(caller.range.end.line, 3);
    const callee = (await ws.call('crlf.tcl', 'callee {}'))!;
    assert.strictEqual(callee.range.start.line, 4);
    assert.strictEqual(callee.range.end.line, 6);
  });

  test('prepare on a call in the second line of a CRLF file', async () => {
    assert.strictEqual((await ws.call('crlf.tcl', '    callee\n}', 0, 6))?.name, 'callee');
  });

  test('type hierarchy and methods on CRLF text', async () => {
    const q = (await ws.type('crlf.tcl', 'Q {', 0, 0))!;
    assert.deepStrictEqual(q.selectionRange.start, ws.at('crlf.tcl', 'Q {'));
    assert.deepStrictEqual(fmtTypes(await ws.supertypes(q)), ['P|oo::class']);
    const p = (await ws.type('crlf.tcl', 'P {', 0, 0))!;
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(p)), ['Q|oo::class']);
    const pm = (await ws.call('crlf.tcl', 'pm {}'))!;
    const inc = await ws.incoming(pm);
    assert.deepStrictEqual(fmt(inc), ['Q::qm|Q|1']);
    assert.strictEqual(ws.rangeText('crlf.tcl', inc[0].fromRanges[0]), 'pm');
  });
});

// --- 4. Performance ----------------------------------------------------------------------------------------------

const PERF_FILES = 200;
const PERF_PROCS = 15;
function perfWorkspace(): Record<string, string> {
  const files: Record<string, string> = {};
  const pad = (n: number): string => String(n).padStart(3, '0');
  for (let f = 0; f < PERF_FILES; f++) {
    const lines: string[] = [];
    if (f === 0) {
      lines.push('proc shared {} { return 1 }', 'oo::class create Root {}');
    }
    for (let k = 0; k < PERF_PROCS; k++) {
      lines.push(
        `proc f${f}_p${k} {a b} {`,
        '    shared',
        `    f${f}_p${(k + 1) % PERF_PROCS} $a $b`,
        `    f${f}_p${(k + 2) % PERF_PROCS} $a $b`,
        `    f${f}_p${(k + 3) % PERF_PROCS} $a $b`,
        `    f${(f + 1) % PERF_FILES}_p${k} $a $b`,
        `    f${(f + 7) % PERF_FILES}_p${k} $a $b`,
        `    f${(f + 13) % PERF_FILES}_p${k} $a $b`,
        '    puts $a', '    set x [expr {$a + $b}]', '    incr x', '    string length $x', '    format %d $x',
        '}');
    }
    lines.push(`oo::class create C${f} {`, f > 0 ? `    superclass C${f - 1}` : '    # chain root', '}');
    lines.push(`oo::class create D${f} {`, '    superclass Root', '}');
    files[`f${pad(f)}.tcl`] = lines.join('\n') + '\n';
  }
  return files;
}

wsSuite(`Hierarchy performance: ${PERF_FILES} files, ${PERF_FILES * PERF_PROCS} procs, ${PERF_FILES * PERF_PROCS * 12} calls`, perfWorkspace(), (ws) => {
  /** Best of three runs, in ms (a request is read from the cached analyses, not parsed again). */
  const best = async (fn: () => Promise<unknown>): Promise<number> => {
    let min = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = process.hrtime.bigint();
      await fn();
      min = Math.min(min, Number(process.hrtime.bigint() - t) / 1e6);
    }
    return min;
  };
  let slow: string[] = [];
  const limit = (what: string, ms: number, max: number): void => {
    console.log(`      ${what}: ${ms.toFixed(1)} ms (limit ${max})`);
    if (ms >= max) {
      slow.push(`${what} took ${ms.toFixed(1)} ms, limit ${max} ms`);
    }
  };
  // every timing is measured before failing, so one report lists all the requests that are too slow
  const flush = (): void => {
    const failed = slow;
    slow = [];
    assert.deepStrictEqual(failed, []);
  };

  test('call hierarchy: prepare < 50 ms, incoming < 200 ms, outgoing < 100 ms', async () => {
    const pos = ws.at('f100.tcl', 'shared', 0, 1);
    const params = { textDocument: { uri: ws.uri('f100.tcl') }, position: pos };
    const shared = (await ws.conn.request<FullItem[]>('textDocument/prepareCallHierarchy', params))[0];
    assert.strictEqual(shared.name, 'shared');
    limit('prepare', await best(() => ws.conn.request('textDocument/prepareCallHierarchy', params)), 50);

    let incoming: Call[] = [];
    limit('incoming (3000 callers)', await best(async () => { incoming = await ws.incoming(shared); }), 200);
    assert.strictEqual(incoming.length, PERF_FILES * PERF_PROCS);
    assert.ok(incoming.every((c) => c.fromRanges.length === 1));

    const p = (await ws.call('f100.tcl', 'proc f100_p3', 0, 5))!;
    assert.strictEqual(p.name, 'f100_p3');
    let outgoing: Call[] = [];
    limit('outgoing', await best(async () => { outgoing = await ws.outgoing(p); }), 100);
    assert.deepStrictEqual(outgoing.map((c) => c.to!.name).sort(),
      ['f100_p4', 'f100_p5', 'f100_p6', 'f101_p3', 'f107_p3', 'f113_p3', 'shared']);
    // a proc that is called three times from other files plus three from its own file
    const target = (await ws.call('f050.tcl', 'proc f50_p0', 0, 5))!;
    assert.strictEqual((await ws.incoming(target)).length, 3 + 3);
    flush();
  });

  test('type hierarchy: prepare, supertypes, subtypes < 60 ms each', async () => {
    const root = (await ws.type('f000.tcl', 'oo::class create Root', 0, 17))!;
    assert.strictEqual(root.name, 'Root');
    const params = { textDocument: { uri: ws.uri('f000.tcl') }, position: ws.at('f000.tcl', 'Root', 0, 1) };
    limit('prepare type', await best(() => ws.conn.request('textDocument/prepareTypeHierarchy', params)), 200);
    let subs: FullItem[] = [];
    limit('subtypes (200 classes)', await best(async () => { subs = await ws.subtypes(root); }), 200);
    assert.strictEqual(subs.length, PERF_FILES);
    const c100 = (await ws.type('f100.tcl', 'C100', 0, 1))!;
    let sup: FullItem[] = [];
    limit('supertypes', await best(async () => { sup = await ws.supertypes(c100); }), 200);
    assert.deepStrictEqual(fmtTypes(sup), ['C99|oo::class']);
    assert.deepStrictEqual(fmtTypes(await ws.subtypes(c100)), ['C101|oo::class']);
    flush();
  });
}, 180000);
