// Commands that start Tcl programs: debug with arguments, the main script
// (status bar button), skipped files, and the options of debug sessions.
import * as path from 'path';
import * as vscode from 'vscode';
import { runFile } from '../run';
import { InterpreterKind } from '../interpreter';
import { joinArguments, skipPattern, splitArguments } from './arguments';

export const DEBUG_TYPE = 'tcl';

/** Marks a configuration already started with sessionOptions (see ConfigurationProvider). */
export const VIEW_OPTIONS_APPLIED = '__tclViewOptions';

/**
 * Options of a Tcl debug session: VS Code switches the side bar to "Run and
 * Debug" when the program stops (setting debug.openDebug), which hides the
 * Explorer. Unless tcl.debug.openDebugViewOnBreak is on, the side bar keeps
 * its view; the Variables and Call Stack views are one click away.
 */
export function sessionOptions(scope?: vscode.Uri): vscode.DebugSessionOptions {
  const open = vscode.workspace.getConfiguration('tcl', scope).get<boolean>('debug.openDebugViewOnBreak', false);
  return open ? {} : { suppressDebugView: true };
}

/** Debugs (or runs, noDebug) a Tcl file with tclsh or wish. */
export async function startFile(kind: InterpreterKind, target: vscode.Uri, noDebug: boolean, args?: string[]): Promise<boolean> {
  if (noDebug) {
    await runFile(kind, target, args);
    return true;
  }
  const folder = vscode.workspace.getWorkspaceFolder(target);
  const config: vscode.DebugConfiguration = {
    type: DEBUG_TYPE,
    name: `Debug ${path.basename(target.fsPath)}`,
    request: 'launch',
    program: target.fsPath,
    interpreter: kind,
    [VIEW_OPTIONS_APPLIED]: true,
  };
  if (args) {
    config.args = args;
  }
  return vscode.debug.startDebugging(folder, config, sessionOptions(folder?.uri ?? target));
}

function fileOf(uri?: vscode.Uri): vscode.Uri | undefined {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target || target.scheme !== 'file') {
    void vscode.window.showWarningMessage('Open a Tcl file on disk first.');
    return undefined;
  }
  return target;
}

export function debugFile(kind: InterpreterKind, uri?: vscode.Uri): Promise<boolean> {
  const target = fileOf(uri);
  return target ? startFile(kind, target, false) : Promise.resolve(false);
}

// ---------------------------------------------------------------- Arguments

const LAST_ACTION = 'tcl.argsAction';
const argsKey = (file: vscode.Uri): string => `tcl.args:${file.toString()}`;

/**
 * Asks for the script arguments of a file (the last ones of that file are
 * offered again), then how to start it: debug or run, tclsh or wish (the
 * last choice first).
 */
export async function startWithArguments(state: vscode.Memento, target: vscode.Uri): Promise<boolean> {
  const label = path.basename(target.fsPath);
  const line = await vscode.window.showInputBox({
    title: `Arguments of ${label}`,
    prompt: 'Script arguments ($argv), as in a Tcl list: "with spaces" or {with spaces}',
    value: state.get<string>(argsKey(target), ''),
    placeHolder: '-v --config project.cfg "file with spaces.txt"',
  });
  if (line === undefined) {
    return false;
  }
  await state.update(argsKey(target), line);
  const args = splitArguments(line);
  const last = state.get<string>(LAST_ACTION, 'debug tclsh');
  const actions = [
    { label: '$(debug-alt) Debug with tclsh', key: 'debug tclsh' },
    { label: '$(debug-alt) Debug with wish', key: 'debug wish' },
    { label: '$(play) Run with tclsh', key: 'run tclsh' },
    { label: '$(play) Run with wish', key: 'run wish' },
  ].sort((a, b) => Number(b.key === last) - Number(a.key === last));
  const picked = await vscode.window.showQuickPick(actions.map((a) => ({
    ...a, description: args.length ? `$argv: ${joinArguments(args)}` : 'no arguments',
  })), { title: `Start ${label}` });
  if (!picked) {
    return false;
  }
  await state.update(LAST_ACTION, picked.key);
  const [mode, kind] = picked.key.split(' ');
  return startFile(kind as InterpreterKind, target, mode === 'run', args);
}

// ---------------------------------------------------------------- Main script

const MAIN_SCRIPT = 'main.tcl';
const MAIN_CONTEXT = 'tcl.hasMainScript';

interface MainScripts {
  found: vscode.Uri[];
  /** tcl.mainScript values whose file does not exist. */
  missing: string[];
}

