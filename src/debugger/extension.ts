// VS Code side of the Tcl debugger: configuration provider and inline adapter.
import * as path from 'path';
import * as vscode from 'vscode';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { defaultCwd, getInterpreter, reportMissingInterpreter } from '../run';
import { TclDebugSession } from './session';
import { registerTkInspector } from './tkInspector';
import {
  DEBUG_TYPE, debugFile, mainActions, MainScriptButton, resetMainScript, sessionOptions, setMainScript, startMain,
  startMainWithArguments, startWithArguments, toggleSkip, VIEW_OPTIONS_APPLIED,
} from './launchCommands';
import { registerCoverage } from './coverage';
import { InlineValuesSwitch, TclInlineValuesProvider } from './inlineValues';

export { DEBUG_TYPE };

class InlineAdapter implements vscode.DebugAdapter {
  private readonly emitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.emitter.event;
  private readonly session: TclDebugSession;

  constructor(agentPath: string) {
    this.session = new TclDebugSession(agentPath);
    this.session.onDidSendMessage((m) => this.emitter.fire(m as vscode.DebugProtocolMessage));
  }

  handleMessage(message: vscode.DebugProtocolMessage): void {
    this.session.handleMessage(message as DebugProtocol.ProtocolMessage);
  }

  dispose(): void {
    this.session.dispose();
    this.emitter.dispose();
  }
}

class ConfigurationProvider implements vscode.DebugConfigurationProvider {
  async resolveDebugConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
  ): Promise<vscode.DebugConfiguration | undefined> {
    // F5 without launch.json: debug the active Tcl file.
    if (!config.type && !config.request && !config.name) {
      const editor = vscode.window.activeTextEditor;
      if (editor?.document.languageId !== 'tcl') {
        return config;
      }
      config.type = DEBUG_TYPE;
      config.name = 'Debug Tcl file';
      config.request = 'launch';
      config.program = '${file}';
    }
    // Session options (keep the side bar view, see sessionOptions) can only be
    // given to startDebugging: start the configuration again with them.
    if (config.type === DEBUG_TYPE && !config[VIEW_OPTIONS_APPLIED] && sessionOptions(folder?.uri).suppressDebugView) {
      const again = { ...config, [VIEW_OPTIONS_APPLIED]: true };
      setTimeout(() => void vscode.debug.startDebugging(folder, again, sessionOptions(folder?.uri)), 0);
      return undefined;
    }
    if (!config.program) {
      const file = vscode.window.activeTextEditor?.document;
      if (file?.languageId === 'tcl' && file.uri.scheme === 'file') {
        config.program = file.uri.fsPath;
      } else {
        void vscode.window.showErrorMessage('Tcl debug: open a Tcl file or set "program" in launch.json.');
        return undefined;
      }
    }
    return config;
  }

  async resolveDebugConfigurationWithSubstitutedVariables(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
  ): Promise<vscode.DebugConfiguration | undefined> {
    const kind = config.interpreter === 'wish' ? 'wish' : 'tclsh';
    if (!config.interpreterPath) {
      const interpreter = getInterpreter(kind);
      if (!interpreter) {
        await reportMissingInterpreter(kind);
        return undefined;
      }
      config.interpreterPath = interpreter;
    }
    if (!config.cwd) {
      config.cwd = defaultCwd(folder, String(config.program));
    }
    if (!config.sourceEncoding) {
      config.sourceEncoding = vscode.workspace.getConfiguration('tcl', folder?.uri).get<string>('run.encoding', 'utf-8');
    }
    if (!config.userCodeFolders && vscode.workspace.workspaceFolders?.length) {
      config.userCodeFolders = vscode.workspace.workspaceFolders.map((f) => f.uri.fsPath);
    }
    if (config.args === undefined) {
      config.args = vscode.workspace.getConfiguration('tcl').get<string[]>('run.args', []);
    }
    // Settings and launch.json attribute add up.
    const skip = vscode.workspace.getConfiguration('tcl', folder?.uri).get<string[]>('debug.skipFiles', []);
    config.skipFiles = [...new Set([...skip, ...(Array.isArray(config.skipFiles) ? config.skipFiles as string[] : [])])];
    // Save the program before debugging, like the run commands.
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === config.program);
    if (doc?.isDirty && vscode.workspace.getConfiguration('tcl').get<boolean>('run.saveBeforeRun', true)) {
      await doc.save();
    }
    return config;
  }
}

export function registerDebugger(context: vscode.ExtensionContext): void {
  const agentPath = context.asAbsolutePath(path.join('debugger', 'agent.tcl'));
  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, new ConfigurationProvider()),
    vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, {
      createDebugAdapterDescriptor: () => new vscode.DebugAdapterInlineImplementation(new InlineAdapter(agentPath)),
    }),
    vscode.commands.registerCommand('tcl.debugFile', (uri?: vscode.Uri) => debugFile('tclsh', uri)),
    vscode.commands.registerCommand('tcl.debugFileWish', (uri?: vscode.Uri) => debugFile('wish', uri)),
    vscode.commands.registerCommand('tcl.debugFileWithArgs', (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      return target?.scheme === 'file' ? startWithArguments(context.workspaceState, target) : false;
    }),
    vscode.commands.registerCommand('tcl.debugMain', () => startMain('tclsh', false)),
    vscode.commands.registerCommand('tcl.debugMainWish', () => startMain('wish', false)),
    vscode.commands.registerCommand('tcl.debugMainWithArgs', () => startMainWithArguments(context.workspaceState)),
    vscode.commands.registerCommand('tcl.runMain', () => startMain('tclsh', true)),
    vscode.commands.registerCommand('tcl.runMainWish', () => startMain('wish', true)),
    vscode.commands.registerCommand('tcl.setMainScript', (uri?: vscode.Uri) => setMainScript(uri)),
    vscode.commands.registerCommand('tcl.resetMainScript', () => resetMainScript()),
    vscode.commands.registerCommand('tcl.mainActions', () => mainActions(context.workspaceState)),
    vscode.commands.registerCommand('tcl.debug.toggleSkip', (uri?: vscode.Uri) => toggleSkip(uri)),
  );
  // Inline values: off by default, the eye button of the debug toolbar toggles them.
  const inlineValues = new TclInlineValuesProvider(() => inlineSwitch.enabled);
  const inlineSwitch = new InlineValuesSwitch(context.globalState, () => inlineValues.refresh());
  context.subscriptions.push(
    inlineValues, inlineSwitch,
    vscode.languages.registerInlineValuesProvider({ language: 'tcl' }, inlineValues),
    vscode.commands.registerCommand('tcl.debug.showInlineValues', () => inlineSwitch.toggle()),
    vscode.commands.registerCommand('tcl.debug.hideInlineValues', () => inlineSwitch.toggle()),
  );
  try {
    context.subscriptions.push(new MainScriptButton());
  } catch (err) {
    console.error('Tcl: main script button not started:', err);
  }
  // Hot reload: saving a Tcl file while debugging redefines the procs and
  // methods that changed (the agent reports in the Debug Console).
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const session = vscode.debug.activeDebugSession;
      if (doc.languageId !== 'tcl' || doc.uri.scheme !== 'file' || session?.type !== DEBUG_TYPE
          || !vscode.workspace.getConfiguration('tcl').get<boolean>('debug.hotReload', true)) {
        return;
      }
      void Promise.resolve(session.customRequest('tclHotReload', { path: doc.uri.fsPath })).then(undefined, () => undefined);
    }),
  );
  registerTkInspector(context);
  registerCoverage(context);
}
