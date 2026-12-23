// VS Code side of the SQLite query runner: commands, CodeLens, panel and stored values.
import * as path from 'path';
import * as vscode from 'vscode';
import { getInterpreter, reportMissingInterpreter } from '../run';
import {
  analyzeSql, buildSql, findQueries, SqlAnalysis, SqlQuery, SqlQuoting,
} from './extract';
import { pageHtml, PanelInit, PanelMessage, PANEL_VIEW_TYPE, panelTitle } from './panel';
import { ParamType, RunMode, RunParam, RunResult, runQuery } from './runner';

export { findQueries, runQuery };

export interface RunQueryOptions {
  params?: Record<string, string | null>;
  substitutions?: Record<string, string>;
  mode?: RunMode;
  explain?: boolean;
  database?: string;
}

const VALUES_KEY = 'tcl.sqlite.values';

interface StoredValue { value: string; type: ParamType }
interface StoredQuery {
  params: Record<string, StoredValue>;
  substitutions: Record<string, string>;
  mode: RunMode;
}
interface StoredValues {
  queries: Record<string, StoredQuery>;
  names: { params: Record<string, StoredValue>; substitutions: Record<string, string> };
}

/** The query a run or the panel works on. */
interface QueryContext {
  sql: string;
  quoting: SqlQuoting;
  analysis: SqlAnalysis;
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

class Store {
  constructor(private readonly state: vscode.Memento) {}

  private read(): StoredValues {
    const v = this.state.get<StoredValues>(VALUES_KEY);
    return {
      queries: v?.queries ?? {},
      names: { params: v?.names?.params ?? {}, substitutions: v?.names?.substitutions ?? {} },
    };
  }

  query(sql: string): StoredQuery | undefined {
    return this.read().queries[normalizeSql(sql)];
  }

  param(sql: string, name: string): StoredValue | undefined {
    const v = this.read();
    return v.queries[normalizeSql(sql)]?.params[name] ?? v.names.params[name];
  }

  substitution(sql: string, text: string): string | undefined {
    const v = this.read();
    return v.queries[normalizeSql(sql)]?.substitutions[text] ?? v.names.substitutions[text];
  }

  async save(sql: string, params: RunParam[], substitutions: Record<string, string>, mode: RunMode): Promise<void> {
    const v = this.read();
    const q: StoredQuery = { params: {}, substitutions: { ...substitutions }, mode };
    for (const p of params) {
      q.params[p.name] = { value: p.value, type: p.type };
      v.names.params[p.name] = { value: p.value, type: p.type };
    }
    Object.assign(v.names.substitutions, substitutions);
    v.queries[normalizeSql(sql)] = q;
    await this.state.update(VALUES_KEY, v);
  }
}

function sqliteConfig(uri?: vscode.Uri): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('tcl.sqlite', uri);
}

function firstFolder(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** Database path from a setting/option value: `${workspaceFolder}` and relative paths. */
function resolveDatabase(value: string): string {
  const folder = firstFolder();
  let v = value.trim();
  if (!v) {
    return '';
  }
  if (folder) {
    v = v.replace(/\$\{workspaceFolder\}/g, folder);
  }
  return path.isAbsolute(v) || !folder ? v : path.resolve(folder, v);
}

/** Workspace state, for the database picked when the setting could not be written. */
let pickedState: vscode.Memento | undefined;
const PICKED_KEY = 'tcl.sqlite.pickedDatabase';

function configuredDatabase(uri?: vscode.Uri): string {
  return resolveDatabase(sqliteConfig(uri).get<string>('database', '') || pickedState?.get<string>(PICKED_KEY, '') || '');
}

async function selectDatabase(): Promise<string | undefined> {
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false,
    openLabel: 'Select',
    title: 'Select SQLite Database',
    filters: { SQLite: ['db', 'sqlite', 'sqlite3', 'db3'], 'All files': ['*'] },
  });
  if (!picked || picked.length === 0) {
    return undefined;
  }
  const file = picked[0].fsPath;
  const target = vscode.workspace.workspaceFolders?.length
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  try {
    await sqliteConfig().update('database', file, target);
    await pickedState?.update(PICKED_KEY, undefined);
  } catch (err) {
    // VS Code refuses to write a setting it does not know yet, for example
    // just after the extension was installed or updated without a window
    // reload. The database is still used, from the workspace state.
    await pickedState?.update(PICKED_KEY, file);
    void vscode.window.showWarningMessage(
      `The database is used for this workspace, but "tcl.sqlite.database" could not be saved (${err instanceof Error ? err.message : String(err)}). Reload the window to save it in the settings.`,
      'Reload Window',
    ).then((choice) => {
      if (choice === 'Reload Window') {
        void vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    });
  }
  return file;
}

function contextOf(sql: string, quoting: SqlQuoting): QueryContext {
  return { sql, quoting, analysis: analyzeSql(sql, quoting) };
}

