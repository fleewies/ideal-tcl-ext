// Tk Inspector: the widget tree of the Tk application being debugged, in the
// Run and Debug view. Each widget shows its options, its geometry manager and
// its bindings; selecting one highlights it on screen. The data comes from
// the debug agent through custom DAP requests (tkTree, tkInfo, tkHighlight,
// tkConfigure, see session.ts).
import * as vscode from 'vscode';

/** The debugger's type (see extension.ts). */
const DEBUG_TYPE = 'tcl';

export interface TkWidget {
  path: string;
  parent: string;
  class: string;
  manager: string;
  mapped: boolean;
}

interface TkInterp {
  interp: string;
  widgets: TkWidget[];
  truncated: number;
}

export interface TkTree {
  interps: TkInterp[];
  tk: boolean;
}

interface TkOption {
  name: string;
  dbName: string;
  dbClass: string;
  default: string;
  value: string;
}

export interface TkInfo {
  class: string;
  options: TkOption[];
  manager: string;
  managerInfo: Array<{ name: string; value: string }>;
  x: number;
  y: number;
  width: number;
  height: number;
  mapped: boolean;
  viewable: boolean;
  bindtags: string;
  bindings: Array<{ event: string; script: string }>;
  state: string;
}

type Node =
  | { kind: 'interp'; interp: TkInterp }
  | { kind: 'widget'; interp: string; widget: TkWidget; children: TkWidget[] }
  | { kind: 'group'; group: 'options' | 'layout' | 'bindings'; interp: string; path: string }
  | { kind: 'option'; interp: string; path: string; option: TkOption }
  | { kind: 'detail'; label: string; value: string }
  | { kind: 'more'; count: number };

/** Last path component of a widget (`.` for the main window). */
function widgetName(path: string): string {
  if (path === '.') {
    return '.';
  }
  return path.slice(path.lastIndexOf('.') + 1);
}

/** Children of each widget, in the order Tk lists them. */
export function childrenByParent(widgets: TkWidget[]): Map<string, TkWidget[]> {
  const known = new Set(widgets.map((w) => w.path));
  const byParent = new Map<string, TkWidget[]>();
  for (const w of widgets) {
    // A widget whose parent was left out (list cut short) goes under the root.
    const parent = known.has(w.parent) ? w.parent : '';
    const list = byParent.get(parent) ?? [];
    list.push(w);
    byParent.set(parent, list);
  }
  return byParent;
}