async function isFile(uri: vscode.Uri): Promise<boolean> {
  try {
    return ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.File) !== 0;
  } catch {
    return false;
  }
}

function resolveScript(value: string, base: vscode.Uri, folder: vscode.WorkspaceFolder): vscode.Uri {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const p = value
    .replace(/\$\{workspaceFolder:([^}]+)\}/g, (all, name: string) => folders.find((f) => f.name === name)?.uri.fsPath ?? all)
    .replace(/\$\{workspaceFolder\}/g, folder.uri.fsPath);
  return path.isAbsolute(p) ? vscode.Uri.file(p) : vscode.Uri.joinPath(base, p);
}

/**
 * The main scripts: tcl.mainScript in the workspace settings (that file
 * only; relative to the .code-workspace file in a multi-folder workspace),
 * else for each folder its tcl.mainScript or its main.tcl.
 */
export async function findMainScripts(): Promise<MainScripts> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const result: MainScripts = { found: [], missing: [] };
  if (!folders.length) {
    return result;
  }
  const add = async (uri: vscode.Uri, setting?: string): Promise<void> => {
    if (result.found.some((f) => f.toString() === uri.toString())) {
      return;
    }
    if (await isFile(uri)) {
      result.found.push(uri);
    } else if (setting && !result.missing.includes(setting)) {
      result.missing.push(setting);
    }
  };
  const ws = vscode.workspace.getConfiguration('tcl').inspect<string>('mainScript')?.workspaceValue?.trim();
  if (ws) {
    const file = vscode.workspace.workspaceFile;
    const base = folders.length > 1 && file && file.scheme === 'file' ? vscode.Uri.joinPath(file, '..') : folders[0].uri;
    await add(resolveScript(ws, base, folders[0]), ws);
    return result;
  }
  for (const folder of folders) {
    const info = vscode.workspace.getConfiguration('tcl', folder.uri).inspect<string>('mainScript');
    const value = (info?.workspaceFolderValue ?? info?.globalValue)?.trim();
    if (value) {
      await add(resolveScript(value, folder.uri, folder), value);
    } else {
      await add(vscode.Uri.joinPath(folder.uri, MAIN_SCRIPT));
    }
  }
  return result;
}

async function pickMainScript(): Promise<vscode.Uri | undefined> {
  const { found, missing } = await findMainScripts();
  if (!found.length) {
    void vscode.window.showWarningMessage(missing.length
      ? `Main script not found: ${missing.join(', ')} (setting tcl.mainScript).`
      : 'No main script: no main.tcl at the root of the workspace folders. Right-click a Tcl file → "Set as Main Script".');
    return undefined;
  }
  if (found.length === 1) {
    return found[0];
  }
  const picked = await vscode.window.showQuickPick(
    found.map((uri) => ({ label: vscode.workspace.asRelativePath(uri, true), uri })),
    { title: 'Main script to start (right-click a file → "Set as Main Script" to choose one for good)' },
  );
  return picked?.uri;
}

/** Starts the main script; all modified files are saved first. */
export async function startMain(kind: InterpreterKind, noDebug: boolean): Promise<boolean> {
  const target = await pickMainScript();
  if (!target) {
    return false;
  }
  await vscode.workspace.saveAll(false);
  return startFile(kind, target, noDebug);
}

export async function startMainWithArguments(state: vscode.Memento): Promise<boolean> {
  const target = await pickMainScript();
  if (!target) {
    return false;
  }
  await vscode.workspace.saveAll(false);
  return startWithArguments(state, target);
}

