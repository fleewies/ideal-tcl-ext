// Language server protocol coverage: the JSON-RPC connection, the
// workspace scan (skipped folders, maxFiles), file watching, settings,
// closing documents, unknown methods and the shutdown handshake.
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LspConnection, ResponseError } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const serverPath = path.join(root, 'lsp', 'server.tcl');

interface Diagnostic { message: string }

class Server {
  readonly conn = new LspConnection();
  readonly notes: Array<{ method: string; params: { uri?: string; diagnostics?: Diagnostic[]; files?: number } }> = [];
  stderr = '';
  exitCode?: number;
  private waiters: Array<() => boolean> = [];

  constructor(tclsh: string) {
    this.conn.on('notification', (method: string, params: Server['notes'][number]['params']) => {
      this.notes.push({ method, params });
      this.check();
    });
    this.conn.on('stderr', (t: string) => (this.stderr += t));
    this.conn.on('exit', (code: number) => {
      this.exitCode = code;
      this.check();
    });
    this.conn.start({ interpreter: tclsh, serverPath });
  }

  private check(): void {
    this.waiters = this.waiters.filter((w) => !w());
  }

  waitFor(cond: () => boolean, what: string, timeoutMs = 20000): Promise<void> {
    if (cond()) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}; server stderr:\n${this.stderr}`)), timeoutMs);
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

  /** Latest diagnostics published for `uri` after notification number `since`. */
  diagnostics(uri: string, since = 0): Diagnostic[] | undefined {
    const key = decodeURIComponent(uri).toLowerCase();
    const found = this.notes.slice(since).filter((n) => n.method === 'textDocument/publishDiagnostics'
      && decodeURIComponent(n.params.uri ?? '').toLowerCase() === key);
    return found.length ? found[found.length - 1].params.diagnostics : undefined;
  }

  async init(folder: string, options: Record<string, unknown> = {}): Promise<number> {
    const uri = pathToFileURL(folder).toString();
    await this.conn.request('initialize', {
      processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: 'ws' }], capabilities: {}, initializationOptions: options,
    });
    this.conn.notify('initialized', {});
    await this.waitFor(() => this.notes.some((n) => n.method === 'tcl/indexed'), 'tcl/indexed');
    return this.notes.find((n) => n.method === 'tcl/indexed')!.params.files!;
  }

  async symbols(query: string): Promise<string[]> {
    const r = await this.conn.request<Array<{ name: string }>>('workspace/symbol', { query });
    return r.map((s) => s.name).sort();
  }

  /**
   * The procs of the index once it holds `expected`: the server analyses
   * changed documents in a flush 250 ms after the last change.
   */
  async procsBecome(expected: string[], timeoutMs = 5000): Promise<void> {
    const end = Date.now() + timeoutMs;
    let got: string[] = [];
    while (Date.now() < end) {
      got = await this.symbols('Proc');
      if (JSON.stringify(got) === JSON.stringify(expected)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepStrictEqual(got, expected);
  }
}

suite('Tcl language server: protocol, workspace and settings', function () {
  this.timeout(60000);
  const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
  let dir: string;
  const servers: Server[] = [];
  const start = (): Server => {
    const s = new Server(tclsh!);
    servers.push(s);
    return s;
  };
  const uriOf = (...parts: string[]): string => pathToFileURL(path.join(dir, ...parts)).toString();

  suiteSetup(function () {
    if (!tclsh) {
      this.skip();
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-lsp-'));
    const write = (rel: string, text: string): void => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    };
    write('a.tcl', 'proc alphaProc {} {}\n');
    write('b.tk', 'proc betaProc {} {}\n');
    write(path.join('sub', 'c.tm'), 'proc gammaProc {} {}\n');
    write(path.join('node_modules', 'x.tcl'), 'proc hiddenProc {} {}\n');
    write(path.join('.git', 'y.tcl'), 'proc gitProc {} {}\n');
    write('notes.txt', 'proc textProc {} {}\n');
  });

  teardown(async () => {
    for (const s of servers.splice(0)) {
      await s.conn.stop();
    }
  });

  suiteTeardown(() => {
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a request before the server starts is refused', async () => {
    const conn = new LspConnection();
    assert.strictEqual(conn.running, false);
    await assert.rejects(conn.request('initialize', {}), /not running/);
    await conn.stop();
  });

  test('the scan indexes Tcl files of every folder level, not node_modules, .git or other extensions', async () => {
    const s = start();
    assert.strictEqual(await s.init(dir), 3);
    assert.deepStrictEqual(await s.symbols('Proc'), ['alphaProc', 'betaProc', 'gammaProc']);
  });

  test('maxFiles limits the scan', async () => {
    const s = start();
    assert.strictEqual(await s.init(dir, { maxFiles: 1 }), 1);
    assert.deepStrictEqual(await s.symbols('Proc'), ['alphaProc']);
  });

  test('watched files: a created file is indexed, a deleted one is removed', async () => {
    const s = start();
    await s.init(dir);
    const file = path.join(dir, 'new.tcl');
    fs.writeFileSync(file, 'proc deltaProc {} {}\n');
    try {
      s.conn.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uriOf('new.tcl'), type: 1 }] });
      await s.procsBecome(['alphaProc', 'betaProc', 'deltaProc', 'gammaProc']);
      fs.writeFileSync(file, 'proc epsilonProc {} {}\n');
      s.conn.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uriOf('new.tcl'), type: 2 }] });
      await s.procsBecome(['alphaProc', 'betaProc', 'epsilonProc', 'gammaProc']);
    } finally {
      fs.rmSync(file, { force: true });
    }
    s.conn.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uriOf('new.tcl'), type: 3 }] });
    await s.procsBecome(['alphaProc', 'betaProc', 'gammaProc']);
  });

  test('an open document wins over the file on disk; closing it goes back to the disk version', async () => {
    const s = start();
    await s.init(dir);
    s.conn.notify('textDocument/didOpen', { textDocument: { uri: uriOf('a.tcl'), languageId: 'tcl', version: 1, text: 'proc zetaProc {} {}\n' } });
    s.conn.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uriOf('a.tcl'), type: 2 }] });
    await s.procsBecome(['betaProc', 'gammaProc', 'zetaProc']);
    const mark = s.notes.length;
    s.conn.notify('textDocument/didClose', { textDocument: { uri: uriOf('a.tcl') } });
    await s.waitFor(() => !!s.diagnostics(uriOf('a.tcl'), mark), 'diagnostics cleared on close');
    assert.deepStrictEqual(s.diagnostics(uriOf('a.tcl'), mark), []);
    await s.procsBecome(['alphaProc', 'betaProc', 'gammaProc']);
  });

  test('closing a document that is not on disk drops it from the index', async () => {
    const s = start();
    await s.init(dir);
    const uri = uriOf('unsaved.tcl');
    s.conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text: 'proc etaProc {} {}\n' } });
    await s.procsBecome(['alphaProc', 'betaProc', 'etaProc', 'gammaProc']);
    s.conn.notify('textDocument/didClose', { textDocument: { uri } });
    await s.procsBecome(['alphaProc', 'betaProc', 'gammaProc']);
  });

  test('settings: unknown command and argument count checks can be turned off, ignoredCommands takes patterns', async () => {
    const s = start();
    await s.init(dir);
    const uri = uriOf('check.tcl');
    let mark = s.notes.length;
    s.conn.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'tcl', version: 1, text: 'proc two {a b} {}\ntwo 1\nmissingCmd\nmyLibCall\n' },
    });
    await s.waitFor(() => !!s.diagnostics(uri, mark), 'first diagnostics');
    assert.deepStrictEqual(s.diagnostics(uri, mark)!.map((d) => d.message), [
      'wrong # args: should be "two a b"', 'unknown command "missingCmd"', 'unknown command "myLibCall"',
    ]);
    const apply = async (settings: Record<string, unknown>): Promise<string[]> => {
      mark = s.notes.length;
      s.conn.notify('workspace/didChangeConfiguration', { settings });
      await s.waitFor(() => !!s.diagnostics(uri, mark), 'diagnostics after settings');
      return s.diagnostics(uri, mark)!.map((d) => d.message);
    };
    assert.deepStrictEqual(await apply({ ignoredCommands: ['myLib*'] }), ['wrong # args: should be "two a b"', 'unknown command "missingCmd"']);
    assert.deepStrictEqual(await apply({ unknownCommands: false }), ['wrong # args: should be "two a b"']);
    assert.deepStrictEqual(await apply({ unknownCommands: true, ignoredCommands: [], argumentCount: false }),
      ['unknown command "missingCmd"', 'unknown command "myLibCall"']);
    s.conn.notify('textDocument/didClose', { textDocument: { uri } });
  });

  // Only the last message of its server: after an unknown method the server
  // stops reading its input (see the PR notes), so nothing is sent after it.
  test('an unknown request gets error -32601', async () => {
    const s = start();
    await s.init(dir);
    await assert.rejects(s.conn.request('textDocument/formatting', {}), (e: unknown) => {
      assert.ok(e instanceof ResponseError, String(e));
      assert.strictEqual(e.code, -32601);
      assert.match(e.message, /method not found: textDocument\/formatting/);
      return true;
    });
  });

  test('a request that fails inside the server gets error -32603', async () => {
    const s = start();
    await s.init(dir);
    await assert.rejects(s.conn.request('textDocument/hover', {}), (e: unknown) => e instanceof ResponseError && e.code === -32603);
    // The server keeps answering after an internal error
    assert.deepStrictEqual(await s.symbols('alpha'), ['alphaProc']);
  });

  test('shutdown then exit ends with code 0; the connection refuses requests afterwards', async () => {
    const s = start();
    await s.init(dir);
    await s.conn.stop();
    assert.strictEqual(s.exitCode, 0);
    assert.strictEqual(s.conn.running, false);
    await assert.rejects(s.conn.request('workspace/symbol', { query: '' }), /not running/);
  });

  test('exit without shutdown ends with code 1', async () => {
    const s = start();
    await s.init(dir);
    s.conn.notify('exit', null);
    await s.waitFor(() => s.exitCode !== undefined, 'exit');
    assert.strictEqual(s.exitCode, 1);
  });

});
