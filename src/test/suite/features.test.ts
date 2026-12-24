// Coverage of the extension's contributions inside VS Code: every command
// and setting of package.json, the main script, skipped files, debug
// session options, inline values, the Tk Inspector tree and the language
// server settings. The workspace is test/fixtures (see runTest.ts).
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { readSettings } from '../../lsp/client';
import { childrenByParent, TkWidget } from '../../debugger/tkInspector';
import { TclInlineValuesProvider } from '../../debugger/inlineValues';
import { findMainScripts, resetMainScript, sessionOptions, setMainScript, toggleSkip } from '../../debugger/launchCommands';

const root = path.resolve(__dirname, '..', '..', '..');
const fixtures = path.join(root, 'test', 'fixtures');
const EXT_ID = 'fleewies.vscode-tcl-tk';

interface Contributes {
  commands: Array<{ command: string }>;
  configuration: { properties: Record<string, { default?: unknown }> };
  debuggers: Array<{ type: string }>;
  views?: Record<string, Array<{ id: string }>>;
}
const contributes = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { contributes: Contributes }).contributes;

/** packagesCacheDir, tclshPath and wishPath depend on the machine: only their type is checked. */
function withoutMachineSettings(s: ReturnType<typeof readSettings>): Record<string, unknown> {
  const { packagesCacheDir, tclshPath, wishPath, ...rest } = s;
  for (const v of [packagesCacheDir, tclshPath, wishPath]) {
    assert.strictEqual(typeof v, 'string');
  }
  return rest;
}

