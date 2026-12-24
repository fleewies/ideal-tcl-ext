// VS Code side of the Tcl language server: starts lsp/server.tcl with the
// configured tclsh, keeps it in sync with the open documents and maps the
// LSP answers to VS Code providers.
//
// The client is deliberately small (no vscode-languageclient dependency):
// the server only uses full document sync and a handful of requests.
import * as path from 'path';
import * as vscode from 'vscode';
import { getInterpreter } from '../run';
import { LspConnection } from './connection';

const SELECTOR: vscode.DocumentSelector = [
  { language: 'tcl', scheme: 'file' },
  { language: 'tcl', scheme: 'untitled' },
];

// ---------------------------------------------------------------- LSP types

interface LspPosition { line: number; character: number }
interface LspRange { start: LspPosition; end: LspPosition }
interface LspLocation { uri: string; range: LspRange }
interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}
interface LspSymbolInformation { name: string; kind: number; location: LspLocation; containerName?: string }
interface LspDiagnostic { range: LspRange; severity?: number; message: string; source?: string; code?: string }
interface LspTextEdit { range: LspRange; newText: string }
interface LspCodeAction {
  title: string;
  kind: string;
  diagnostics?: LspDiagnostic[];
  isPreferred?: boolean;
  edit: { changes: Record<string, LspTextEdit[]> };
}
interface LspSignatureHelp {
  signatures: Array<{ label: string; parameters: Array<{ label: [number, number] }> }>;
  activeSignature: number;
  activeParameter: number;
}
interface LspHierarchyItem {
  name: string; kind: number; detail?: string; uri: string; range: LspRange; selectionRange: LspRange;
}
interface LspMarkup { kind: string; value: string }
interface LspCompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: LspMarkup;
  textEdit?: { range: LspRange; newText: string };
  filterText?: string;
}

const toPosition = (p: LspPosition): vscode.Position => new vscode.Position(p.line, p.character);
const toRange = (r: LspRange): vscode.Range => new vscode.Range(toPosition(r.start), toPosition(r.end));
const toLocation = (l: LspLocation): vscode.Location => new vscode.Location(vscode.Uri.parse(l.uri), toRange(l.range));
const toHierarchyItem = (i: LspHierarchyItem): vscode.CallHierarchyItem =>
  new vscode.CallHierarchyItem(toSymbolKind(i.kind), i.name, i.detail ?? '', vscode.Uri.parse(i.uri), toRange(i.range), toRange(i.selectionRange));
/** The server finds the definition again from the uri and the start of the selection. */
const fromHierarchyItem = (i: vscode.CallHierarchyItem | vscode.TypeHierarchyItem): LspHierarchyItem => ({
  name: i.name, kind: i.kind + 1, detail: i.detail, uri: i.uri.toString(),
  range: { start: fromPosition(i.range.start), end: fromPosition(i.range.end) },
  selectionRange: { start: fromPosition(i.selectionRange.start), end: fromPosition(i.selectionRange.end) },
});
const fromPosition = (p: vscode.Position): LspPosition => ({ line: p.line, character: p.character });
const fromRange = (r: vscode.Range): LspRange => ({ start: fromPosition(r.start), end: fromPosition(r.end) });

/** LSP SymbolKind and CompletionItemKind are the VS Code enums plus one. */
const toSymbolKind = (k: number): vscode.SymbolKind => Math.max(0, k - 1) as vscode.SymbolKind;
const toCompletionKind = (k: number | undefined): vscode.CompletionItemKind =>
  (k ? k - 1 : vscode.CompletionItemKind.Text) as vscode.CompletionItemKind;

function toDocumentSymbol(s: LspDocumentSymbol): vscode.DocumentSymbol {
  const sym = new vscode.DocumentSymbol(s.name || '?', s.detail ?? '', toSymbolKind(s.kind), toRange(s.range), toRange(s.selectionRange));
  sym.children = (s.children ?? []).map(toDocumentSymbol);
  return sym;
}

function toDiagnostic(d: LspDiagnostic): vscode.Diagnostic {
  const severity = [vscode.DiagnosticSeverity.Error, vscode.DiagnosticSeverity.Error, vscode.DiagnosticSeverity.Warning,
    vscode.DiagnosticSeverity.Information, vscode.DiagnosticSeverity.Hint][d.severity ?? 1];
  const diag = new vscode.Diagnostic(toRange(d.range), d.message, severity);
  diag.source = d.source ?? 'tcl';
  diag.code = d.code;
  return diag;
}