export class TkInspector implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly view: vscode.TreeView<Node>;
  private tree?: TkTree;
  private byParent = new Map<string, Map<string, TkWidget[]>>();
  private info = new Map<string, Promise<TkInfo>>();
  private session?: vscode.DebugSession;
  private loading?: Promise<void>;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    this.view = vscode.window.createTreeView('tcl.tkInspector', { treeDataProvider: this, showCollapseAll: true });
    this.disposables.push(
      this.view,
      this.view.onDidChangeSelection((e) => {
        const n = e.selection[0];
        if (n?.kind === 'widget') {
          void this.highlight(n.interp, n.widget.path, true);
        }
      }),
      this.view.onDidChangeVisibility((e) => {
        if (e.visible) {
          void this.refresh();
        }
      }),
      vscode.debug.onDidChangeActiveDebugSession(() => void this.refresh()),
      vscode.debug.onDidTerminateDebugSession((s) => {
        if (s === this.session) {
          this.clear('The debug session ended.');
        }
      }),
      vscode.debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, {
        createDebugAdapterTracker: (session) => ({
          onDidSendMessage: (m: { type?: string; event?: string }) => {
            // Refresh at each stop: the program may have changed its windows.
            if (m.type === 'event' && m.event === 'stopped' && session === vscode.debug.activeDebugSession && this.view.visible) {
              void this.refresh();
            }
          },
        }),
      }),
    );
    this.clear();
  }

  private activeSession(): vscode.DebugSession | undefined {
    const s = vscode.debug.activeDebugSession;
    return s?.type === DEBUG_TYPE ? s : undefined;
  }

  private clear(message?: string): void {
    this.tree = undefined;
    this.byParent.clear();
    this.info.clear();
    this.view.message = message ?? 'Debug a Tk application (wish, or package require Tk) to see its widgets.';
    this.changed.fire(undefined);
  }

  /** Reads the widget tree again. */
  refresh(): Promise<void> {
    if (this.loading) {
      return this.loading;
    }
    this.loading = this.load().finally(() => { this.loading = undefined; });
    return this.loading;
  }

  private async load(): Promise<void> {
    const session = this.activeSession();
    this.session = session;
    if (!session) {
      this.clear();
      return;
    }
    let tree: TkTree;
    try {
      tree = await session.customRequest('tkTree') as TkTree;
    } catch (err) {
      this.clear(err instanceof Error ? err.message : String(err));
      return;
    }
    this.tree = tree;
    this.info.clear();
    this.byParent = new Map(tree.interps.map((i) => [i.interp, childrenByParent(i.widgets)]));
    this.view.message = tree.tk ? undefined : 'Tk is not loaded in the program (yet): refresh once it has created its windows.';
    this.changed.fire(undefined);
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const C = vscode.TreeItemCollapsibleState;
    switch (n.kind) {
      case 'interp': {
        const item = new vscode.TreeItem(n.interp.interp ? `interp ${n.interp.interp}` : 'Main interpreter', C.Expanded);
        item.description = `${n.interp.widgets.length} widgets`;
        item.iconPath = new vscode.ThemeIcon('server-process');
        return item;
      }
      case 'widget': {
        const w = n.widget;
        const item = new vscode.TreeItem(widgetName(w.path), w.path === '.' ? C.Expanded : C.Collapsed);
        item.description = [w.class, w.manager || 'not managed', w.mapped ? '' : 'hidden'].filter(Boolean).join(' · ');
        item.tooltip = new vscode.MarkdownString(`\`${w.path}\`  \n${w.class}${w.manager ? `, ${w.manager}` : ''}${w.mapped ? '' : ', not mapped'}${n.interp ? `  \ninterp \`${n.interp}\`` : ''}`);
        item.iconPath = new vscode.ThemeIcon(w.manager === 'wm' ? 'window' : n.children.length ? 'layout' : 'symbol-field',
          w.mapped ? undefined : new vscode.ThemeColor('disabledForeground'));
        item.contextValue = 'tkWidget';
        item.id = `w:${n.interp}:${w.path}`;
        return item;
      }
      case 'group': {
        const label = { options: 'Options', layout: 'Geometry', bindings: 'Bindings' }[n.group];
        const item = new vscode.TreeItem(label, C.Collapsed);
        item.iconPath = new vscode.ThemeIcon({ options: 'settings', layout: 'symbol-ruler', bindings: 'zap' }[n.group]);
        item.id = `g:${n.interp}:${n.path}:${n.group}`;
        return item;
      }
      case 'option': {
        const o = n.option;
        const item = new vscode.TreeItem(o.name, C.None);
        const changed = o.value !== o.default;
        item.description = o.value === '' ? '""' : o.value;
        item.tooltip = new vscode.MarkdownString(
          `\`${o.name}\` = \`${o.value}\`  \ndefault: \`${o.default}\`${o.dbName ? `  \noption database: ${o.dbName} / ${o.dbClass}` : ''}`);
        item.iconPath = new vscode.ThemeIcon(changed ? 'circle-filled' : 'circle-outline');
        item.contextValue = o.name ? 'tkOption' : undefined;
        return item;
      }
      case 'detail': {
        const item = new vscode.TreeItem(n.label, C.None);
        item.description = n.value;
        item.tooltip = n.value;
        return item;
      }
      case 'more': {
        const item = new vscode.TreeItem(`${n.count} more widgets not listed`, C.None);
        item.iconPath = new vscode.ThemeIcon('ellipsis');
        return item;
      }
    }
  }

  async getChildren(n?: Node): Promise<Node[]> {
    if (!n) {
      const interps = this.tree?.interps ?? [];
      if (interps.length === 1 && interps[0].interp === '') {
        return this.widgetNodes(interps[0], '');
      }
      return interps.map((interp) => ({ kind: 'interp', interp }));
    }
    switch (n.kind) {
      case 'interp':
        return this.widgetNodes(n.interp, '');
      case 'widget': {
        const groups: Node[] = (['options', 'layout', 'bindings'] as const).map((group) => ({ kind: 'group', group, interp: n.interp, path: n.widget.path }));
        return [...groups, ...n.children.map((w) => this.widgetNode(n.interp, w))];
      }
      case 'group':
        return this.groupChildren(n);
      default:
        return [];
    }
  }

  private widgetNodes(interp: TkInterp, parent: string): Node[] {
    const nodes = (this.byParent.get(interp.interp)?.get(parent) ?? []).map((w) => this.widgetNode(interp.interp, w));
    if (parent === '' && interp.truncated) {
      nodes.push({ kind: 'more', count: interp.truncated });
    }
    return nodes;
  }

  private widgetNode(interp: string, widget: TkWidget): Node {
    return { kind: 'widget', interp, widget, children: this.byParent.get(interp)?.get(widget.path) ?? [] };
  }

  private getInfo(interp: string, path: string): Promise<TkInfo> {
    const key = `${interp}\u0000${path}`;
    let p = this.info.get(key);
    if (!p) {
      const session = this.session;
      p = session
        ? Promise.resolve(session.customRequest('tkInfo', { interp, path }) as Thenable<TkInfo>)
        : Promise.reject(new Error('No debug session.'));
      p.catch(() => this.info.delete(key));
      this.info.set(key, p);
    }
    return p;
  }

  private async groupChildren(n: Extract<Node, { kind: 'group' }>): Promise<Node[]> {
    let info: TkInfo;
    try {
      info = await this.getInfo(n.interp, n.path);
    } catch (err) {
      return [{ kind: 'detail', label: 'Error', value: err instanceof Error ? err.message : String(err) }];
    }
    const detail = (label: string, value: string): Node => ({ kind: 'detail', label, value });
    switch (n.group) {
      case 'options':
        return info.options.map((option) => ({ kind: 'option', interp: n.interp, path: n.path, option }));
      case 'layout':
        return [
          detail('class', info.class),
          detail('screen', `${info.width}x${info.height}+${info.x}+${info.y}`),
          detail('mapped', info.viewable ? 'yes, viewable' : info.mapped ? 'yes, but a parent is not' : 'no'),
          ...(info.state ? [detail('ttk state', info.state)] : []),
          detail('manager', info.manager || '(none)'),
          ...info.managerInfo.map((m) => detail(m.name, m.value)),
        ];
      case 'bindings':
        return [
          detail('bindtags', info.bindtags),
          ...info.bindings.map((b) => detail(b.event, b.script)),
        ];
    }
  }

  /** Draws a frame around the widget in the running application. */
  async highlight(interp: string, path: string, quiet = false): Promise<void> {
    const session = this.session ?? this.activeSession();
    if (!session) {
      return;
    }
    try {
      const r = await session.customRequest('tkHighlight', { interp, path }) as { shown: boolean; pending: boolean };
      if (!quiet && !r.shown && !r.pending) {
        void vscode.window.showInformationMessage(`${path} is not on screen (not mapped).`);
      } else if (r.pending) {
        vscode.window.setStatusBarMessage(`Tk Inspector: ${path} will be highlighted when the program resumes.`, 4000);
      }
    } catch (err) {
      if (!quiet) {
        void vscode.window.showWarningMessage(`Tk Inspector: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** Changes a widget option (`configure`), then shows its new value. */
  async editOption(n: Node): Promise<void> {
    if (n?.kind !== 'option' || !this.session) {
      return;
    }
    const value = await vscode.window.showInputBox({
      title: `${n.path} configure ${n.option.name}`,
      value: n.option.value,
      prompt: `Default: ${n.option.default === '' ? '""' : n.option.default}`,
    });
    if (value === undefined) {
      return;
    }
    try {
      const r = await this.session.customRequest('tkConfigure', { interp: n.interp, path: n.path, option: n.option.name, value }) as { value: string };
      n.option.value = r.value;
      this.info.delete(`${n.interp}\u0000${n.path}`);
      this.changed.fire(n);
    } catch (err) {
      void vscode.window.showErrorMessage(`${n.path} configure ${n.option.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.changed.dispose();
  }
}

export function registerTkInspector(context: vscode.ExtensionContext): TkInspector {
  const inspector = new TkInspector();
  const widgetOf = (n?: Node): Extract<Node, { kind: 'widget' }> | undefined => {
    const target = n ?? inspector.view.selection[0];
    return target?.kind === 'widget' ? target : undefined;
  };
  context.subscriptions.push(
    inspector,
    vscode.commands.registerCommand('tcl.tkInspector.refresh', () => inspector.refresh()),
    vscode.commands.registerCommand('tcl.tkInspector.highlight', (n?: Node) => {
      const w = widgetOf(n);
      return w ? inspector.highlight(w.interp, w.widget.path) : undefined;
    }),
    vscode.commands.registerCommand('tcl.tkInspector.copyPath', (n?: Node) => {
      const w = widgetOf(n);
      return w ? vscode.env.clipboard.writeText(w.widget.path) : undefined;
    }),
    vscode.commands.registerCommand('tcl.tkInspector.editOption', (n: Node) => inspector.editOption(n)),
  );
  return inspector;
}
