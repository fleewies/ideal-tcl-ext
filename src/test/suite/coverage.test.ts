// Coverage inside VS Code (docs/specs/coverage.md, sections 2 and 3): FileCoverage for a test run, the
// commands "Tcl: Run with Coverage" / "Tcl: Clear Coverage", the margin decorations and the status bar item.
// The workspace is test/fixtures (see runTest.ts).
import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { addCoverageToRun, CoverageView } from '../../debugger/coverage';
import { parseCoverage } from '../../debugger/coverageData';
import { resolveInterpreter } from '../../interpreter';

const root = path.resolve(__dirname, '..', '..', '..');
const fixtures = path.join(root, 'test', 'fixtures');
const EXT_ID = 'fleewies.vscode-tcl-tk';

interface Spy {
  decorations: Map<vscode.TextEditorDecorationType, vscode.Range[]>;
}

suite('Coverage in VS Code', () => {
  suiteSetup(async () => {
    await vscode.extensions.getExtension(EXT_ID)!.activate();
  });

  teardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('addCoverageToRun: one FileCoverage per file with covered / total statements and a detail per executable line', () => {
    const data = parseCoverage(JSON.stringify({
      version: 1,
      files: {
        [path.join(fixtures, 'a.tcl')]: { executed: [1, 3], executable: [1, 2, 3, 4] },
        [path.join(fixtures, 'b.tcl')]: { executed: [], executable: [5] },
      },
    }));
    const added: vscode.FileCoverage[] = [];
    const run = { addCoverage: (fc: vscode.FileCoverage) => { added.push(fc); } } as unknown as vscode.TestRun;
    addCoverageToRun(run, data);
    assert.strictEqual(added.length, 2);
    const a = added.find((f) => f.uri.fsPath === path.join(fixtures, 'a.tcl'))!;
    assert.deepStrictEqual({ covered: a.statementCoverage.covered, total: a.statementCoverage.total }, { covered: 2, total: 4 });
    const details = ((a as unknown as { detailedCoverage?: vscode.StatementCoverage[] }).detailedCoverage ?? []);
    assert.deepStrictEqual(details.map((d) => (d.location as vscode.Position).line), [0, 1, 2, 3], 'lines are 0-based positions');
    assert.deepStrictEqual(details.map((d) => d.executed), [true, false, true, false]);
    const b = added.find((f) => f.uri.fsPath === path.join(fixtures, 'b.tcl'))!;
    assert.deepStrictEqual({ covered: b.statementCoverage.covered, total: b.statementCoverage.total }, { covered: 0, total: 1 });
  });

  test('addCoverageToRun: an empty result adds nothing', () => {
    let calls = 0;
    addCoverageToRun({ addCoverage: () => { calls++; } } as unknown as vscode.TestRun, parseCoverage('{"version":1,"files":{}}'));
    assert.strictEqual(calls, 0);
  });

  suite('margin and status bar', () => {
    let view: CoverageView;
    let status: { text: string; shown: boolean };
    const file = path.join(fixtures, 'debug', 'cov', 'constructs.tcl');

    const sample = (executed: number[], executable: number[]) =>
      parseCoverage(JSON.stringify({ version: 1, files: { [file]: { executed, executable } } }));

    let restoreEditors: (() => void) | undefined;

    /**
     * Records what the view sends to the editor and to its status bar item (neither can be read back from the API).
     * TextEditor objects are frozen, so `setDecorations` cannot be replaced on them: `window.visibleTextEditors`
     * returns instead, until teardown, objects that inherit from the editors and override only `setDecorations`.
     */
    function spyOn(editor: vscode.TextEditor): Spy {
      const spy: Spy = { decorations: new Map() };
      const win = vscode.window as { visibleTextEditors: readonly vscode.TextEditor[] };
      const own = Object.getOwnPropertyDescriptor(win, 'visibleTextEditors');
      const original = () => (own?.get ? own.get.call(win) : own?.value) as readonly vscode.TextEditor[];
      const setDecorations = (type: vscode.TextEditorDecorationType, ranges: readonly (vscode.Range | vscode.DecorationOptions)[]) => {
        spy.decorations.set(type, ranges as vscode.Range[]);
      };
      Object.defineProperty(win, 'visibleTextEditors', {
        configurable: true,
        get: () => original().map((e) => (e.document === editor.document
          ? Object.create(e, { setDecorations: { value: setDecorations } }) as vscode.TextEditor
          : e)),
      });
      restoreEditors = () => {
        if (own) { Object.defineProperty(win, 'visibleTextEditors', own); } else { delete (win as Partial<typeof win>).visibleTextEditors; }
      };
      return spy;
    }

    setup(() => {
      view = new CoverageView({ asAbsolutePath: (p: string) => path.join(root, p) } as vscode.ExtensionContext);
      const item = (view as unknown as { status: { text: string; show(): void; hide(): void } }).status;
      status = { text: '', shown: false };
      const show = item.show.bind(item);
      const hide = item.hide.bind(item);
      item.show = () => { status.shown = true; status.text = item.text; show(); };
      item.hide = () => { status.shown = false; hide(); };
    });

    teardown(() => {
      restoreEditors?.();
      restoreEditors = undefined;
      view.dispose();
    });

    test('executed lines get the green decoration, executable lines that did not run the red one', async () => {
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
      const spy = spyOn(editor);
      view.show(sample([2, 3], [2, 3, 4, 5]));
      const sets = [...spy.decorations.values()].map((r) => r.map((x) => x.start.line + 1));
      assert.deepStrictEqual(sets.sort((a, b) => a.length - b.length || a[0] - b[0]), [[2, 3], [4, 5]]);
    });

    test('status bar: "Tcl coverage: NN% (executed/executable)" for the active covered file, click clears', async () => {
      await vscode.window.showTextDocument(vscode.Uri.file(file));
      view.show(sample([2, 3], [2, 3, 4]));
      assert.strictEqual(status.shown, true);
      assert.match(status.text, /Tcl coverage: 67% \(2\/3\)/);
      const item = (view as unknown as { status: vscode.StatusBarItem }).status;
      assert.strictEqual(item.command, 'tcl.clearCoverage');
    });

    test('status bar is hidden when the active editor has no coverage', async () => {
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(fixtures, 'debug', 'cov', 'oo.tcl')));
      view.show(sample([2, 3], [2, 3, 4]));
      assert.strictEqual(status.shown, false);
    });

    test('a file without executable line is not displayed', async () => {
      await vscode.window.showTextDocument(vscode.Uri.file(file));
      view.show(sample([], []));
      assert.strictEqual(status.shown, false);
    });

    test('clear removes decorations and hides the status bar item', async () => {
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
      view.show(sample([2], [2, 3]));
      const spy = spyOn(editor);
      view.clear();
      assert.strictEqual(status.shown, false);
      assert.ok(spy.decorations.size > 0);
      assert.ok([...spy.decorations.values()].every((r) => r.length === 0), 'every decoration emptied');
    });

    test('editing a covered file drops its coverage (lines moved)', async () => {
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
      view.show(sample([2], [2, 3]));
      assert.strictEqual(status.shown, true);
      const spy = spyOn(editor);
      await editor.edit((b) => b.insert(new vscode.Position(0, 0), '# edit\n'));
      try {
        assert.strictEqual(status.shown, false);
        assert.ok([...spy.decorations.values()].every((r) => r.length === 0));
      } finally {
        await vscode.commands.executeCommand('undo');
        await vscode.commands.executeCommand('workbench.action.files.revert');
      }
    });
  });

  suite('commands', function () {
    this.timeout(60000);

    test('tcl.clearCoverage runs without coverage', async () => {
      await vscode.commands.executeCommand('tcl.clearCoverage');
    });

    test('tcl.runWithCoverage without a file on disk warns and returns false', async () => {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      assert.strictEqual(await vscode.commands.executeCommand('tcl.runWithCoverage'), false);
      assert.strictEqual(await vscode.commands.executeCommand('tcl.runWithCoverage', vscode.Uri.parse('untitled:Untitled-1')), false);
    });

    test('tcl.runWithCoverage runs the file to its end and shows the result (true)', async function () {
      if (!resolveInterpreter('tclsh')) {
        this.skip();
      }
      const uri = vscode.Uri.file(path.join(fixtures, 'debug', 'cov', 'constructs.tcl'));
      await vscode.window.showTextDocument(uri);
      assert.strictEqual(await vscode.commands.executeCommand('tcl.runWithCoverage', uri), true);
      await vscode.commands.executeCommand('tcl.clearCoverage');
    });
  });
});