function containsOffset(doc: vscode.TextDocument, q: SqlQuery, offset: number): boolean {
  if (offset >= q.start && offset <= q.sqlEnd) {
    return true;
  }
  return q.viaVariable !== undefined && doc.positionAt(offset).line === doc.positionAt(q.start).line;
}

function queryAt(doc: vscode.TextDocument, offset: number): SqlQuery | undefined {
  const hits = findQueries(doc.getText()).filter((q) => containsOffset(doc, q, offset));
  return hits[hits.length - 1];
}

class SqlController {
  private panel: vscode.WebviewPanel | undefined;
  private ctx: QueryContext | undefined;
  private database = '';

  constructor(private readonly store: Store) {}

  // ---- values

  /** Values for the panel: stored values, else defaults. */
  private initialValues(ctx: QueryContext): { params: RunParam[]; substitutions: Record<string, string>; mode: RunMode } {
    const params = ctx.analysis.params.map((p): RunParam => {
      const s = this.store.param(ctx.sql, p.name);
      return { name: p.name, value: s?.value ?? '', type: s?.type ?? 'auto' };
    });
    const substitutions: Record<string, string> = {};
    for (const s of ctx.analysis.substitutions) {
      substitutions[s.text] = this.store.substitution(ctx.sql, s.text) ?? '';
    }
    return { params, substitutions, mode: this.store.query(ctx.sql)?.mode ?? 'readonly' };
  }

  private optionValues(ctx: QueryContext, options: RunQueryOptions): { params: RunParam[]; substitutions: Record<string, string> } {
    const params = ctx.analysis.params.map((p): RunParam => {
      if (options.params && p.name in options.params) {
        const v = options.params[p.name];
        return v === null ? { name: p.name, value: '', type: 'null' } : { name: p.name, value: v, type: 'auto' };
      }
      const s = this.store.param(ctx.sql, p.name);
      return s ? { name: p.name, ...s } : { name: p.name, value: '', type: 'null' };
    });
    const substitutions: Record<string, string> = {};
    for (const s of ctx.analysis.substitutions) {
      substitutions[s.text] = options.substitutions?.[s.text] ?? this.store.substitution(ctx.sql, s.text) ?? '';
    }
    return { params, substitutions };
  }

  // ---- panel

  private paramLabel(ctx: QueryContext, name: string): string {
    const p = ctx.analysis.params.find((x) => x.name === name);
    return (p?.prefixes ?? [':']).map((x) => `${x}${name}`).join(' ');
  }

  private showPanel(ctx: QueryContext, values: { params: RunParam[]; substitutions: Record<string, string>; mode: RunMode },
    message?: string, result?: RunResult): void {
    this.ctx = ctx;
    if (this.panel) {
      this.panel.reveal(undefined, true);
    } else {
      const panel = vscode.window.createWebviewPanel(
        PANEL_VIEW_TYPE, panelTitle(ctx.sql), { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, retainContextWhenHidden: true },
      );
      panel.onDidDispose(() => { this.panel = undefined; this.ctx = undefined; });
      panel.webview.onDidReceiveMessage((m: PanelMessage) => void this.onMessage(m));
      this.panel = panel;
    }
    this.panel.title = panelTitle(ctx.sql);
    const init: PanelInit = {
      database: this.database,
      message,
      params: values.params.map((p) => ({ name: p.name, label: this.paramLabel(ctx, p.name), type: p.type, value: p.value })),
      subs: ctx.analysis.substitutions.map((s) => ({ text: s.text, value: values.substitutions[s.text] ?? '' })),
      mode: values.mode,
      sql: buildSql(ctx.sql, ctx.quoting, values.substitutions),
      result,
    };
    this.panel.webview.html = pageHtml(init, this.panel.webview.cspSource);
  }

  private post(message: unknown): void {
    void this.panel?.webview.postMessage(message);
  }