suite('Extension contributions', () => {
  const settingsDir = path.join(fixtures, '.vscode');
  const hadSettingsDir = fs.existsSync(settingsDir);

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension(EXT_ID)!;
    await ext.activate();
  });

  suiteTeardown(async () => {
    const tcl = vscode.workspace.getConfiguration('tcl');
    for (const key of ['mainScript', 'debug.skipFiles', 'debug.openDebugViewOnBreak']) {
      await tcl.update(key, undefined, vscode.ConfigurationTarget.Workspace);
    }
    const ls = vscode.workspace.getConfiguration('tcl.languageServer');
    for (const key of ['diagnostics.unknownCommands', 'ignoredCommands', 'maxFiles']) {
      await ls.update(key, undefined, vscode.ConfigurationTarget.Workspace);
    }
    if (!hadSettingsDir) {
      fs.rmSync(settingsDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  test('every command of package.json is registered', async () => {
    const registered = new Set(await vscode.commands.getCommands(true));
    const missing = contributes.commands.map((c) => c.command).filter((c) => !registered.has(c));
    assert.deepStrictEqual(missing, []);
  });

  test('every setting of package.json is known to VS Code with its default', () => {
    for (const [key, spec] of Object.entries(contributes.configuration.properties)) {
      const info = vscode.workspace.getConfiguration().inspect(key);
      assert.ok(info, `unknown setting ${key}`);
      assert.deepStrictEqual(info.defaultValue, spec.default, key);
    }
  });

  test('the tcl debugger and the Tk Inspector view are contributed', () => {
    assert.deepStrictEqual(contributes.debuggers.map((d) => d.type), ['tcl']);
    const views = Object.values(contributes.views ?? {}).flat().map((v) => v.id);
    assert.ok(views.includes('tcl.tkInspector'), views.join(', '));
  });

  test('language server settings are read from tcl.languageServer.*', async () => {
    assert.deepStrictEqual(withoutMachineSettings(readSettings()), {
      unknownCommands: true, argumentCount: true, ignoredCommands: [], maxFiles: 5000,
      lintEnable: true, lintEngine: 'auto', nagelfarPath: '', lintDebounce: 500, lintIgnore: [],
      packagesIntrospect: 'installed', packagesAutoPath: [], hoverManualVersion: '8.6',
    });
    const ls = vscode.workspace.getConfiguration('tcl.languageServer');
    await ls.update('diagnostics.unknownCommands', false, vscode.ConfigurationTarget.Workspace);
    await ls.update('ignoredCommands', ['my*'], vscode.ConfigurationTarget.Workspace);
    await ls.update('maxFiles', 10, vscode.ConfigurationTarget.Workspace);
    try {
      assert.deepStrictEqual(withoutMachineSettings(readSettings()), {
        unknownCommands: false, argumentCount: true, ignoredCommands: ['my*'], maxFiles: 10,
        lintEnable: true, lintEngine: 'auto', nagelfarPath: '', lintDebounce: 500, lintIgnore: [],
        packagesIntrospect: 'installed', packagesAutoPath: [], hoverManualVersion: '8.6',
      });
    } finally {
      await ls.update('diagnostics.unknownCommands', undefined, vscode.ConfigurationTarget.Workspace);
      await ls.update('ignoredCommands', undefined, vscode.ConfigurationTarget.Workspace);
      await ls.update('maxFiles', undefined, vscode.ConfigurationTarget.Workspace);
    }
  });

  test('debug sessions keep the side bar view unless tcl.debug.openDebugViewOnBreak is on', async () => {
    assert.deepStrictEqual(sessionOptions(), { suppressDebugView: true });
    await vscode.workspace.getConfiguration('tcl').update('debug.openDebugViewOnBreak', true, vscode.ConfigurationTarget.Workspace);
    try {
      assert.deepStrictEqual(sessionOptions(), {});
    } finally {
      await vscode.workspace.getConfiguration('tcl').update('debug.openDebugViewOnBreak', undefined, vscode.ConfigurationTarget.Workspace);
    }
  });

  test('main script: none by default, Set as Main Script writes a relative path, a missing file is reported, Reset clears it', async () => {
    // test/fixtures has no main.tcl
    assert.deepStrictEqual(await findMainScripts(), { found: [], missing: [] });

    await setMainScript(vscode.Uri.file(path.join(fixtures, 'debug', 'basic.tcl')));
    assert.strictEqual(vscode.workspace.getConfiguration('tcl').inspect<string>('mainScript')?.workspaceValue, 'debug/basic.tcl');
    const { found } = await findMainScripts();
    assert.deepStrictEqual(found.map((u) => u.fsPath.toLowerCase()), [path.join(fixtures, 'debug', 'basic.tcl').toLowerCase()]);

    await vscode.workspace.getConfiguration('tcl').update('mainScript', '${workspaceFolder}/nowhere.tcl', vscode.ConfigurationTarget.Workspace);
    assert.deepStrictEqual(await findMainScripts(), { found: [], missing: ['${workspaceFolder}/nowhere.tcl'] });

    await resetMainScript();
    assert.strictEqual(vscode.workspace.getConfiguration('tcl').inspect<string>('mainScript')?.workspaceValue, undefined);
  });

  test('Skip / Debug this file toggles a file or a folder pattern in tcl.debug.skipFiles', async () => {
    const skip = (): string[] | undefined => vscode.workspace.getConfiguration('tcl').inspect<string[]>('debug.skipFiles')?.workspaceValue;
    await toggleSkip(vscode.Uri.file(path.join(fixtures, 'debug', 'basic.tcl')));
    assert.deepStrictEqual(skip(), ['*/debug/basic.tcl']);
    await toggleSkip(vscode.Uri.file(path.join(fixtures, 'lib-outside')));
    assert.deepStrictEqual(skip(), ['*/debug/basic.tcl', '*/lib-outside/*']);
    await toggleSkip(vscode.Uri.file(path.join(fixtures, 'debug', 'basic.tcl')));
    assert.deepStrictEqual(skip(), ['*/lib-outside/*']);
    await vscode.commands.executeCommand('tcl.debug.toggleSkip', vscode.Uri.file(path.join(fixtures, 'lib-outside')));
    assert.deepStrictEqual(skip(), []);
  });

  test('inline values: variable lookups up to the stopped line in the stopped proc; nothing when off', async () => {
    const doc = await vscode.workspace.openTextDocument({
      language: 'tcl',
      content: 'set g 1\nproc p {a} {\n    set x [expr {$a + 1}]\n    puts $x\n}\np 2\n',
    });
    const context: vscode.InlineValueContext = { frameId: 0, stoppedLocation: new vscode.Range(3, 4, 3, 4) };
    const viewPort = new vscode.Range(0, 0, doc.lineCount, 0);
    const on = new TclInlineValuesProvider(() => true);
    const off = new TclInlineValuesProvider(() => false);
    try {
      const values = await on.provideInlineValues(doc, viewPort, context);
      const seen = values.map((v) => {
        assert.ok(v instanceof vscode.InlineValueVariableLookup);
        return `${v.range.start.line}:${v.variableName}`;
      });
      assert.ok(seen.includes('2:x') && seen.includes('2:a') && seen.includes('3:x'), seen.join(' '));
      assert.ok(!seen.some((s) => s.startsWith('0:') || s.startsWith('5:')), seen.join(' '));
      assert.deepStrictEqual(await off.provideInlineValues(doc, viewPort, context), []);
    } finally {
      on.dispose();
      off.dispose();
    }
  });

  test('the eye button commands toggle inline values', async () => {
    await vscode.commands.executeCommand('tcl.debug.showInlineValues');
    await vscode.commands.executeCommand('tcl.debug.hideInlineValues');
  });

  test('Tk Inspector tree: children in Tk order, orphans under the root', () => {
    const w = (p: string, parent: string): TkWidget => ({ path: p, parent } as TkWidget);
    const widgets = [w('.', ''), w('.f', '.'), w('.f.b', '.f'), w('.l', '.'), w('.gone.x', '.gone')];
    const tree = childrenByParent(widgets);
    assert.deepStrictEqual([...tree.keys()], ['', '.', '.f']);
    assert.deepStrictEqual(tree.get('')!.map((x) => x.path), ['.', '.gone.x']);
    assert.deepStrictEqual(tree.get('.')!.map((x) => x.path), ['.f', '.l']);
    assert.deepStrictEqual(tree.get('.f')!.map((x) => x.path), ['.f.b']);
  });
});
