import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { LspConnection } from '../../lsp/connection';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });

// Smoke test of docs/specs/hover-docs.md.
suite('Tcl hover documentation', function () {
  this.timeout(60000);
  let conn: LspConnection;
  let ws: string;
  let indexed: Promise<void>;
  let uri: string;
  const src = [
    'package require hovpkg',
    'set n [string map {a b} $x]',
    'dict get $d key',
    'button .b -text Hi -command run',
    '.b configure -state disabled',
    'hovpkg::greet who',
    '# Adds two numbers.',
    'proc add {a b} {expr {$a + $b}}',
    'add 1 2',
  ];

  async function hover(line: number, character: number): Promise<string> {
    const r = await conn.request<{ contents: { value: string } } | null>('textDocument/hover',
      { textDocument: { uri }, position: { line, character } });
    return r ? r.contents.value : '';
  }

  suiteSetup(async function () {
    if (!tclsh) {
      this.skip();
    }
    ws = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hover-'));
    // The package lives outside the workspace, so that its procs are not workspace procs.
    const libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hover-lib-'));
    fs.mkdirSync(path.join(libDir, 'hovpkg'));
    fs.writeFileSync(path.join(libDir, 'hovpkg', 'pkgIndex.tcl'), 'package ifneeded hovpkg 1.2 [list source [file join $dir hovpkg.tcl]]\n');
    fs.writeFileSync(path.join(libDir, 'hovpkg', 'hovpkg.tcl'),
      'package provide hovpkg 1.2\nnamespace eval hovpkg {\n    # Greets someone politely.\n    proc greet {name {how hello}} {}\n}\n');
    fs.writeFileSync(path.join(ws, 'main.tcl'), src.join('\r\n') + '\r\n');
    uri = pathToFileURL(path.join(ws, 'main.tcl')).toString();
    conn = new LspConnection();
    indexed = new Promise((resolve) => conn.on('notification', (m: string) => { if (m === 'tcl/packagesIndexed') { resolve(); } }));
    conn.start({ interpreter: tclsh!, serverPath: path.join(root, 'lsp', 'server.tcl') });
    const u = pathToFileURL(ws).toString();
    await conn.request('initialize', { processId: process.pid, rootUri: u, workspaceFolders: [{ uri: u, name: 'ws' }], capabilities: {},
      initializationOptions: { tclshPath: tclsh, packagesAutoPath: [libDir], packagesCacheDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-hover-cache-')) } });
    conn.notify('initialized', {});
    conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'tcl', version: 1, text: src.join('\r\n') + '\r\n' } });
    await indexed;
  });

  suiteTeardown(async () => { await conn?.stop(); });

  test('built-in command, sub-command and manual link (CRLF text)', async () => {
    const cmd = await hover(1, 11);
    assert.match(cmd, /string option arg \?arg \.\.\.\?/);
    assert.match(cmd, /https:\/\/www\.tcl-lang\.org\/man\/tcl8\.6\/TclCmd\/string\.htm/);
    const sub = await hover(1, 15);
    assert.match(sub, /string map \?-nocase\? mapping string/);
    assert.match(await hover(2, 7), /dict get dictionaryValue/);
  });

  test('Tk options and widget methods', async () => {
    assert.match(await hover(3, 13), /Specifies a string to be displayed/);
    assert.match(await hover(3, 22), /Specifies a Tcl command to associate with the button/);
    assert.match(await hover(4, 4), /pathName configure/);
    assert.match(await hover(4, 15), /Specifies one of three states for the button/);
  });

  test('package command: signature, version, doc comment', async () => {
    const h = await hover(5, 10);
    assert.match(h, /proc hovpkg::greet \{name \{how hello\}\}/);
    assert.match(h, /Package `hovpkg` 1\.2/);
    assert.match(h, /Greets someone politely\./);
  });

  test('workspace proc keeps its comment; manualVersion 9.0 changes the links', async () => {
    const p = await hover(8, 1);
    assert.match(p, /proc add \{a b\}/);
    assert.match(p, /Adds two numbers\./);
    conn.notify('workspace/didChangeConfiguration', { settings: { hoverManualVersion: '9.0' } });
    assert.match(await hover(1, 11), /tcl9\.0\/TclCmd\/string\.html/);
  });

  test('a hover answers in less than 20 ms', async () => {
    await hover(1, 11);
    const t = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) {
      await hover(1, 15);
    }
    const ms = Number(process.hrtime.bigint() - t) / 1e6 / 20;
    assert.ok(ms < 20, `${ms} ms per hover`);
  });
});
