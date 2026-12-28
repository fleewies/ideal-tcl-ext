import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveInterpreter } from '../../interpreter';

const fixtures = path.resolve(__dirname, '..', '..', '..', 'test', 'fixtures');
const EXT_ID = 'fleewies.vscode-tcl-tk';

suite('Tcl/Tk extension', () => {
  suiteSetup(async () => {
    if (process.env.TCLSH) {
      await vscode.workspace.getConfiguration('tcl').update('tclshPath', process.env.TCLSH, vscode.ConfigurationTarget.Global);
    }
    if (process.env.WISH) {
      await vscode.workspace.getConfiguration('tcl').update('wishPath', process.env.WISH, vscode.ConfigurationTarget.Global);
    }
  });

  test('is installed', () => {
    assert.ok(vscode.extensions.getExtension(EXT_ID));
  });

  for (const ext of ['tcl', 'tk', 'tm', 'itcl']) {
    test(`.${ext} files open as Tcl`, async () => {
      const file = path.join(os.tmpdir(), `vscode-tcl-test.${ext}`);
      fs.writeFileSync(file, 'puts hello\n');
      const doc = await vscode.workspace.openTextDocument(file);
      assert.strictEqual(doc.languageId, 'tcl');
    });
  }

  test('activates on a Tcl document and registers commands', async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(fixtures, 'hello.tcl'));
    await vscode.window.showTextDocument(doc);
    const ext = vscode.extensions.getExtension(EXT_ID)!;
    await ext.activate();
    assert.ok(ext.isActive);
    const cmds = await vscode.commands.getCommands(true);
    for (const c of ['tcl.runFile', 'tcl.runFileWish', 'tcl.showInterpreterVersion', 'tcl.debugFile', 'tcl.debugFileWish', 'tcl.runWithCoverage', 'tcl.clearCoverage', 'tcl.tkInspector.refresh', 'tcl.tkInspector.highlight']) {
      assert.ok(cmds.includes(c), `missing command ${c}`);
    }
  });

  test('Tcl: Show Interpreter Version reports 8.6', async () => {
    const level = await vscode.commands.executeCommand<string>('tcl.showInterpreterVersion');
    assert.ok(level && level.startsWith('8.6'), `got ${level}`);
  });

  test('Tcl: Run File executes the script with tclsh', async () => {
    const out = path.join(os.tmpdir(), `vscode-tcl-run-${Date.now()}.txt`);
    await vscode.workspace.getConfiguration('tcl').update('run.args', [out], vscode.ConfigurationTarget.Global);
    try {
      const uri = vscode.Uri.file(path.join(fixtures, 'hello.tcl'));
      const code = await vscode.commands.executeCommand<number>('tcl.runFile', uri);
      assert.strictEqual(code, 0);
      assert.match(fs.readFileSync(out, 'utf8').trim(), /^8\.6\./);
    } finally {
      await vscode.workspace.getConfiguration('tcl').update('run.args', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('Tcl: Run File: the workspace folder, or the folder of the script; read as UTF-8', async () => {
    const cfg = vscode.workspace.getConfiguration('tcl');
    const out = path.join(os.tmpdir(), `vscode-tcl-cwd-${Date.now()}.txt`);
    const uri = vscode.Uri.file(path.join(fixtures, 'debug', 'run_context.tcl'));
    await cfg.update('run.args', [out], vscode.ConfigurationTarget.Global);
    try {
      assert.strictEqual(await vscode.commands.executeCommand<number>('tcl.runFile', uri), 0);
      assert.strictEqual(fs.readFileSync(out, 'utf8').trim(), 'fixtures 1');
      await cfg.update('run.inFileDir', true, vscode.ConfigurationTarget.Global);
      assert.strictEqual(await vscode.commands.executeCommand<number>('tcl.runFile', uri), 0);
      assert.strictEqual(fs.readFileSync(out, 'utf8').trim(), 'debug 1');
    } finally {
      await cfg.update('run.args', undefined, vscode.ConfigurationTarget.Global);
      await cfg.update('run.inFileDir', undefined, vscode.ConfigurationTarget.Global);
      fs.rmSync(out, { force: true });
    }
  });

  test('Tcl: Run File works with spaces in the script path and in arguments', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl run dir '));
    const script = path.join(dir, 'hello world.tcl');
    fs.copyFileSync(path.join(fixtures, 'hello.tcl'), script);
    const out = path.join(dir, 'out file.txt');
    await vscode.workspace.getConfiguration('tcl').update('run.args', [out], vscode.ConfigurationTarget.Global);
    try {
      const code = await vscode.commands.executeCommand<number>('tcl.runFile', vscode.Uri.file(script));
      assert.strictEqual(code, 0);
      assert.match(fs.readFileSync(out, 'utf8').trim(), /^8\.6\./);
    } finally {
      await vscode.workspace.getConfiguration('tcl').update('run.args', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('Tcl: Run File with wish runs a Tk script', async () => {
    const out = path.join(os.tmpdir(), `vscode-tcl-wish-${Date.now()}.txt`);
    await vscode.workspace.getConfiguration('tcl').update('run.args', [out], vscode.ConfigurationTarget.Global);
    try {
      const wish = resolveInterpreter('wish', {
        configured: vscode.workspace.getConfiguration('tcl').get<string>('wishPath', ''),
      });
      assert.ok(wish, `wish not found on PATH=${process.env.PATH ?? process.env.Path}`);
      const uri = vscode.Uri.file(path.join(fixtures, 'tk_run.tcl'));
      const run = vscode.commands.executeCommand<number>('tcl.runFileWish', uri);
      const timeout = new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 20000));
      const code = await Promise.race([run, timeout]);
      const written = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : '(no output file)';
      let diag = '';
      if (code === 'timeout') {
        const { execSync } = await import('child_process');
        const procs = process.platform === 'win32'
          ? execSync('tasklist /FI "IMAGENAME eq wish86t.exe"', { encoding: 'utf8' })
          : execSync('ps -ef | grep -i wish || true', { encoding: 'utf8' });
        diag = ` running tasks=${vscode.tasks.taskExecutions.map((t) => t.task.name).join(',')} processes=${procs}`;
      }
      assert.strictEqual(code, 0, `wish=${wish} exit=${code} output=${written}${diag}`);
      assert.match(written, /^8\.6\./);
    } finally {
      await vscode.workspace.getConfiguration('tcl').update('run.args', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('a #!/bin/sh script is not taken for Tcl', async () => {
    const file = path.join(os.tmpdir(), `vscode-tcl-sh-${Date.now()}`);
    fs.writeFileSync(file, '#!/bin/sh\necho hello\n');
    const doc = await vscode.workspace.openTextDocument(file);
    assert.notStrictEqual(doc.languageId, 'tcl');
  });

  test('a #!/usr/bin/env tclsh script without extension opens as Tcl', async () => {
    const file = path.join(os.tmpdir(), `vscode-tcl-shebang-${Date.now()}`);
    fs.writeFileSync(file, '#!/usr/bin/env tclsh\nputs hello\n');
    const doc = await vscode.workspace.openTextDocument(file);
    assert.strictEqual(doc.languageId, 'tcl');
  });

  test('line comment toggle uses #', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'tcl', content: 'puts hi' });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    await vscode.commands.executeCommand('editor.action.commentLine');
    assert.strictEqual(doc.getText(), '# puts hi');
    // Leave no dirty untitled editor behind: debug.saveBeforeStart would open a Save As dialog.
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  test('debugger: stops at a breakpoint, evaluates, runs to the end', async function () {
    this.timeout(90000);
    const file = path.join(fixtures, 'debug', 'basic.tcl');
    const uri = vscode.Uri.file(file);
    const bp = new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(4, 0)));
    // DAP traffic, printed when the test fails.
    const log: string[] = [];
    const waiters: Array<() => void> = [];
    let stops = 0;
    let finished = false;
    let session: vscode.DebugSession | undefined;
    const tracker = vscode.debug.registerDebugAdapterTrackerFactory('tcl', {
      createDebugAdapterTracker: (s) => ({
        onWillReceiveMessage: (m: unknown) => log.push(`> ${JSON.stringify(m).slice(0, 300)}`),
        onDidSendMessage: (m: { type: string; event?: string }) => {
          log.push(`< ${JSON.stringify(m).slice(0, 300)}`);
          if (m.type === 'event' && m.event === 'stopped') {
            stops++;
            session = s;
            if (finished) {
              void s.customRequest('continue', { threadId: 1 });
            }
          }
          waiters.splice(0).forEach((w) => w());
        },
        onError: (e: Error) => log.push(`! ${e.message}`),
        onExit: (code: number | undefined) => log.push(`exit ${code}`),
      }),
    });
    let terminated = false;
    const sub = vscode.debug.onDidTerminateDebugSession(() => {
      terminated = true;
      waiters.splice(0).forEach((w) => w());
    });
    const until = async (what: string, cond: () => boolean, ms = 15000): Promise<void> => {
      const end = Date.now() + ms;
      while (!cond()) {
        if (Date.now() > end) {
          throw new Error(`timeout waiting for ${what}\n${log.join('\n')}`);
        }
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 200);
        });
      }
    };
    const timed = <T>(what: string, p: Thenable<T>, ms = 20000): Promise<T> => Promise.race([
      Promise.resolve(p),
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout: ${what}\n${log.join('\n')}`)), ms)),
    ]);
    vscode.debug.addBreakpoints([bp]);
    try {
      const ok = await timed('startDebugging', vscode.debug.startDebugging(undefined, {
        // (Without this flag, the configuration is started again with the
        // session options that keep the side bar view: startDebugging gives false.)
        type: 'tcl', name: 'test', request: 'launch', program: file, __tclViewOptions: true,
      }));
      assert.ok(ok, `debug session did not start\n${log.join('\n')}`);
      await until('the breakpoint', () => stops > 0);
      assert.strictEqual(session!.type, 'tcl');
      const st = await timed('stackTrace', session!.customRequest('stackTrace', { threadId: 1 }));
      assert.strictEqual(st.stackFrames[0].name, '::double 1');
      assert.strictEqual(st.stackFrames[0].line, 5);
      const ev = await timed('evaluate', session!.customRequest('evaluate', { expression: 'expr {$x * 100}', frameId: st.stackFrames[0].id, context: 'repl' }));
      assert.strictEqual(ev.result, '100');
      finished = true;
      vscode.debug.removeBreakpoints([bp]);
      await timed('continue', session!.customRequest('continue', { threadId: 1 }));
      await until('the end of the program', () => terminated);
    } finally {
      finished = true;
      vscode.debug.removeBreakpoints([bp]);
      tracker.dispose();
      sub.dispose();
    }
  });
});

suite('Tcl language server (in VS Code)', () => {
  const lsp = path.join(fixtures, 'lsp');
  const wait = async (what: string, cond: () => boolean | Promise<boolean>, ms = 30000): Promise<void> => {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) {
        throw new Error(`timeout waiting for ${what}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  suiteSetup(async function () {
    this.timeout(60000);
    const ext = vscode.extensions.getExtension<{ languageClient?: { indexed: Promise<void> } }>(EXT_ID)!;
    const api = await ext.activate();
    assert.ok(api.languageClient, 'language client not created');
    await api.languageClient!.indexed;
  });

  test('outline, definition, hover and completion', async function () {
    this.timeout(60000);
    const doc = await vscode.workspace.openTextDocument(path.join(lsp, 'main.tcl'));
    await vscode.window.showTextDocument(doc);
    const syms = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', doc.uri);
    assert.deepStrictEqual(syms.map((s) => s.name), ['main']);
    assert.strictEqual(syms[0].kind, vscode.SymbolKind.Function);

    const defs = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>(
      'vscode.executeDefinitionProvider', doc.uri, new vscode.Position(8, 20));
    assert.strictEqual(defs.length, 1);
    const def = defs[0] as vscode.Location;
    assert.strictEqual(path.basename(def.uri.fsPath), 'lib.tcl');
    assert.strictEqual(def.range.start.line, 8);

    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, new vscode.Position(8, 20));
    const text = hovers.flatMap((h) => h.contents.map((c) => (typeof c === 'string' ? c : (c as vscode.MarkdownString).value))).join('\n');
    assert.match(text, /Area of a rectangle/);

    const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(10, 4));
    const labels = list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
    assert.ok(labels.includes('geo::perimeter'), 'missing geo::perimeter');
  });

  test('diagnostics in the Problems panel', async function () {
    this.timeout(60000);
    const doc = await vscode.workspace.openTextDocument(path.join(lsp, 'errors.tcl'));
    await vscode.window.showTextDocument(doc);
    await wait('diagnostics', () => vscode.languages.getDiagnostics(doc.uri).length > 0);
    const msgs = vscode.languages.getDiagnostics(doc.uri).map((d) => d.message);
    assert.ok(msgs.includes('missing close-brace'), msgs.join('\n'));
    assert.ok(msgs.includes('unknown command "undefinedThing"'), msgs.join('\n'));
  });

  test('quick fixes and source actions: offered for a diagnostic, applied to the document', async function () {
    this.timeout(60000);
    const doc = await vscode.workspace.openTextDocument({
      language: 'tcl', content: 'package require msgcat\npackage require http\nset a 1\nset b [expr $a + 1]\nputs $b\n',
    });
    await vscode.window.showTextDocument(doc);
    const code = (d: vscode.Diagnostic): unknown => d.code;
    await wait('TCL002', () => vscode.languages.getDiagnostics(doc.uri).some((d) => code(d) === 'TCL002'));
    const diag = vscode.languages.getDiagnostics(doc.uri).find((d) => code(d) === 'TCL002')!;
    const actions = (range: vscode.Range, kind?: string): Thenable<vscode.CodeAction[]> =>
      vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', doc.uri, range, kind);

    // (VS Code adds its AI actions, which have no edit.)
    const fixes = (await actions(diag.range)).filter((f) => f.edit);
    assert.deepStrictEqual(fixes.map((f) => f.title), ['Wrap expression in braces', 'Ignore TCL002 on this line']);
    assert.strictEqual(fixes[0].kind?.value, 'quickfix');
    assert.strictEqual(fixes[0].isPreferred, true);
    assert.ok(await vscode.workspace.applyEdit(fixes[0].edit!));
    assert.strictEqual(doc.lineAt(3).text, 'set b [expr {$a + 1}]');

    const sort = await actions(new vscode.Range(0, 0, 0, 0), 'source.sortPackageRequire');
    assert.deepStrictEqual(sort.map((f) => f.title), ['Sort package require']);
    assert.ok(await vscode.workspace.applyEdit(sort[0].edit!));
    assert.deepStrictEqual([doc.lineAt(0).text, doc.lineAt(1).text], ['package require http', 'package require msgcat']);
  });

  test('signature help shows the arguments of a proc with the active one', async function () {
    this.timeout(60000);
    const doc = await vscode.workspace.openTextDocument({ language: 'tcl', content: 'proc area {w {h 1}} {}\narea 2 \n' });
    const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
      'vscode.executeSignatureHelpProvider', doc.uri, new vscode.Position(1, 7));
    assert.strictEqual(help?.signatures[0].label, 'area w ?h?');
    assert.strictEqual(help.signatures[0].parameters.length, 2);
    assert.strictEqual(help.activeParameter, 1);
  });
});
