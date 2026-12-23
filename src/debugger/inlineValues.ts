// Adapted from tcl-debug (MIT License), see THIRD_PARTY_NOTICES.md.
/**
 * Inline values provider: see inlineScan.ts for how variables are found.
 * VS Code fetches the values through the debug session: by name in the
 * frame's scopes (InlineValueVariableLookup), or with an "evaluate"
 * request for the other forms ($arr(key), $::ns::v).
 */
import * as vscode from 'vscode';
import { findVariables, scopeLines } from './inlineScan';

/** Setting giving the default state of inline values (default: off). */
export const INLINE_VALUES_SETTING = 'debug.inlineValues';
/** Context key used by the eye button of the debug toolbar. */
const CONTEXT_KEY = 'tcl.inlineValuesOn';
/** Extension storage key: the user's choice made with the eye button. */
const STATE_KEY = 'inlineValuesOn';

/**
 * On/off state of inline values. The eye button stores the user's choice
 * in the extension's storage (writing a setting would fail while VS Code
 * has not registered the extension's settings yet); the setting gives the
 * default and, when changed, replaces the stored choice.
 */
export class InlineValuesSwitch implements vscode.Disposable {
  private readonly listener: vscode.Disposable;

  constructor(private readonly state: vscode.Memento, private readonly onChange: () => void) {
    this.listener = vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (e.affectsConfiguration(`tcl.${INLINE_VALUES_SETTING}`)) {
        await this.state.update(STATE_KEY, undefined);
        await this.publish();
      }
    });
    void this.publish();
  }

  get enabled(): boolean {
    return this.state.get<boolean>(STATE_KEY)
      ?? vscode.workspace.getConfiguration('tcl').get<boolean>(INLINE_VALUES_SETTING, false);
  }

  async toggle(): Promise<void> {
    await this.state.update(STATE_KEY, !this.enabled);
    await this.publish();
  }

  private async publish(): Promise<void> {
    await vscode.commands.executeCommand('setContext', CONTEXT_KEY, this.enabled);
    this.onChange();
  }

  dispose(): void {
    this.listener.dispose();
  }
}

export class TclInlineValuesProvider implements vscode.InlineValuesProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  /** VS Code asks again when this fires: toggling takes effect at once. */
  readonly onDidChangeInlineValues = this.changed.event;

  /**
   * @param enabled current on/off state (InlineValuesSwitch)
   * @param log Output channel for diagnostics.
   */
  constructor(private readonly enabled: () => boolean, private readonly log?: vscode.LogOutputChannel) {}

  refresh(): void {
    this.changed.fire();
  }

  dispose(): void {
    this.changed.dispose();
  }

  async provideInlineValues(document: vscode.TextDocument, viewPort: vscode.Range,
    context: vscode.InlineValueContext): Promise<vscode.InlineValue[]> {
    if (!this.enabled()) {
      return [];
    }
    try {
      const values = await this.compute(document, viewPort, context);
      this.log?.info(`Inline values: ${document.uri.fsPath} stopped at line ${context.stoppedLocation.end.line + 1}, `
        + `lines ${viewPort.start.line + 1}-${viewPort.end.line + 1}: ${values.length} value(s)`);
      return values;
    } catch (err) {
      this.log?.error(`Inline values failed for ${document.uri.fsPath}: ${(err as Error).stack ?? err}`);
      return [];
    }
  }

  private async compute(document: vscode.TextDocument, viewPort: vscode.Range,
    context: vscode.InlineValueContext): Promise<vscode.InlineValue[]> {
    const stopped = context.stoppedLocation.end.line;
    const lines: string[] = [];
    for (let i = 0; i <= stopped && i < document.lineCount; i++) {
      lines.push(document.lineAt(i).text);
    }
    const visible = scopeLines(lines, stopped)
      .filter((l) => l >= viewPort.start.line && l <= viewPort.end.line);
    // $arr(key), $::ns::v...: read in parallel with the "hover" context, which never runs code
    const reads = new Map<string, Promise<string | undefined>>();
    const refs = findVariables(lines, visible);
    const values = await Promise.all(refs.map(async (ref): Promise<vscode.InlineValue | undefined> => {
      const range = new vscode.Range(ref.line, ref.start, ref.line, ref.end);
      if (ref.name !== undefined) {
        return new vscode.InlineValueVariableLookup(range, ref.name, true);
      }
      const expr = ref.expression!;
      if (!reads.has(expr)) {
        reads.set(expr, readVariable(expr, context.frameId));
      }
      const text = await reads.get(expr);
      return text === undefined ? undefined : new vscode.InlineValueText(range, `${expr} = ${text}`);
    }));
    return values.filter((v): v is vscode.InlineValue => v !== undefined);
  }
}

async function readVariable(expression: string, frameId: number): Promise<string | undefined> {
  const session = vscode.debug.activeDebugSession;
  if (!session || session.type !== 'tcl') {
    return undefined;
  }
  try {
    const response = await session.customRequest('evaluate', { expression, frameId, context: 'hover' });
    return response.result as string;
  } catch {
    return undefined; // Not set yet, out of scope...
  }
}
