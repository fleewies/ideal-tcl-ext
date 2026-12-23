import * as vscode from 'vscode';
import { getPatchLevel, isSupportedVersion } from './interpreter';
import { activateLanguageServer, TclLanguageClient } from './lsp/client';
import { getInterpreter, reportMissingInterpreter, runFile } from './run';
import { registerDebugger } from './debugger/extension';
import { registerSqlite } from './sqlite';
import { registerTcltest } from './tcltest/controller';

/** Returned to tests through `extension.exports`. */
export interface TclExtensionApi {
  languageClient?: TclLanguageClient;
  sqlite?: ReturnType<typeof registerSqlite>;
  testController?: ReturnType<typeof registerTcltest>;
}

export function activate(context: vscode.ExtensionContext): TclExtensionApi {
  context.subscriptions.push(
    vscode.commands.registerCommand('tcl.runFile', (uri?: vscode.Uri) => runFile('tclsh', uri)),
    vscode.commands.registerCommand('tcl.runFileWish', (uri?: vscode.Uri) => runFile('wish', uri)),
    vscode.commands.registerCommand('tcl.showInterpreterVersion', showInterpreterVersion),
  );
  registerDebugger(context);
  const testController = registerTcltest(context);
  // The SQLite query runner must never keep the rest of the extension from starting.
  let sqlite: TclExtensionApi['sqlite'];
  try {
    sqlite = registerSqlite(context);
  } catch (err) {
    console.error('Tcl: SQLite query runner not started:', err);
  }
  // v0.3: the language server (lsp/server.tcl).
  return { languageClient: activateLanguageServer(context), sqlite, testController };
}

async function showInterpreterVersion(): Promise<string | undefined> {
  const tclsh = getInterpreter('tclsh');
  if (!tclsh) {
    await reportMissingInterpreter('tclsh');
    return undefined;
  }
  try {
    const level = await getPatchLevel(tclsh);
    const note = isSupportedVersion(level) ? '' : ' (this extension targets Tcl 8.6)';
    void vscode.window.showInformationMessage(`Tcl ${level}: ${tclsh}${note}`);
    return level;
  } catch (err) {
    void vscode.window.showErrorMessage(String(err));
    return undefined;
  }
}

export function deactivate(): void {
  // nothing to clean up
}