/** The server finds the quick fixes of a diagnostic from its code, range and message. */
const fromDiagnostic = (d: vscode.Diagnostic): LspDiagnostic => ({
  range: fromRange(d.range), severity: d.severity + 1, message: d.message, source: d.source,
  code: typeof d.code === 'object' ? String(d.code.value) : d.code === undefined ? undefined : String(d.code),
});

function toCodeAction(a: LspCodeAction, diagnostics: readonly vscode.Diagnostic[]): vscode.CodeAction {
  const action = new vscode.CodeAction(a.title, vscode.CodeActionKind.Empty.append(a.kind));
  action.edit = new vscode.WorkspaceEdit();
  for (const [uri, edits] of Object.entries(a.edit.changes)) {
    action.edit.set(vscode.Uri.parse(uri), edits.map((e) => new vscode.TextEdit(toRange(e.range), e.newText)));
  }
  action.isPreferred = a.isPreferred;
  // VS Code's own diagnostic objects, so that it links the fix to the problem
  action.diagnostics = diagnostics.filter((d) => a.diagnostics?.some((f) =>
    f.code === d.code && f.message === d.message && toRange(f.range).isEqual(d.range)));
  return action;
}

export interface ServerSettings {
  unknownCommands: boolean;
  argumentCount: boolean;
  ignoredCommands: string[];
  maxFiles: number;
  packagesIntrospect: boolean | 'installed';
  packagesAutoPath: string[];
  /** Folder of the package signature cache (the extension's global storage). */
  packagesCacheDir: string;
  tclshPath: string;
  wishPath: string;
  lintEnable: boolean;
  lintEngine: 'auto' | 'nagelfar' | 'builtin';
  nagelfarPath: string;
  lintDebounce: number;
  lintIgnore: string[];
  hoverManualVersion: string;
}

/** Set by activateLanguageServer: where the package analysis keeps its cache. */
let packagesCacheDir = '';

export function readSettings(): ServerSettings {
  const cfg = vscode.workspace.getConfiguration('tcl.languageServer');
  const pk = vscode.workspace.getConfiguration('tcl.packages');
  const lint = vscode.workspace.getConfiguration('tcl.lint');
  return {
    unknownCommands: cfg.get<boolean>('diagnostics.unknownCommands', true),
    argumentCount: cfg.get<boolean>('diagnostics.argumentCount', true),
    ignoredCommands: cfg.get<string[]>('ignoredCommands', []),
    maxFiles: cfg.get<number>('maxFiles', 5000),
    packagesIntrospect: pk.get<boolean | 'installed'>('introspect', 'installed'),
    packagesAutoPath: pk.get<string[]>('autoPath', []),
    packagesCacheDir,
    tclshPath: getInterpreter('tclsh') ?? '',
    wishPath: getInterpreter('wish') ?? '',
    lintEnable: lint.get<boolean>('enable', true),
    lintEngine: lint.get<'auto' | 'nagelfar' | 'builtin'>('engine', 'auto'),
    nagelfarPath: lint.get<string>('nagelfarPath', ''),
    lintDebounce: lint.get<number>('debounce', 500),
    lintIgnore: lint.get<string[]>('ignore', []),
    hoverManualVersion: vscode.workspace.getConfiguration('tcl.hover').get<string>('manualVersion', '8.6'),
  };
}

// ---------------------------------------------------------------- client

export class TclLanguageClient implements vscode.Disposable {
  private conn?: LspConnection;
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('tcl');
  private readonly output: vscode.OutputChannel;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly synced = new Set<string>();
  private readonly pending = new Map<string, { doc: vscode.TextDocument; timer: NodeJS.Timeout }>();
  private ready?: Promise<void>;
  private restarts = 0;
  private stopping = false;
  private indexedResolve?: () => void;
  /** Resolves once the server has indexed the workspace (used by tests). */
  indexed: Promise<void> = new Promise((r) => (this.indexedResolve = r));

