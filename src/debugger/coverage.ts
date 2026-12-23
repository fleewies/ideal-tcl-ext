// "Tcl: Run with Coverage": runs the active file under the debug agent in coverage
// mode and shows the lines that ran in the margin (docs/specs/coverage.md).
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { DEBUG_TYPE, sessionOptions, VIEW_OPTIONS_APPLIED } from './launchCommands';
import { CoverageData, FileCoverageData, missedLines, parseCoverage, percent } from './coverageData';

const sameFile = (a: string, b: string): boolean => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

/**
 * Adds a coverage result to a test run, for the native coverage view of VS Code
 * (used by a Test Explorer controller with a TestRunProfileKind.Coverage profile).
 */
export function addCoverageToRun(run: vscode.TestRun, data: CoverageData): void {
  for (const [file, cov] of data.files) {
    const ran = new Set(cov.executed);
    const details = cov.executable.map((n) => new vscode.StatementCoverage(ran.has(n), new vscode.Position(n - 1, 0)));
    run.addCoverage(vscode.FileCoverage.fromDetails(vscode.Uri.file(file), details));
  }
}

export class CoverageView implements vscode.Disposable {
  private data: CoverageData | undefined;
  // Set in the constructor: field initializers run before `context` is assigned (ES2022 class fields).
  private readonly hit: vscode.TextEditorDecorationType;
  private readonly miss: vscode.TextEditorDecorationType;
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.hit = vscode.window.createTextEditorDecorationType({
      gutterIconPath: this.icon('coverage-hit.svg'),
      gutterIconSize: 'contain',
      overviewRulerColor: '#3fb950',
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    });
    this.miss = vscode.window.createTextEditorDecorationType({
      gutterIconPath: this.icon('coverage-miss.svg'),
      gutterIconSize: 'contain',
      overviewRulerColor: '#f85149',
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    });
    this.status.command = 'tcl.clearCoverage';
    this.status.tooltip = 'Tcl code coverage of this file. Click to clear the coverage.';
    this.subs.push(
      vscode.window.onDidChangeVisibleTextEditors(() => this.refresh()),
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      // Lines move when the file is edited: its coverage is no longer valid.
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length && this.data && this.forget(e.document.uri.fsPath)) {
          this.refresh();
        }
      }),
    );
  }

  private icon(name: string): vscode.Uri {
    return vscode.Uri.file(this.context.asAbsolutePath(path.join('resources', name)));
  }

  private forget(file: string): boolean {
    for (const key of [...(this.data?.files.keys() ?? [])]) {
      if (sameFile(key, file)) {
        this.data!.files.delete(key);
        return true;
      }
    }
    return false;
  }

  private find(file: string): FileCoverageData | undefined {
    for (const [key, cov] of this.data?.files ?? []) {
      if (sameFile(key, file)) {
        return cov;
      }
    }
    return undefined;
  }

  show(data: CoverageData): void {
    this.data = data;
    this.refresh();
  }

  clear(): void {
    this.data = undefined;
    this.refresh();
  }

  private refresh(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const cov = editor.document.uri.scheme === 'file' ? this.find(editor.document.uri.fsPath) : undefined;
      const range = (n: number): vscode.Range => new vscode.Range(n - 1, 0, n - 1, 0);
      editor.setDecorations(this.hit, cov ? cov.executed.map(range) : []);
      editor.setDecorations(this.miss, cov ? missedLines(cov).map(range) : []);
    }
    const active = vscode.window.activeTextEditor;
    const cov = active?.document.uri.scheme === 'file' ? this.find(active.document.uri.fsPath) : undefined;
    const pct = cov ? percent(cov) : undefined;
    if (cov && pct !== undefined) {
      this.status.text = `$(shield) Tcl coverage: ${pct}% (${cov.executed.length}/${cov.executable.length})`;
      this.status.show();
    } else {
      this.status.hide();
    }
  }

  dispose(): void {
    this.subs.forEach((s) => s.dispose());
    this.hit.dispose();
    this.miss.dispose();
    this.status.dispose();
  }
}

/** Runs a Tcl file with coverage; resolves when its session ended and the result is shown. */
export async function runWithCoverage(view: CoverageView, uri?: vscode.Uri): Promise<boolean> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target || target.scheme !== 'file') {
    void vscode.window.showWarningMessage('Open a Tcl file on disk first.');
    return false;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-coverage-'));
  const coverageFile = path.join(dir, 'coverage.json');
  const folder = vscode.workspace.getWorkspaceFolder(target);
  const config: vscode.DebugConfiguration = {
    type: DEBUG_TYPE,
    name: `Coverage ${path.basename(target.fsPath)}`,
    request: 'launch',
    program: target.fsPath,
    coverage: true,
    coverageFile,
    [VIEW_OPTIONS_APPLIED]: true,
  };
  const ended = new Promise<void>((resolve) => {
    const sub = vscode.debug.onDidTerminateDebugSession((s) => {
      if (s.configuration.coverageFile === coverageFile) {
        sub.dispose();
        resolve();
      }
    });
  });
  const started = await vscode.debug.startDebugging(folder, config, { ...sessionOptions(folder?.uri ?? target), noDebug: true });
  if (!started) {
    fs.rmSync(dir, { recursive: true, force: true });
    return false;
  }
  await ended;
  try {
    view.show(parseCoverage(fs.readFileSync(coverageFile, 'utf8')));
    return true;
  } catch (err) {
    void vscode.window.showWarningMessage(`Tcl coverage: no result (${err instanceof Error ? err.message : String(err)}).`);
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function registerCoverage(context: vscode.ExtensionContext): void {
  const view = new CoverageView(context);
  context.subscriptions.push(
    view,
    vscode.commands.registerCommand('tcl.runWithCoverage', (uri?: vscode.Uri) => runWithCoverage(view, uri)),
    vscode.commands.registerCommand('tcl.clearCoverage', () => view.clear()),
  );
}
