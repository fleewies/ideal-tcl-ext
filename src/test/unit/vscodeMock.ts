// A minimal in-memory `vscode` module so that src/tcltest/controller.ts can be tested with mocha and a real
// tclsh, without a VS Code host. It implements only what the controller uses, with the same semantics for the
// parts that matter here (test items, runs, workspace events, debug sessions).
import * as fs from 'fs';
import Module = require('module');
import * as path from 'path';
import { globToRegExp } from '../../tcltest/parse';

type Listener<T> = (e: T) => unknown;

export class Emitter<T> {
  private listeners = new Set<Listener<T>>();
  readonly event = (l: Listener<T>): { dispose(): void } => {
    this.listeners.add(l);
    return { dispose: () => this.listeners.delete(l) };
  };
  fire(e: T): void {
    [...this.listeners].forEach((l) => l(e));
  }
  get count(): number {
    return this.listeners.size;
  }
}

export class Uri {
  private constructor(readonly scheme: string, readonly fsPath: string) {}
  static file(p: string): Uri {
    return new Uri('file', path.resolve(p));
  }
  static parse(s: string): Uri {
    return new Uri('file', decodeURIComponent(s.replace(/^file:\/\//, '')));
  }
  toString(): string {
    return `file://${encodeURI(this.fsPath)}`;
  }
}

export class Position {
  constructor(readonly line: number, readonly character: number) {}
}
export class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(sl: number, sc: number, el: number, ec: number) {
    this.start = new Position(sl, sc);
    this.end = new Position(el, ec);
  }
}
export class Location {
  constructor(readonly uri: Uri, readonly range: Position | Range) {}
}
export class RelativePattern {
  constructor(readonly base: { uri: Uri }, readonly pattern: string) {}
}
export class TestMessage {
  expectedOutput?: string;
  actualOutput?: string;
  location?: Location;
  constructor(readonly message: string) {}
}
export class TestRunRequest {
  constructor(readonly include?: TestItem[], readonly exclude?: TestItem[], readonly profile?: unknown) {}
}
export const TestRunProfileKind = { Run: 1, Debug: 2, Coverage: 3 };
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
export class CancellationTokenSource {
  private emitter = new Emitter<void>();
  readonly token = {
    isCancellationRequested: false,
    onCancellationRequested: this.emitter.event,
  };
  cancel(): void {
    if (!this.token.isCancellationRequested) {
      this.token.isCancellationRequested = true;
      this.emitter.fire();
    }
  }
}

// ------------------------------------------------------------------ Test API

export class TestItemCollection {
  private map = new Map<string, TestItem>();
  constructor(private readonly parent?: TestItem) {}
  get size(): number {
    return this.map.size;
  }
  add(item: TestItem): void {
    item.parent = this.parent;
    this.map.set(item.id, item);
  }
  replace(items: readonly TestItem[]): void {
    this.map.clear();
    items.forEach((i) => this.add(i));
  }
  delete(id: string): void {
    this.map.delete(id);
  }
  get(id: string): TestItem | undefined {
    return this.map.get(id);
  }
  forEach(cb: (item: TestItem) => void): void {
    [...this.map.values()].forEach(cb);
  }
  get all(): TestItem[] {
    return [...this.map.values()];
  }
}

export class TestItem {
  readonly children: TestItemCollection;
  parent?: TestItem;
  range?: Range;
  canResolveChildren = false;
  constructor(readonly id: string, public label: string, readonly uri?: Uri) {
    this.children = new TestItemCollection(this);
  }
}

export type Status = 'enqueued' | 'started' | 'passed' | 'failed' | 'errored' | 'skipped';

export interface StatusEntry {
  status: Status;
  item: TestItem;
  message?: TestMessage;
}

export class RecordedRun {
  readonly entries: StatusEntry[] = [];
  readonly output: string[] = [];
  ended = false;
  constructor(readonly request: TestRunRequest) {}
  private rec(status: Status, item: TestItem, message?: TestMessage | readonly TestMessage[]): void {
    const m = Array.isArray(message) ? message[0] : (message as TestMessage | undefined);
    this.entries.push({ status, item, message: m });
  }
  enqueued(i: TestItem): void { this.rec('enqueued', i); }
  started(i: TestItem): void { this.rec('started', i); }
  passed(i: TestItem): void { this.rec('passed', i); }
  skipped(i: TestItem): void { this.rec('skipped', i); }
  failed(i: TestItem, m: TestMessage | readonly TestMessage[]): void { this.rec('failed', i, m); }
  errored(i: TestItem, m: TestMessage | readonly TestMessage[]): void { this.rec('errored', i, m); }
  appendOutput(text: string): void { this.output.push(text); }
  end(): void { this.ended = true; }

  /** Final status of each test label: the last terminal status recorded. */
  results(): Record<string, Status> {
    const out: Record<string, Status> = {};
    for (const e of this.entries) {
      if (e.status !== 'enqueued' && e.status !== 'started') {
        out[e.item.label] = e.status;
      }
    }
    return out;
  }
  entry(label: string, status: Status): StatusEntry | undefined {
    return this.entries.find((e) => e.item.label === label && e.status === status);
  }
  get text(): string {
    return this.output.join('');
  }
}

export class Profile {
  constructor(
    readonly label: string, readonly kind: number,
    readonly handler: (req: TestRunRequest, token: unknown) => Promise<void> | void, readonly isDefault: boolean,
  ) {}
}

export class MockController {
  readonly items = new TestItemCollection();
  readonly profiles: Profile[] = [];
  readonly runs: RecordedRun[] = [];
  resolveHandler?: (item: TestItem | undefined) => Promise<void> | void;
  refreshHandler?: () => Promise<void> | void;
  disposed = false;
  constructor(readonly id: string, readonly label: string) {}
  createTestItem(id: string, label: string, uri?: Uri): TestItem {
    return new TestItem(id, label, uri);
  }
  createRunProfile(label: string, kind: number, handler: Profile['handler'], isDefault = false): Profile {
    const p = new Profile(label, kind, handler, isDefault);
    this.profiles.push(p);
    return p;
  }
  createTestRun(request: TestRunRequest): RecordedRun {
    const run = new RecordedRun(request);
    this.runs.push(run);
    return run;
  }
  dispose(): void {
    this.disposed = true;
  }
  profile(kind: number): Profile {
    const p = this.profiles.find((x) => x.kind === kind);
    if (!p) {
      throw new Error(`no profile of kind ${kind}`);
    }
    return p;
  }
  /** Runs a request with the Run (or Debug) profile and returns the recorded run. */
  async run(include?: TestItem[], opts: { exclude?: TestItem[]; debug?: boolean; token?: unknown } = {}): Promise<RecordedRun> {
    const before = this.runs.length;
    const kind = opts.debug ? TestRunProfileKind.Debug : TestRunProfileKind.Run;
    const token = opts.token ?? new CancellationTokenSource().token;
    await this.profile(kind).handler(new TestRunRequest(include, opts.exclude), token);
    return this.runs[before];
  }
  /** Items of the tree, file items first: `[file, ...children]` by label. */
  file(label: string): TestItem {
    const f = this.items.all.find((i) => i.label === label);
    if (!f) {
      throw new Error(`no file item ${label}; have ${this.items.all.map((i) => i.label).join(', ')}`);
    }
    return f;
  }
  child(file: string, name: string): TestItem {
    const c = this.file(file).children.all.find((i) => i.label === name);
    if (!c) {
      throw new Error(`no test ${name} in ${file}`);
    }
    return c;
  }
}

// ----------------------------------------------------------------- Workspace

export class MockWatcher {
  readonly created = new Emitter<Uri>();
  readonly changed = new Emitter<Uri>();
  readonly deleted = new Emitter<Uri>();
  disposed = false;
  constructor(readonly pattern: RelativePattern) {}
  onDidCreate = this.created.event;
  onDidChange = this.changed.event;
  onDidDelete = this.deleted.event;
  dispose(): void {
    this.disposed = true;
  }
}

export interface MockDocument {
  uri: Uri;
  isDirty: boolean;
  text: string;
  saved: number;
  getText(): string;
  save(): Promise<boolean>;
}

export interface DebugCall {
  folder: unknown;
  config: Record<string, unknown>;
  options: unknown;
}

export interface DebugSession {
  id: string;
  configuration: Record<string, unknown>;
}

interface Tracker {
  onDidSendMessage?(m: unknown): void;
}

/** The state of the fake VS Code, reset by `install()`. */
export class MockState {
  settings: Record<string, unknown> = {};
  workspaceFolders: Array<{ uri: Uri; name: string; index: number }> | undefined = [];
  controllers: MockController[] = [];
  watchers: MockWatcher[] = [];
  textDocuments: MockDocument[] = [];
  errorMessages: string[] = [];
  /** When set, showErrorMessage never resolves (a notification nobody closes). */
  holdErrorMessages = false;
  readonly onDidChangeTextDocument = new Emitter<{ document: MockDocument }>();
  readonly onDidSaveTextDocument = new Emitter<MockDocument>();
  readonly onDidChangeWorkspaceFolders = new Emitter<unknown>();
  readonly onDidChangeConfiguration = new Emitter<{ affectsConfiguration(key: string): boolean }>();
  readonly onDidTerminateDebugSession = new Emitter<DebugSession>();
  trackerFactory?: { createDebugAdapterTracker(s: DebugSession): Tracker | undefined };
  debugCalls: DebugCall[] = [];
  stopped: DebugSession[] = [];
  /** Plays the part of the debug adapter for `startDebugging`; return false to refuse the session. */
  debugScript: (session: DebugSession, send: (m: unknown) => void, end: () => void) => Promise<boolean | void> | boolean | void =
    (_s, _send, end) => { end(); };
  private sessionCounter = 0;

  addDocument(file: string, text: string, dirty = false): MockDocument {
    const doc: MockDocument = {
      uri: Uri.file(file), isDirty: dirty, text, saved: 0,
      getText: () => doc.text,
      save: async () => { doc.saved++; doc.isDirty = false; fs.writeFileSync(file, doc.text); return true; },
    };
    this.textDocuments.push(doc);
    return doc;
  }

  changeSetting(key: string, value: unknown): void {
    this.settings[key] = value;
    const full = `tcl.${key}`;
    this.onDidChangeConfiguration.fire({ affectsConfiguration: (k) => full === k || full.startsWith(`${k}.`) });
  }

  async startDebugging(folder: unknown, config: Record<string, unknown>, options: unknown): Promise<boolean> {
    this.debugCalls.push({ folder, config, options });
    const session: DebugSession = { id: `s${++this.sessionCounter}`, configuration: config };
    const tracker = this.trackerFactory?.createDebugAdapterTracker(session);
    const send = (m: unknown): void => tracker?.onDidSendMessage?.(m);
    const end = (): void => this.onDidTerminateDebugSession.fire(session);
    const ok = await this.debugScript(session, send, end);
    return ok !== false;
  }
}

function listFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      listFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

export function buildVscode(state: MockState): Record<string, unknown> {
  const folderOf = (uri: Uri): { uri: Uri; name: string; index: number } | undefined =>
    state.workspaceFolders?.find((f) => uri.fsPath.startsWith(f.uri.fsPath + path.sep));
  return {
    Uri, Position, Range, Location, RelativePattern, TestMessage, TestRunRequest, TestRunProfileKind,
    ConfigurationTarget, CancellationTokenSource,
    tests: {
      createTestController(id: string, label: string): MockController {
        const c = new MockController(id, label);
        state.controllers.push(c);
        return c;
      },
    },
    workspace: {
      get workspaceFolders() { return state.workspaceFolders; },
      get textDocuments() { return state.textDocuments; },
      getConfiguration: () => ({
        get: (key: string, dflt?: unknown) => (key in state.settings ? state.settings[key] : dflt),
      }),
      getWorkspaceFolder: folderOf,
      async openTextDocument(uri: Uri) {
        const open = state.textDocuments.find((d) => d.uri.toString() === uri.toString());
        if (open) {
          return open;
        }
        return { getText: () => fs.readFileSync(uri.fsPath, 'utf8') };
      },
      async findFiles(pattern: RelativePattern, exclude?: string) {
        const base = pattern.base.uri.fsPath;
        const re = globToRegExp(pattern.pattern);
        const ex = exclude ? globToRegExp(exclude) : undefined;
        return listFiles(base)
          .map((f) => ({ f, rel: path.relative(base, f).split(path.sep).join('/') }))
          .filter(({ rel }) => re.test(rel) && !(ex && ex.test(rel)))
          .map(({ f }) => Uri.file(f));
      },
      createFileSystemWatcher(pattern: RelativePattern): MockWatcher {
        const w = new MockWatcher(pattern);
        state.watchers.push(w);
        return w;
      },
      onDidChangeTextDocument: state.onDidChangeTextDocument.event,
      onDidSaveTextDocument: state.onDidSaveTextDocument.event,
      onDidChangeWorkspaceFolders: state.onDidChangeWorkspaceFolders.event,
      onDidChangeConfiguration: state.onDidChangeConfiguration.event,
    },
    window: {
      async showErrorMessage(message: string) {
        state.errorMessages.push(message);
        if (state.holdErrorMessages) {
          return new Promise<undefined>(() => undefined);
        }
        return undefined;
      },
    },
    commands: { executeCommand: async () => undefined },
    debug: {
      registerDebugAdapterTrackerFactory(_type: string, factory: MockState['trackerFactory']) {
        state.trackerFactory = factory;
        return { dispose() { state.trackerFactory = undefined; } };
      },
      onDidTerminateDebugSession: state.onDidTerminateDebugSession.event,
      startDebugging: (folder: unknown, config: Record<string, unknown>, options: unknown) =>
        state.startDebugging(folder, config, options),
      async stopDebugging(session?: DebugSession) {
        if (session) {
          state.stopped.push(session);
          state.onDidTerminateDebugSession.fire(session);
        }
      },
    },
  };
}

/** Makes `require('vscode')` return the fake; call the returned function to restore the real loader. */
export function installVscode(state: MockState): () => void {
  const M = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const original = M._load;
  const fake = buildVscode(state);
  M._load = function (request: string, ...rest: unknown[]): unknown {
    return request === 'vscode' ? fake : original.call(this, request, ...rest);
  };
  return () => {
    M._load = original;
  };
}