  constructor(private readonly serverPath: string) {
    this.output = vscode.window.createOutputChannel('Tcl Language Server');
    this.registerProviders();
    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((d) => this.didOpen(d)),
      vscode.workspace.onDidChangeTextDocument((e) => this.didChange(e)),
      vscode.workspace.onDidCloseTextDocument((d) => this.didClose(d)),
      vscode.workspace.onDidSaveTextDocument((d) => this.didSave(d)),
      vscode.workspace.onDidChangeConfiguration((e) => this.onConfig(e)),
    );
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.{tcl,tk,tm,itcl,itk}');
    const changed = (type: number) => (uri: vscode.Uri) =>
      this.conn?.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uri.toString(), type }] });
    this.disposables.push(
      watcher,
      watcher.onDidCreate(changed(1)),
      watcher.onDidChange(changed(2)),
      watcher.onDidDelete(changed(3)),
    );
  }

  /** Starts the server; resolves when it is initialized (or failed to start). */
  start(): Promise<void> {
    this.ready = this.doStart();
    return this.ready;
  }

  private async doStart(): Promise<void> {
    const tclsh = getInterpreter('tclsh');
    if (!tclsh) {
      this.output.appendLine('tclsh not found: the language server is disabled. Set tcl.tclshPath.');
      return;
    }
    const conn = new LspConnection();
    this.conn = conn;
    this.synced.clear();
    conn.on('stderr', (text: string) => this.output.append(text));
    conn.on('notification', (method: string, params: unknown) => this.onNotification(method, params));
    conn.on('exit', (code: number) => this.onExit(conn, code));
    this.output.appendLine(`Starting ${tclsh} ${this.serverPath}`);
    conn.start({ interpreter: tclsh, serverPath: this.serverPath, cwd: path.dirname(this.serverPath) });
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({ uri: f.uri.toString(), name: f.name }));
    try {
      await conn.request('initialize', {
        processId: process.pid,
        rootUri: folders[0]?.uri ?? null,
        workspaceFolders: folders,
        capabilities: {},
        initializationOptions: readSettings(),
      });
      conn.notify('initialized', {});
      for (const doc of vscode.workspace.textDocuments) {
        this.didOpen(doc);
      }
    } catch (err) {
      this.output.appendLine(`initialize failed: ${String(err)}`);
    }
  }

  async restart(): Promise<void> {
    this.restarts = 0;
    await this.stop();
    this.indexed = new Promise((r) => (this.indexedResolve = r));
    if (vscode.workspace.getConfiguration('tcl.languageServer').get<boolean>('enabled', true)) {
      await this.start();
    }
  }

  async stop(): Promise<void> {
    const conn = this.conn;
    this.conn = undefined;
    if (conn) {
      this.stopping = true;
      try {
        await conn.stop();
      } finally {
        this.stopping = false;
      }
    }
    this.diagnostics.clear();
  }

  /** The package signature database (see docs/specs/package-analysis.md). */
  async packageIndex(): Promise<unknown> {
    await this.ready;
    return this.conn?.request('tcl/packages', {}, 10000);
  }

  /** Forgets the cached signatures and analyzes the required packages again. */
  async refreshPackageIndex(): Promise<void> {
    await this.ready;
    await this.conn?.request('tcl/packages/refresh', {}, 10000);
  }

  private onExit(conn: LspConnection, code: number): void {
    if (conn !== this.conn || this.stopping) {
      return;
    }
    this.output.appendLine(`Tcl language server exited (${code}).`);
    this.conn = undefined;
    if (this.restarts < 3) {
      this.restarts++;
      void this.start();
    } else {
      void vscode.window.showWarningMessage('The Tcl language server stopped repeatedly. See the "Tcl Language Server" output.');
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method === 'textDocument/publishDiagnostics') {
      const p = params as { uri: string; diagnostics: LspDiagnostic[] };
      this.diagnostics.set(vscode.Uri.parse(p.uri), p.diagnostics.map(toDiagnostic));
    } else if (method === 'tcl/indexed') {
      this.indexedResolve?.();
    }
  }

  private onConfig(e: vscode.ConfigurationChangeEvent): void {
    if (e.affectsConfiguration('tcl.tclshPath') || e.affectsConfiguration('tcl.languageServer.enabled')) {
      void this.restart();
    } else if (e.affectsConfiguration('tcl.languageServer') || e.affectsConfiguration('tcl.lint') || e.affectsConfiguration('tcl.packages') || e.affectsConfiguration('tcl.hover')
      || e.affectsConfiguration('tcl.wishPath')) {
      this.conn?.notify('workspace/didChangeConfiguration', { settings: readSettings() });
    }
  }

  private isTcl(doc: vscode.TextDocument): boolean {
    return doc.languageId === 'tcl' && (doc.uri.scheme === 'file' || doc.uri.scheme === 'untitled');
  }

  private didOpen(doc: vscode.TextDocument): void {
    const uri = doc.uri.toString();
    if (!this.isTcl(doc) || !this.conn || this.synced.has(uri)) {
      return;
    }
    this.synced.add(uri);
    this.conn.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'tcl', version: doc.version, text: doc.getText() },
    });
  }

  private didSave(doc: vscode.TextDocument): void {
    if (this.isTcl(doc) && this.synced.has(doc.uri.toString())) {
      this.conn?.notify('textDocument/didSave', { textDocument: { uri: doc.uri.toString() } });
    }
  }

  private didChange(e: vscode.TextDocumentChangeEvent): void {
    const uri = e.document.uri.toString();
    if (!this.synced.has(uri) || e.contentChanges.length === 0) {
      return;
    }
    // Send the whole text once typing pauses instead of on every keystroke
    clearTimeout(this.pending.get(uri)?.timer);
    this.pending.set(uri, { doc: e.document, timer: setTimeout(() => this.flushChanges(), 100) });
  }

  private flushChanges(): void {
    for (const [uri, { doc, timer }] of this.pending) {
      clearTimeout(timer);
      this.conn?.notify('textDocument/didChange', {
        textDocument: { uri, version: doc.version },
        contentChanges: [{ text: doc.getText() }],
      });
    }
    this.pending.clear();
  }

  private didClose(doc: vscode.TextDocument): void {
    const uri = doc.uri.toString();
    clearTimeout(this.pending.get(uri)?.timer);
    this.pending.delete(uri);
    if (this.synced.delete(uri)) {
      this.conn?.notify('textDocument/didClose', { textDocument: { uri } });
      this.diagnostics.delete(doc.uri);
    }
  }

  private async send<T>(method: string, params: unknown): Promise<T | undefined> {
    await this.ready;
    if (!this.conn?.running) {
      return undefined;
    }
    this.flushChanges();
    try {
      return await this.conn.request<T>(method, params);
    } catch (err) {
      this.output.appendLine(`${method}: ${String(err)}`);
      return undefined;
    }
  }

  private docParams(doc: vscode.TextDocument, pos: vscode.Position): object {
    this.didOpen(doc);
    return { textDocument: { uri: doc.uri.toString() }, position: fromPosition(pos) };
  }

  private registerProviders(): void {
    this.disposables.push(
      vscode.languages.registerDocumentSymbolProvider(SELECTOR, {
        provideDocumentSymbols: async (doc) => {
          this.didOpen(doc);
          const r = await this.send<LspDocumentSymbol[]>('textDocument/documentSymbol', { textDocument: { uri: doc.uri.toString() } });
          return r?.map(toDocumentSymbol);
        },
      }),
      vscode.languages.registerWorkspaceSymbolProvider({
        provideWorkspaceSymbols: async (query) => {
          const r = await this.send<LspSymbolInformation[]>('workspace/symbol', { query });
          return r?.map((s) => new vscode.SymbolInformation(s.name, toSymbolKind(s.kind), s.containerName ?? '', toLocation(s.location)));
        },
      }),
      vscode.languages.registerDefinitionProvider(SELECTOR, {
        provideDefinition: async (doc, pos) => {
          const r = await this.send<LspLocation[] | null>('textDocument/definition', this.docParams(doc, pos));
          return r?.map(toLocation);
        },
      }),
      vscode.languages.registerReferenceProvider(SELECTOR, {
        provideReferences: async (doc, pos, ctx) => {
          const r = await this.send<LspLocation[] | null>('textDocument/references',
            { ...this.docParams(doc, pos), context: { includeDeclaration: ctx.includeDeclaration } });
          return r?.map(toLocation);
        },
      }),
      vscode.languages.registerHoverProvider(SELECTOR, {
        provideHover: async (doc, pos) => {
          const r = await this.send<{ contents: LspMarkup; range?: LspRange } | null>('textDocument/hover', this.docParams(doc, pos));
          if (!r) {
            return undefined;
          }
          return new vscode.Hover(new vscode.MarkdownString(r.contents.value), r.range ? toRange(r.range) : undefined);
        },
      }),
      vscode.languages.registerCallHierarchyProvider(SELECTOR, {
        prepareCallHierarchy: async (doc, pos) => {
          const r = await this.send<LspHierarchyItem[] | null>('textDocument/prepareCallHierarchy', this.docParams(doc, pos));
          return r?.map(toHierarchyItem);
        },
        provideCallHierarchyIncomingCalls: async (item) => {
          const r = await this.send<Array<{ from: LspHierarchyItem; fromRanges: LspRange[] }>>('callHierarchy/incomingCalls', { item: fromHierarchyItem(item) });
          return r?.map((c) => new vscode.CallHierarchyIncomingCall(toHierarchyItem(c.from), c.fromRanges.map(toRange)));
        },
        provideCallHierarchyOutgoingCalls: async (item) => {
          const r = await this.send<Array<{ to: LspHierarchyItem; fromRanges: LspRange[] }>>('callHierarchy/outgoingCalls', { item: fromHierarchyItem(item) });
          return r?.map((c) => new vscode.CallHierarchyOutgoingCall(toHierarchyItem(c.to), c.fromRanges.map(toRange)));
        },
      }),
      vscode.languages.registerTypeHierarchyProvider(SELECTOR, {
        prepareTypeHierarchy: async (doc, pos) => {
          const r = await this.send<LspHierarchyItem[] | null>('textDocument/prepareTypeHierarchy', this.docParams(doc, pos));
          return r?.map(toHierarchyItem);
        },
        provideTypeHierarchySupertypes: async (item) => {
          const r = await this.send<LspHierarchyItem[]>('typeHierarchy/supertypes', { item: fromHierarchyItem(item) });
          return r?.map(toHierarchyItem);
        },
        provideTypeHierarchySubtypes: async (item) => {
          const r = await this.send<LspHierarchyItem[]>('typeHierarchy/subtypes', { item: fromHierarchyItem(item) });
          return r?.map(toHierarchyItem);
        },
      }),
      vscode.languages.registerCompletionItemProvider(SELECTOR, {
        provideCompletionItems: async (doc, pos) => {
          const r = await this.send<{ isIncomplete: boolean; items: LspCompletionItem[] } | null>('textDocument/completion', this.docParams(doc, pos));
          if (!r) {
            return undefined;
          }
          const items = r.items.map((i) => {
            const item = new vscode.CompletionItem(i.label, toCompletionKind(i.kind));
            item.detail = i.detail;
            if (i.documentation?.value) {
              item.documentation = new vscode.MarkdownString(i.documentation.value);
            }
            if (i.textEdit) {
              item.range = toRange(i.textEdit.range);
              item.insertText = i.textEdit.newText;
            }
            item.filterText = i.filterText;
            return item;
          });
          return new vscode.CompletionList(items, r.isIncomplete);
        },
      }, '$', ':'),
      vscode.languages.registerCodeActionsProvider(SELECTOR, {
        provideCodeActions: async (doc, range, ctx) => {
          this.didOpen(doc);
          const r = await this.send<LspCodeAction[]>('textDocument/codeAction', {
            textDocument: { uri: doc.uri.toString() },
            range: fromRange(range),
            context: {
              diagnostics: ctx.diagnostics.filter((d) => d.code !== undefined).map(fromDiagnostic),
              ...(ctx.only ? { only: [ctx.only.value] } : {}),
            },
          });
          return r?.map((a) => toCodeAction(a, ctx.diagnostics));
        },
      }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Source] }),
      vscode.languages.registerSignatureHelpProvider(SELECTOR, {
        provideSignatureHelp: async (doc, pos) => {
          const r = await this.send<LspSignatureHelp | null>('textDocument/signatureHelp', this.docParams(doc, pos));
          if (!r?.signatures.length) {
            return undefined;
          }
          const help = new vscode.SignatureHelp();
          help.signatures = r.signatures.map((s) => {
            const sig = new vscode.SignatureInformation(s.label);
            sig.parameters = s.parameters.map((p) => new vscode.ParameterInformation(p.label));
            return sig;
          });
          help.activeSignature = r.activeSignature;
          help.activeParameter = r.activeParameter;
          return help;
        },
      }, { triggerCharacters: [' ', '-'], retriggerCharacters: [' '] }),
    );
  }

  dispose(): void {
    void this.stop();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.diagnostics.dispose();
    this.output.dispose();
  }
}

/** Registers the language client and the restart command. */
export function activateLanguageServer(context: vscode.ExtensionContext): TclLanguageClient | undefined {
  packagesCacheDir = path.join(context.globalStorageUri.fsPath, 'packages');
  const client = new TclLanguageClient(context.asAbsolutePath(path.join('lsp', 'server.tcl')));
  context.subscriptions.push(
    client,
    vscode.commands.registerCommand('tcl.restartLanguageServer', () => client.restart()),
    vscode.commands.registerCommand('tcl.showPackageIndex', async () => {
      const index = await client.packageIndex();
      const doc = await vscode.workspace.openTextDocument({
        language: 'json',
        content: JSON.stringify(index ?? { packages: [] }, null, 2),
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    vscode.commands.registerCommand('tcl.refreshPackageIndex', async () => {
      await client.refreshPackageIndex();
      void vscode.window.showInformationMessage('Tcl: the package index is being rebuilt. Run "Tcl: Show Package Index" to see it.');
    }),
  );
  if (vscode.workspace.getConfiguration('tcl.languageServer').get<boolean>('enabled', true)) {
    void client.start();
  }
  return client;
}