/** Writes tcl.mainScript in the workspace settings (relative path when possible). */
export async function setMainScript(uri?: vscode.Uri): Promise<void> {
  const target = fileOf(uri);
  if (!target) {
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(target);
  const multi = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  const value = folder && !multi ? path.relative(folder.uri.fsPath, target.fsPath).replace(/\\/g, '/')
    : folder ? `\${workspaceFolder:${folder.name}}/${path.relative(folder.uri.fsPath, target.fsPath).replace(/\\/g, '/')}`
      : target.fsPath;
  await vscode.workspace.getConfiguration('tcl').update('mainScript', value,
    vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(`Main script: ${value}`);
}

export async function resetMainScript(): Promise<void> {
  await vscode.workspace.getConfiguration('tcl').update('mainScript', undefined,
    vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
}

/** The "▷ Tcl" status bar button and the tcl.hasMainScript context key. */
export class MainScriptButton implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  private readonly subs: vscode.Disposable[] = [];

  constructor() {
    this.item.text = '$(play) Tcl';
    this.item.command = 'tcl.mainActions';
    this.item.tooltip = 'Run or debug the main script or the current Tcl file';
    const refresh = (): void => void this.refresh();
    const watcher = vscode.workspace.createFileSystemWatcher(`**/${MAIN_SCRIPT}`);
    this.subs.push(
      watcher, watcher.onDidCreate(refresh), watcher.onDidDelete(refresh),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('tcl.mainScript') && refresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(refresh),
      vscode.window.onDidChangeActiveTextEditor(refresh),
    );
    refresh();
  }

  private async refresh(): Promise<void> {
    const { found } = await findMainScripts();
    await vscode.commands.executeCommand('setContext', MAIN_CONTEXT, found.length > 0);
    if (found.length || vscode.window.activeTextEditor?.document.languageId === 'tcl') {
      this.item.show();
    } else {
      this.item.hide();
    }
  }

  dispose(): void {
    this.item.dispose();
    this.subs.forEach((s) => s.dispose());
  }
}

/** Menu of the "▷ Tcl" button. */
export async function mainActions(state: vscode.Memento): Promise<void> {
  const { found, missing } = await findMainScripts();
  const editor = vscode.window.activeTextEditor?.document;
  const current = editor?.languageId === 'tcl' && editor.uri.scheme === 'file' ? editor.uri : undefined;
  type Item = vscode.QuickPickItem & { run?: () => unknown };
  const mainLabel = found.length === 1 ? vscode.workspace.asRelativePath(found[0], true)
    : found.length ? `${found.length} main scripts` : missing.length ? `not found: ${missing[0]}` : 'none (no main.tcl)';
  const main = (label: string, run: () => unknown): Item => (found.length ? { label, run } : { label, description: 'no main script' });
  const items: Item[] = [
    { label: `Main script: ${mainLabel}`, kind: vscode.QuickPickItemKind.Separator },
    main('$(debug-alt) Debug main script with tclsh', () => startMain('tclsh', false)),
    main('$(debug-alt) Debug main script with wish', () => startMain('wish', false)),
    main('$(debug-alt) Debug main script with arguments…', () => startMainWithArguments(state)),
    main('$(play) Run main script with tclsh', () => startMain('tclsh', true)),
    main('$(play) Run main script with wish', () => startMain('wish', true)),
    { label: current ? `Current file: ${path.basename(current.fsPath)}` : 'Current file: not a Tcl file', kind: vscode.QuickPickItemKind.Separator },
  ];
  if (current) {
    items.push(
      { label: '$(debug-alt) Debug file with tclsh', run: () => startFile('tclsh', current, false) },
      { label: '$(debug-alt) Debug file with wish', run: () => startFile('wish', current, false) },
      { label: '$(debug-alt) Debug file with arguments…', run: () => startWithArguments(state, current) },
      { label: '$(play) Run file with tclsh', run: () => startFile('tclsh', current, true) },
      { label: '$(play) Run file with wish', run: () => startFile('wish', current, true) },
      { label: '$(star) Set current file as main script', run: () => setMainScript(current) },
    );
  }
  if (vscode.workspace.getConfiguration('tcl').inspect<string>('mainScript')?.workspaceValue) {
    items.push({ label: '$(discard) Reset main script to main.tcl', run: () => resetMainScript() });
  }
  const picked = await vscode.window.showQuickPick(items, { title: 'Tcl' });
  await picked?.run?.();
}

// ---------------------------------------------------------------- Skipped files

/** Adds a file or folder to tcl.debug.skipFiles (workspace settings), or removes it. */
export async function toggleSkip(uri?: vscode.Uri): Promise<void> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target) {
    return;
  }
  let isFolder = false;
  try {
    isFolder = ((await vscode.workspace.fs.stat(target)).type & vscode.FileType.Directory) !== 0;
  } catch {
    // A file.
  }
  const pattern = skipPattern(vscode.workspace.asRelativePath(target, false), isFolder);
  const cfg = vscode.workspace.getConfiguration('tcl', target);
  // Read and write the same level: workspace when a folder is open, user settings otherwise
  const inWorkspace = !!vscode.workspace.workspaceFolders?.length;
  const info = cfg.inspect<string[]>('debug.skipFiles');
  const list = (inWorkspace ? info?.workspaceValue : info?.globalValue) ?? [];
  const added = !list.includes(pattern);
  await cfg.update('debug.skipFiles', added ? [...list, pattern] : list.filter((p) => p !== pattern),
    inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(added
    ? `${pattern} will run at full speed, without stepping (next debug session).`
    : `${pattern} is debugged again (next debug session).`);
}
