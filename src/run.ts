import * as path from 'path';
import * as vscode from 'vscode';
import { InterpreterKind, resolveInterpreter } from './interpreter';

export const TASK_TYPE = 'tcl';

export function getInterpreter(kind: InterpreterKind): string | undefined {
  const cfg = vscode.workspace.getConfiguration('tcl');
  const configured = cfg.get<string>(kind === 'tclsh' ? 'tclshPath' : 'wishPath', '');
  return resolveInterpreter(kind, { configured });
}

export async function reportMissingInterpreter(kind: InterpreterKind): Promise<void> {
  const setting = kind === 'tclsh' ? 'tcl.tclshPath' : 'tcl.wishPath';
  const configured = vscode.workspace.getConfiguration('tcl')
    .get<string>(kind === 'tclsh' ? 'tclshPath' : 'wishPath', '').trim();
  const message = configured
    ? `"${setting}" is set to "${configured}", which was not found. Fix the path or clear it to auto-detect ${kind}.`
    : `${kind} (Tcl/Tk 8.6) was not found. Install Tcl 8.6 or set "${setting}".`;
  const choice = await vscode.window.showErrorMessage(
    message,
    'Open Settings',
  );
  if (choice === 'Open Settings') {
    await vscode.commands.executeCommand('workbench.action.openSettings', setting);
  }
}

/** Working directory of a script, the same to run and to debug it. */
export function defaultCwd(folder: vscode.WorkspaceFolder | undefined, file: string): string {
  const inFileDir = vscode.workspace.getConfiguration('tcl', folder?.uri).get<boolean>('run.inFileDir', false);
  return folder && !inFileDir ? folder.uri.fsPath : path.dirname(file);
}

/**
 * On Windows wish is a GUI program: as a task process, VS Code never sees it
 * exit. tclsh (a console program) then runs it through a small launcher that
 * waits for it, passes stdio through and returns its exit code.
 */
function taskCommand(kind: InterpreterKind, interpreter: string, args: string[]): [string, string[]] {
  if (kind === 'wish' && process.platform === 'win32') {
    const tclsh = getInterpreter('tclsh');
    if (tclsh) {
      const launcher = path.join(__dirname, '..', 'resources', 'wish-launcher.tcl');
      return [tclsh, [launcher, interpreter, ...args]];
    }
  }
  return [interpreter, args];
}

/**
 * Runs a Tcl file as a VS Code task (no shell, so paths with spaces work in
 * cmd, PowerShell and bash alike). Resolves with the process exit code.
 */
export async function runFile(kind: InterpreterKind, uri?: vscode.Uri, scriptArgs?: string[]): Promise<number | undefined> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target || target.scheme !== 'file') {
    void vscode.window.showWarningMessage('Open a Tcl file on disk to run it.');
    return undefined;
  }

  const cfg = vscode.workspace.getConfiguration('tcl');
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === target.toString());
  if (doc?.isDirty && cfg.get<boolean>('run.saveBeforeRun', true)) {
    await doc.save();
  }

  const interpreter = getInterpreter(kind);
  if (!interpreter) {
    await reportMissingInterpreter(kind);
    return undefined;
  }

  const file = target.fsPath;
  const args = scriptArgs ?? cfg.get<string[]>('run.args', []);
  // tclsh reads the script in the system encoding by default; VS Code saves it in UTF-8.
  const encoding = cfg.get<string>('run.encoding', 'utf-8') === 'system' ? [] : ['-encoding', 'utf-8'];
  const [command, commandArgs] = taskCommand(kind, interpreter, [...encoding, file, ...args]);
  const folder = vscode.workspace.getWorkspaceFolder(target);
  const task = new vscode.Task(
    { type: TASK_TYPE, kind, file },
    folder ?? vscode.TaskScope.Workspace,
    `${kind} ${path.basename(file)}`,
    'Tcl',
    new vscode.ProcessExecution(command, commandArgs, { cwd: defaultCwd(folder, file) }),
    [],
  );
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: true };

  // Listen before starting the task: a short script (or a GUI interpreter such
  // as wish on Windows) can end before `executeTask` resolves, and the end
  // event would be missed.
  return new Promise((resolve) => {
    let execution: vscode.TaskExecution | undefined;
    const ended = new Map<vscode.TaskExecution, number | undefined>();
    let done = false;
    const finish = (code: number | undefined): void => {
      if (!done) {
        done = true;
        subs.forEach((s) => s.dispose());
        resolve(code);
      }
    };
    const subs = [
      vscode.tasks.onDidEndTaskProcess((e) => {
        if (execution === undefined) {
          ended.set(e.execution, e.exitCode);
        } else if (e.execution === execution) {
          finish(e.exitCode);
        }
      }),
      // Fallback when the process end event is not delivered.
      vscode.tasks.onDidEndTask((e) => {
        if (execution !== undefined && e.execution === execution) {
          setTimeout(() => finish(undefined), 500);
        }
      }),
    ];
    vscode.tasks.executeTask(task).then(
      (exec) => {
        execution = exec;
        if (ended.has(exec)) {
          finish(ended.get(exec));
        }
      },
      (err) => {
        void vscode.window.showErrorMessage(`Could not run ${kind}: ${String(err)}`);
        finish(undefined);
      },
    );
  });
}