  private async onMessage(m: PanelMessage): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    if (m.type === 'preview') {
      this.post({ type: 'sql', sql: buildSql(ctx.sql, ctx.quoting, m.substitutions) });
    } else if (m.type === 'changeDatabase') {
      const file = await selectDatabase();
      if (file) {
        this.database = file;
        this.post({ type: 'database', database: file });
      }
    } else if (m.type === 'run') {
      if (m.mode === 'commit') {
        const answer = await vscode.window.showWarningMessage(
          `Apply the changes of this query to ${path.basename(this.database || 'the database')}?`,
          { modal: true }, 'Apply');
        if (answer !== 'Apply') {
          return;
        }
      }
      if (!this.database) {
        const file = configuredDatabase() || await selectDatabase();
        if (!file) {
          this.post({ type: 'database', database: '', message: 'A database is needed to run the query.' });
          return;
        }
        this.database = file;
        this.post({ type: 'database', database: file });
      }
      await this.execute(ctx, this.database, m.params, m.substitutions, m.mode, m.explain);
    }
  }

  // ---- running

  private async execute(ctx: QueryContext, database: string, params: RunParam[],
    substitutions: Record<string, string>, mode: RunMode, explain: boolean): Promise<RunResult> {
    let result: RunResult;
    let maxRows = 500;
    let hint: string | undefined;
    const tclsh = getInterpreter('tclsh');
    if (!tclsh) {
      await reportMissingInterpreter('tclsh');
      result = { ok: false, error: 'tclsh (Tcl/Tk 8.6) was not found. Set "tcl.tclshPath".' };
    } else {
      const cfg = sqliteConfig();
      maxRows = cfg.get<number>('maxRows', 500);
      this.post({ type: 'running' });
      result = await runQuery(tclsh, {
        database,
        sql: buildSql(ctx.sql, ctx.quoting, substitutions),
        params,
        mode,
        explain,
        maxRows,
      }, { timeoutMs: cfg.get<number>('timeout', 30) * 1000 });
      await this.store.save(ctx.sql, params, substitutions, mode);
      if (!result.ok && mode === 'readonly' && result.error.includes('readonly database')) {
        hint = 'The query writes to the database. Use "Run and roll back" to try it without keeping the changes, or "Apply changes" to keep them.';
      }
    }
    this.post({ type: 'result', result, maxRows, hint });
    return result;
  }

  // ---- command

  async runQueryCommand(uri?: vscode.Uri, offset?: number, options?: RunQueryOptions): Promise<RunResult | undefined> {
    let ctx: QueryContext | undefined;
    let docUri = uri;
    if (uri && offset !== undefined) {
      let doc: vscode.TextDocument;
      try {
        doc = await vscode.workspace.openTextDocument(uri);
      } catch {
        void vscode.window.showWarningMessage(`Cannot open ${uri.fsPath}.`);
        return undefined;
      }
      const q = queryAt(doc, offset);
      if (!q) {
        void vscode.window.showInformationMessage('No SQLite query at the cursor.');
        return undefined;
      }
      ctx = contextOf(q.sql, q.quoting);
    } else {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('No SQLite query at the cursor.');
        return undefined;
      }
      docUri = editor.document.uri;
      if (!editor.selection.isEmpty) {
        ctx = contextOf(editor.document.getText(editor.selection), 'braced');
      } else {
        const q = queryAt(editor.document, editor.document.offsetAt(editor.selection.active));
        if (q) {
          ctx = contextOf(q.sql, q.quoting);
        }
      }
      if (!ctx) {
        void vscode.window.showInformationMessage('No SQLite query at the cursor.');
        return undefined;
      }
    }

    const values = options ? this.optionValues(ctx, options) : this.initialValues(ctx);
    const mode = options?.mode ?? (options ? 'readonly' : this.initialValues(ctx).mode);

    let database = options?.database ? resolveDatabase(options.database) : configuredDatabase(docUri);
    if (!database) {
      database = (await vscode.commands.executeCommand<string | undefined>('tcl.sqlite.selectDatabase')) ?? '';
    }
    this.database = database;
    if (!database) {
      this.showPanel(ctx, { ...values, mode }, 'A database is needed to run the query. Use "Change..." or the "Select SQLite Database..." command.');
      return undefined;
    }

    if (options) {
      this.showPanel(ctx, { ...values, mode });
      return this.execute(ctx, database, values.params, values.substitutions, mode, options.explain === true);
    }
    this.showPanel(ctx, { ...values, mode: mode });
    if (ctx.analysis.params.length === 0 && ctx.analysis.substitutions.length === 0) {
      return this.execute(ctx, database, [], {}, 'readonly', false);
    }
    return undefined;
  }
}

class SqlCodeLensProvider implements vscode.CodeLensProvider {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;

  refresh(): void {
    this.changed.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!sqliteConfig(document.uri).get<boolean>('codeLens', true)) {
      return [];
    }
    return findQueries(document.getText()).map((q) => {
      const pos = document.positionAt(q.start);
      return new vscode.CodeLens(new vscode.Range(pos, pos), {
        title: '$(play) Run SQL',
        command: 'tcl.sqlite.runQuery',
        arguments: [document.uri, q.start],
      });
    });
  }
}

export function registerSqlite(context: vscode.ExtensionContext): { findQueries: typeof findQueries; runQuery: typeof runQuery } {
  pickedState = context.workspaceState;
  const controller = new SqlController(new Store(context.workspaceState));
  const lenses = new SqlCodeLensProvider();
  context.subscriptions.push(
    vscode.commands.registerCommand('tcl.sqlite.selectDatabase', selectDatabase),
    vscode.commands.registerCommand('tcl.sqlite.runQuery',
      (uri?: vscode.Uri, offset?: number, options?: RunQueryOptions) => controller.runQueryCommand(uri, offset, options)),
    vscode.languages.registerCodeLensProvider({ language: 'tcl' }, lenses),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('tcl.sqlite.codeLens')) {
        lenses.refresh();
      }
    }),
  );
  return { findQueries, runQuery };
}
