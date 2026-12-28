// Debug Adapter Protocol session for Tcl/Tk, hand-written (no runtime
// dependency) and free of `vscode` imports: the extension runs it inline
// (DebugAdapterInlineImplementation) and the unit tests drive it directly.
import type { DebugProtocol } from '@vscode/debugprotocol';
import * as fs from 'fs';
import * as path from 'path';
import { breakpointLine } from './breakpointLine';
import { AgentConnection, AgentEvent, tclQuote } from './agent';
import { InterpreterKind, resolveInterpreter } from '../interpreter';

/** The breakpoints, those on lines without a command moved to a line that has one. */
function onCodeLines(file: string, bps: DebugProtocol.SourceBreakpoint[]): DebugProtocol.SourceBreakpoint[] {
  let lines: string[];
  try {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  } catch {
    return bps;
  }
  return bps.map((b) => ({ ...b, line: breakpointLine(lines, b.line) }));
}

export interface TclLaunchArguments extends DebugProtocol.LaunchRequestArguments {
  program: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | null>;
  interpreter?: InterpreterKind;
  /** Full path of tclsh / wish; resolved by the extension from settings when omitted. */
  interpreterPath?: string;
  stopOnEntry?: boolean;
  /**
   * Code coverage run (see docs/specs/coverage.md): the program runs without stops
   * and, when it ends, the lines that ran are written to `coverageFile` as JSON.
   */
  coverage?: boolean;
  coverageFile?: string;
  /**
   * Debug only the program's own code (default): files outside userCodeFolders are
   * not traced, stepped into or checked for errors, unless they hold a breakpoint.
   */
  justMyCode?: boolean;
  /** Folders of the program's own code. Default: the program's folder and cwd. */
  userCodeFolders?: string[];
  /**
   * Where the program's stdin / stdout are: the Debug Console (default; text typed
   * there while the program runs goes to its stdin), or a VS Code terminal.
   */
  console?: 'internalConsole' | 'integratedTerminal' | 'externalTerminal';
  /**
   * Files not debugged (glob patterns, `*` matches across folders): they run
   * at full speed and are not stepped into, like library code.
   */
  skipFiles?: string[];
  /** How the main script is read (default utf-8). */
  sourceEncoding?: 'utf-8' | 'system';
}

/** Details of the error the program stopped on (stopped event of the agent). */
interface AgentException {
  message: string;
  errorCode: string;
  errorInfo: string;
  breakMode: DebugProtocol.ExceptionBreakMode;
}

/** Error filters shown in the Breakpoints view. */
export const EXCEPTION_FILTERS: DebugProtocol.ExceptionBreakpointsFilter[] = [
  {
    filter: 'uncaught',
    label: 'Uncaught Errors',
    description: 'Stop where an error is raised when no catch / try handles it (the script would end, or bgerror would report it).',
    default: true,
  },
  {
    filter: 'raised',
    label: 'All Errors',
    description: 'Stop on every error raised in your code, even when a catch / try handles it.',
    default: false,
  },
];

interface AgentFrame {
  name: string;
  /** Arguments of the call, short ("3 {a b} list(1000) …"). */
  args?: string;
  file: string;
  line: number;
  level: number;
  /** Namespace of the TclOO object of a method frame (its instance variables). */
  objns?: string;
}

/** A traceback line of program output and the place it names (agent's traceLinks). */
interface TraceLink {
  i: number;
  file: string;
  line: number;
}

/** A variable or a nested value; `kind` other than scalar can be expanded. */
interface AgentVar {
  name: string;
  value: string;
  kind: 'scalar' | 'array' | 'dict' | 'list';
  size: number;
}

type Scope = 'local' | 'global' | 'object';

type VarRef =
  | { kind: 'scope'; frameId: number; scope: Scope }
  /**
   * Variable `name`, then array keys / dict keys / list indices in `path`.
   * `expr`: Tcl reference to the value, usable in a command (`$d`,
   * `[dict get $d k]`). `range`: a group of the keys of a big dict or array.
   */
  | {
    kind: 'value'; frameId: number; scope: Scope; name: string; path: string[]; container: AgentVar['kind'];
    size: number; expr: string; range?: { start: number; count: number };
  };

/** Big dicts and arrays are shown by groups of this many keys. */
const KEY_GROUP = 1000;

const THREAD_ID = 1;
/** Tk Inspector: most widgets listed, and how long a request may wait. */
const TK_TREE_MAX = 5000;
const TK_REQUEST_WAIT_MS = 3000;
export const TK_BUSY = 'The program did not answer: it is busy outside Tk\'s event loop. Try again once it waits for events, or pause it.';
/** How long pause and setBreakpoints wait for the agent's answer (see atMost). */
const REQUEST_WAIT_MS = 1000;
/**
 * Stop / Restart: how long the agent may take to end the program before it is
 * killed. Longer once the program has opened a SQLite database: the agent rolls
 * back and closes the connections first, and a program in the middle of a long
 * SQL statement reads the request only when it ends. VS Code waits for
 * `terminate` (Stop, Restart), but gives up on `disconnect` after 2 s.
 */
const STOP_WAIT_MS = 1000;
const STOP_WAIT_SQLITE_MS = 5000;
const DISCONNECT_WAIT_MS = 1500;
/** After the agent's answer, time for the process to end by itself. */
const EXIT_WAIT_MS = 1000;

export class TclDebugSession {
  private seq = 1;
  private agent?: AgentConnection;
  private listeners: Array<(msg: DebugProtocol.ProtocolMessage) => void> = [];
  private breakpoints = new Map<string, DebugProtocol.SourceBreakpoint[]>();
  /** Text of the lines that hold a breakpoint, and ids of the breakpoints (see relocateBreakpoints). */
  private bpText = new Map<string, Map<number, string>>();
  private bpIds = new Map<string, number>();
  private nextBpId = 1;
  private dataBreakpoints: DebugProtocol.DataBreakpoint[] = [];
  private launchArgs?: TclLaunchArguments;
  private configured = false;
  private launched = false;
  private started = false;
  private frames: AgentFrame[] = [];
  private varRefs = new Map<number, VarRef>();
  private nextVarRef = 1;
  private terminatedSent = false;
  private exitCode?: number;
  private exceptionFilters: string[] = [];
  /** A coverage run: no breakpoints and no stops. */
  private get coverageRun(): boolean {
    return !!this.launchArgs?.coverage && !!this.launchArgs.coverageFile;
  }
  private exception?: AgentException;
  private stopped = false;
  private clientRunsInTerminal = false;
  private reverseSeq = new Map<number, (r: DebugProtocol.Response) => void>();
  private shuttingDown = false;
  /** The program has opened a SQLite database (see shutdown). */
  private sqlite = false;

  constructor(private readonly agentPath: string) {}

  onDidSendMessage(listener: (msg: DebugProtocol.ProtocolMessage) => void): { dispose(): void } {
    this.listeners.push(listener);
    return { dispose: () => { this.listeners = this.listeners.filter((l) => l !== listener); } };
  }

  private send(msg: Omit<DebugProtocol.ProtocolMessage, 'seq'> & Record<string, unknown>): void {
    const full = { ...msg, seq: this.seq++ } as DebugProtocol.ProtocolMessage;
    for (const l of this.listeners) {
      l(full);
    }
  }

  private sendEvent(event: string, body?: unknown): void {
    this.send({ type: 'event', event, body });
  }

  private respond(req: DebugProtocol.Request, body?: unknown): void {
    this.send({ type: 'response', request_seq: req.seq, success: true, command: req.command, body });
  }

  private fail(req: DebugProtocol.Request, message: string): void {
    this.send({
      type: 'response', request_seq: req.seq, success: false, command: req.command, message,
      body: { error: { id: 1, format: message, showUser: false } },
    });
  }

  private output(category: 'console' | 'stdout' | 'stderr', text: string): void {
    this.sendEvent('output', { category, output: text });
  }

  handleMessage(msg: DebugProtocol.ProtocolMessage): void {
    if (msg.type === 'response') {
      // Answer to a request of ours (runInTerminal).
      const r = msg as DebugProtocol.Response;
      const done = this.reverseSeq.get(r.request_seq);
      if (done) {
        this.reverseSeq.delete(r.request_seq);
        done(r);
      }
      return;
    }
    if (msg.type !== 'request') {
      return;
    }
    const req = msg as DebugProtocol.Request;
    this.dispatch(req).catch((err: unknown) => this.fail(req, err instanceof Error ? err.message : String(err)));
  }

  private async dispatch(req: DebugProtocol.Request): Promise<void> {
    const a = req.arguments ?? {};
    switch (req.command) {
      case 'initialize':
        this.clientRunsInTerminal = !!(a as DebugProtocol.InitializeRequestArguments).supportsRunInTerminalRequest;
        this.respond(req, {
          supportsConfigurationDoneRequest: true,
          supportsConditionalBreakpoints: true,
          supportsHitConditionalBreakpoints: true,
          supportsLogPoints: true,
          supportsDataBreakpoints: true,
          supportsEvaluateForHovers: true,
          supportsSetVariable: true,
          supportsTerminateRequest: true,
          supportsRestartFrame: true,
          exceptionBreakpointFilters: EXCEPTION_FILTERS,
          supportsExceptionInfoRequest: true,
          supportsValueFormattingOptions: true,
        } satisfies DebugProtocol.Capabilities);
        this.sendEvent('initialized');
        return;
      case 'launch':
        return this.launch(req, a as TclLaunchArguments);
      case 'setBreakpoints':
        return this.setBreakpoints(req, a as DebugProtocol.SetBreakpointsArguments);
      case 'setExceptionBreakpoints':
        return this.setExceptionBreakpoints(req, a as DebugProtocol.SetExceptionBreakpointsArguments);
      case 'dataBreakpointInfo':
        return this.dataBreakpointInfo(req, a as DebugProtocol.DataBreakpointInfoArguments);
      case 'setDataBreakpoints':
        return this.setDataBreakpoints(req, a as DebugProtocol.SetDataBreakpointsArguments);
      case 'exceptionInfo':
        return this.exceptionInfo(req);
      case 'configurationDone':
        this.configured = true;
        this.respond(req);
        await this.maybeRun();
        return;
      case 'threads':
        this.respond(req, { threads: [{ id: THREAD_ID, name: 'main' }] });
        return;
      case 'stackTrace':
        return this.stackTrace(req, a as DebugProtocol.StackTraceArguments);
      case 'scopes':
        return this.scopes(req, a as DebugProtocol.ScopesArguments);
      case 'variables':
        return this.variables(req, a as DebugProtocol.VariablesArguments);
      case 'setVariable':
        return this.setVariable(req, a as DebugProtocol.SetVariableArguments);
      case 'evaluate':
        return this.evaluate(req, a as DebugProtocol.EvaluateArguments);
      case 'continue':
        await this.resume('continue');
        this.respond(req, { allThreadsContinued: true });
        return;
      case 'next':
      case 'stepIn':
      case 'stepOut':
        await this.resume(req.command);
        this.respond(req);
        return;
      case 'pause':
        if (this.agent) {
          await this.unlessEnded(this.atMost(this.agent.request('pause'), REQUEST_WAIT_MS));
        }
        this.respond(req);
        return;
      case 'tclHotReload':
        await this.relocateBreakpoints((a as { path: string }).path);
        return this.tkRequest(req, 'hotreload', (a as { path: string }).path);
      case 'restartFrame': {
        const id = (a as DebugProtocol.RestartFrameArguments).frameId;
        this.frames = [];
        this.varRefs.clear();
        this.stopped = false;
        this.exception = undefined;
        if (this.agent) {
          await this.unlessEnded(this.agent.request('restart', id));
        }
        this.respond(req);
        return;
      }
      case 'tkTree':
        return this.tkRequest(req, 'tktree', (a as { max?: number }).max ?? TK_TREE_MAX);
      case 'tkInfo': {
        const t = a as { interp?: string; path: string };
        return this.tkRequest(req, 'tkinfo', t.interp ?? '', t.path);
      }
      case 'tkHighlight': {
        const t = a as { interp?: string; path?: string };
        return this.tkRequest(req, 'tkhighlight', t.interp ?? '', t.path ?? '');
      }
      case 'tkConfigure': {
        const t = a as { interp?: string; path: string; option: string; value: string };
        return this.tkRequest(req, 'tkconfigure', t.interp ?? '', t.path, t.option, t.value);
      }
      case 'terminate':
        await this.shutdown(this.sqlite ? STOP_WAIT_SQLITE_MS : STOP_WAIT_MS);
        this.respond(req);
        return;
      case 'disconnect':
        await this.shutdown(this.sqlite ? DISCONNECT_WAIT_MS : STOP_WAIT_MS);
        this.respond(req);
        return;
      default:
        this.fail(req, `Unsupported request: ${req.command}`);
    }
  }

  private async launch(req: DebugProtocol.Request, args: TclLaunchArguments): Promise<void> {
    if (!args.program) {
      throw new Error('No Tcl program to debug: set "program" in launch.json.');
    }
    const program = path.resolve(args.cwd ?? process.cwd(), args.program);
    if (!fs.existsSync(program)) {
      throw new Error(`Program not found: ${program}`);
    }
    const kind: InterpreterKind = args.interpreter === 'wish' ? 'wish' : 'tclsh';
    const interpreter = args.interpreterPath || resolveInterpreter(kind);
    if (!interpreter) {
      throw new Error(`${kind} (Tcl/Tk 8.6) was not found. Install Tcl 8.6 or set "tcl.${kind}Path".`);
    }
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(args.env ?? {})) {
      if (v === null) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
    this.launchArgs = { ...args, program };

    let consoleKind = args.console ?? 'internalConsole';
    if (consoleKind !== 'internalConsole' && !this.clientRunsInTerminal) {
      this.output('console', 'This client cannot start the program in a terminal: using the Debug Console.\n');
      consoleKind = 'internalConsole';
    }

    const agent = new AgentConnection();
    this.agent = agent;
    agent.on('event', (ev: AgentEvent) => this.onAgentEvent(ev));
    agent.on('stdout', (s: string) => this.output('stdout', s));
    agent.on('stderr', (s: string) => this.output('stderr', s));
    agent.on('exit', (code: number, signal?: string) => {
      if (this.exitCode === undefined && !this.shuttingDown && (code !== 0 || signal)) {
        // Neither `exit` nor the end of the script: the interpreter stopped
        // abruptly (Tcl panic such as "unable to alloc N bytes", crash, killed).
        this.output('stderr', `The Tcl interpreter stopped abruptly (${signal ? `signal ${signal}` : `exit code ${code}`}): `
          + 'a crash, a Tcl panic (out of memory: "unable to alloc ... bytes"), or the process was killed.\n');
      }
      this.sendEvent('exited', { exitCode: this.exitCode ?? code });
      this.sendTerminated();
    });

    const ready = await agent.start({
      interpreter,
      agentPath: this.agentPath,
      program,
      args: args.args ?? [],
      cwd: args.cwd ?? path.dirname(program),
      env,
      runInTerminal: consoleKind === 'internalConsole' ? undefined
        : (argv, cwd) => this.runInTerminal(consoleKind === 'externalTerminal' ? 'external' : 'integrated', argv, cwd, args.env ?? {}),
    });
    this.output('console', `Tcl ${String(ready.patchlevel)} (${interpreter}), pid ${String(ready.pid)}\n`);
    if (consoleKind === 'internalConsole') {
      this.output('console', 'Input for the program (stdin): type it in the Debug Console while the program runs.\n');
    }
    if (args.justMyCode !== false) {
      // The program's folder is always the program's code.
      const folders = [path.dirname(program), ...(args.userCodeFolders?.length ? args.userCodeFolders : [args.cwd ?? path.dirname(program)])];
      await this.agent.request('userdirs', folders.map((f) => path.resolve(args.cwd ?? path.dirname(program), f)));
    }
    if (args.sourceEncoding === 'system') {
      await this.agent.request('sourceenc', '');
    }
    if (args.skipFiles?.length) {
      await this.agent.request('skipfiles', args.skipFiles);
    }
    if (this.coverageRun) {
      await this.agent.request('coverage', [args.coverageFile ?? '']);
    } else {
      for (const [file, bps] of this.breakpoints) {
        await this.sendBreakpoints(file, bps);
      }
      if (this.exceptionFilters.length) {
        await this.agent.request('exceptions', this.exceptionFilters);
      }
      if (this.dataBreakpoints.length) {
        await this.sendDataBreakpoints();
      }
    }
    this.launched = true;
    this.respond(req);
    await this.maybeRun();
  }

  private async maybeRun(): Promise<void> {
    if (this.launched && this.configured && !this.started && this.agent) {
      this.started = true;
      await this.agent.request('run', !this.coverageRun && !!this.launchArgs?.stopOnEntry);
    }
  }

  /** Starts the program in a VS Code terminal (DAP runInTerminal reverse request). */
  private runInTerminal(kind: 'integrated' | 'external', argv: string[], cwd: string, env: Record<string, string | null>): Promise<number | undefined> {
    const seq = this.seq;
    return new Promise((resolve, reject) => {
      this.reverseSeq.set(seq, (r) => {
        if (r.success) {
          resolve((r.body as DebugProtocol.RunInTerminalResponse['body'] | undefined)?.processId);
        } else {
          reject(new Error(r.message ?? 'runInTerminal failed'));
        }
      });
      this.send({
        type: 'request',
        command: 'runInTerminal',
        arguments: {
          kind,
          title: `Tcl: ${path.basename(this.launchArgs?.program ?? '')}`,
          cwd,
          args: argv,
          env: { ...env, TCLDBG_CONSOLE: 'terminal' },
        } satisfies DebugProtocol.RunInTerminalRequestArguments,
      });
    });
  }

  private onAgentEvent(ev: AgentEvent): void {
    switch (ev.event) {
      case 'stopped':
        this.frames = [];
        this.varRefs.clear();
        this.nextVarRef = 1;
        this.stopped = true;
        this.exception = ev.reason === 'exception' ? {
          message: String(ev.text ?? ''),
          errorCode: String(ev.errorCode ?? ''),
          errorInfo: String(ev.errorInfo ?? ''),
          breakMode: ev.breakMode === 'always' ? 'always' : 'unhandled',
        } : undefined;
        this.sendEvent('stopped', {
          reason: ev.reason,
          description: ev.description,
          text: ev.text,
          threadId: THREAD_ID,
          allThreadsStopped: true,
        });
        break;
      case 'output':
        if (ev.category === 'console' && typeof ev.file === 'string') {
          // Logpoint message, linked to its line.
          this.sendEvent('output', {
            category: 'console',
            output: String(ev.output),
            source: { name: path.basename(ev.file), path: ev.file },
            line: Number(ev.line),
          } satisfies DebugProtocol.OutputEvent['body']);
        } else if (Array.isArray(ev.links) && ev.links.length) {
          this.outputWithLinks(ev.category === 'stderr' ? 'stderr' : 'stdout', String(ev.output), ev.links as TraceLink[]);
        } else {
          this.output(ev.category === 'stderr' || ev.category === 'console' ? ev.category : 'stdout', String(ev.output));
        }
        break;
      case 'exited':
        this.exitCode = Number(ev.exitCode);
        break;
      case 'sqlite':
        this.sqlite = true;
        break;
    }
  }

  /**
   * Program output holding an error traceback: each line that names a place
   * (file, proc or method line) gets it, and VS Code shows a link to it at
   * the end of the line.
   */
  private outputWithLinks(category: 'stdout' | 'stderr', text: string, links: TraceLink[]): void {
    const byLine = new Map(links.map((l) => [l.i, l]));
    const lines = text.split('\n');
    let pending = '';
    lines.forEach((line, i) => {
      const last = i === lines.length - 1;
      const link = byLine.get(i);
      if (!link) {
        pending += last ? line : `${line}\n`;
        return;
      }
      if (pending) {
        this.output(category, pending);
        pending = '';
      }
      this.sendEvent('output', {
        category,
        output: `${line}\n`,
        source: { name: path.basename(link.file), path: link.file },
        line: link.line,
      } satisfies DebugProtocol.OutputEvent['body']);
    });
    if (pending) {
      this.output(category, pending);
    }
  }

  private bpId(file: string, line: number): number {
    const k = `${file}:${line}`;
    let id = this.bpIds.get(k);
    if (id === undefined) {
      id = this.nextBpId++;
      this.bpIds.set(k, id);
    }
    return id;
  }

  /** Remembers the text of each breakpoint line, to find it again after the file is edited. */
  private noteBreakpointText(file: string, bps: DebugProtocol.SourceBreakpoint[]): void {
    const m = new Map<number, string>();
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const b of bps) {
        m.set(b.line, (lines[b.line - 1] ?? '').trim());
      }
    } catch {
      // unreadable file: no relocation
    }
    this.bpText.set(file, m);
  }

  /**
   * After a save, a breakpoint whose line no longer holds the same text moves
   * to the nearest line that does (lines inserted or removed above it), and
   * the editor is told. VS Code moves breakpoints as the file is edited and
   * sends them again: then the text is already where it should be.
   */
  private async relocateBreakpoints(file: string): Promise<void> {
    const bps = this.breakpoints.get(file);
    const old = this.bpText.get(file);
    if (!bps?.length || !old) {
      return;
    }
    let lines: string[];
    try {
      lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim());
    } catch {
      return;
    }
    const moved: Array<[number, number]> = [];
    for (const b of bps) {
      const text = old.get(b.line);
      if (!text || lines[b.line - 1] === text) {
        continue;
      }
      let best = -1;
      for (let d = 1; d <= 200 && best < 0; d++) {
        for (const l of [b.line - d, b.line + d]) {
          if (l >= 1 && lines[l - 1] === text) {
            best = l;
            break;
          }
        }
      }
      if (best > 0 && !bps.some((o) => o.line === best)) {
        moved.push([b.line, best]);
      }
    }
    if (!moved.length) {
      return;
    }
    for (const [from, to] of moved) {
      const b = bps.find((x) => x.line === from)!;
      const id = this.bpId(file, from);
      this.bpIds.delete(`${file}:${from}`);
      this.bpIds.set(`${file}:${to}`, id);
      b.line = to;
      this.sendEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id, verified: true, line: to, source: { name: path.basename(file), path: file } },
      });
    }
    this.noteBreakpointText(file, bps);
    if (this.agent?.running && !this.coverageRun) {
      await this.sendBreakpoints(file, bps);
    }
  }

  /**
   * The agent holds one breakpoint per line, VS Code several (inline breakpoints): the one that
   * counts on each line is the first that always stops, else the first valid one.
   */
  private onePerLine(bps: DebugProtocol.SourceBreakpoint[]): Set<DebugProtocol.SourceBreakpoint> {
    const byLine = new Map<number, DebugProtocol.SourceBreakpoint>();
    const always = (b: DebugProtocol.SourceBreakpoint): boolean => !b.condition && !b.hitCondition && !b.logMessage;
    for (const b of bps) {
      const kept = byLine.get(b.line);
      if (parseHitCondition(b.hitCondition) && (!kept || (always(b) && !always(kept)))) {
        byLine.set(b.line, b);
      }
    }
    return new Set(byLine.values());
  }

  private async sendBreakpoints(file: string, bps: DebugProtocol.SourceBreakpoint[]): Promise<void> {
    const specs = [...this.onePerLine(bps)].flatMap((b) => {
      const hit = parseHitCondition(b.hitCondition);
      return hit ? [[b.line, b.condition ?? '', hit.op, hit.count, b.logMessage ?? '']] : [];
    });
    await this.unlessEnded(this.atMost(this.agent!.request('setbp', file, specs), REQUEST_WAIT_MS));
  }

  /**
   * Waits for an agent request, at most `ms`. While the program runs freely, only
   * the procs with breakpoints are traced: the agent reads requests there, or when
   * the program runs Tk's event loop (or vwait / update). A busy loop elsewhere reads
   * them later, and the request then takes effect: VS Code need not wait for it.
   */
  private async atMost(p: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    try {
      await Promise.race([p, late]);
    } finally {
      clearTimeout(timer);
      p.catch(() => undefined);
    }
  }

  /**
   * Waits for a request that only changes the program's state (breakpoints, resume).
   * If the program ends before the agent answers, there is nothing left to change:
   * the request succeeds instead of failing with "The Tcl program ended.".
   */
  private async unlessEnded(p: Promise<unknown>): Promise<void> {
    try {
      await p;
    } catch (err) {
      if (this.agent?.running) {
        throw err;
      }
    }
  }

  private async setBreakpoints(req: DebugProtocol.Request, args: DebugProtocol.SetBreakpointsArguments): Promise<void> {
    const file = args.source.path;
    let bps: DebugProtocol.SourceBreakpoint[] = args.breakpoints ?? (args.lines ?? []).map((line) => ({ line }));
    if (!file) {
      this.respond(req, { breakpoints: bps.map(() => ({ verified: false })) });
      return;
    }
    bps = onCodeLines(file, bps);
    this.breakpoints.set(file, bps);
    this.noteBreakpointText(file, bps);
    if (this.agent?.running && !this.coverageRun) {
      await this.sendBreakpoints(file, bps);
    }
    const used = this.onePerLine(bps);
    const usedLines = new Set([...used].map((b) => b.line));
    this.respond(req, {
      breakpoints: bps.map((b): DebugProtocol.Breakpoint => {
        if (used.has(b)) {
          return { id: this.bpId(file, b.line), verified: true, line: b.line, source: args.source };
        }
        const message = parseHitCondition(b.hitCondition) ? SAME_LINE_HELP : HIT_CONDITION_HELP;
        // (An id names one breakpoint: the one in use on the line has it.)
        const id = usedLines.has(b.line) ? {} : { id: this.bpId(file, b.line) };
        return { ...id, verified: false, line: b.line, source: args.source, message };
      }),
    } satisfies DebugProtocol.SetBreakpointsResponse['body']);
  }

  private async dataBreakpointInfo(req: DebugProtocol.Request, args: DebugProtocol.DataBreakpointInfoArguments): Promise<void> {
    const unavailable = (description: string): void => this.respond(req, { dataId: null, description } satisfies DebugProtocol.DataBreakpointInfoResponse['body']);
    if (!this.agent?.running || !this.stopped) {
      unavailable('Data breakpoints can be set while the program is stopped.');
      return;
    }
    let frameId = args.frameId ?? 0;
    let scope: Scope = 'local';
    let name = args.name;
    if (args.variablesReference !== undefined) {
      const r = this.varRefs.get(args.variablesReference);
      if (!r) {
        unavailable('Unknown variable.');
        return;
      }
      frameId = r.frameId;
      scope = r.scope;
      if (r.kind === 'value') {
        if (r.container !== 'array' || r.path.length) {
          unavailable('Only variables and array elements can have data breakpoints.');
          return;
        }
        name = `${r.name}(${args.name})`;
      }
    } else {
      // A variable name from the editor ($x, ::ns::x, a(key)).
      name = name.trim().replace(/^\$/, '');
      const frames = await this.loadFrames();
      scope = (frames[frameId]?.level ?? 0) > 0 ? 'local' : 'global';
    }
    try {
      const info = await this.agent.request<{ dataId: string; description: string; canPersist: boolean }>('datainfo', frameId, scope, name);
      this.respond(req, {
        dataId: info.dataId,
        description: info.description,
        accessTypes: ['write', 'read', 'readWrite'],
        canPersist: info.canPersist,
      } satisfies DebugProtocol.DataBreakpointInfoResponse['body']);
    } catch (err) {
      unavailable(err instanceof Error ? err.message : String(err));
    }
  }

  private async setDataBreakpoints(req: DebugProtocol.Request, args: DebugProtocol.SetDataBreakpointsArguments): Promise<void> {
    this.dataBreakpoints = args.breakpoints;
    let results: Array<{ verified: boolean; message?: string }> | undefined;
    if (this.agent?.running && !this.coverageRun) {
      results = await this.sendDataBreakpoints();
    }
    this.respond(req, {
      breakpoints: args.breakpoints.map((b, i) => {
        if (!parseHitCondition(b.hitCondition)) {
          return { verified: false, message: HIT_CONDITION_HELP };
        }
        // Not running yet: verified when the program starts.
        return results?.[i] ?? { verified: true };
      }),
    } satisfies DebugProtocol.SetDataBreakpointsResponse['body']);
  }

  /** Sends the data breakpoints; the agent's answer for each one (in order). */
  private async sendDataBreakpoints(): Promise<Array<{ verified: boolean; message?: string }> | undefined> {
    const valid = this.dataBreakpoints.filter((b) => parseHitCondition(b.hitCondition));
    const specs = valid.map((b) => {
      const hit = parseHitCondition(b.hitCondition)!;
      return [b.dataId, b.accessType ?? 'write', b.condition ?? '', hit.op, hit.count];
    });
    let answers: Array<{ verified: boolean; message?: string }> | undefined;
    await this.unlessEnded(this.atMost(
      this.agent!.request<Array<{ verified: boolean; message?: string }>>('setdata', specs).then((r) => { answers = r; }),
      REQUEST_WAIT_MS));
    if (!answers) {
      return undefined;
    }
    const byBp = new Map(valid.map((b, i) => [b, answers![i]]));
    return this.dataBreakpoints.map((b) => byBp.get(b) ?? { verified: false, message: HIT_CONDITION_HELP });
  }

  private async setExceptionBreakpoints(req: DebugProtocol.Request, args: DebugProtocol.SetExceptionBreakpointsArguments): Promise<void> {
    const known = new Set(EXCEPTION_FILTERS.map((f) => f.filter));
    this.exceptionFilters = (args.filters ?? []).filter((f) => known.has(f));
    if (this.agent?.running && !this.coverageRun) {
      await this.unlessEnded(this.atMost(this.agent.request('exceptions', this.exceptionFilters), REQUEST_WAIT_MS));
    }
    this.respond(req, { breakpoints: (args.filters ?? []).map((f) => ({ verified: known.has(f) })) });
  }

  private exceptionInfo(req: DebugProtocol.Request): void {
    const e = this.exception;
    if (!e) {
      throw new Error('The program did not stop on an error.');
    }
    this.respond(req, {
      exceptionId: e.errorCode && e.errorCode !== 'NONE' ? e.errorCode : 'error',
      description: e.message,
      breakMode: e.breakMode,
      details: { message: e.message, typeName: e.errorCode, stackTrace: e.errorInfo },
    } satisfies DebugProtocol.ExceptionInfoResponse['body']);
  }

  private async resume(cmd: 'continue' | 'next' | 'stepIn' | 'stepOut'): Promise<void> {
    this.frames = [];
    this.varRefs.clear();
    this.stopped = false;
    this.exception = undefined;
    if (this.agent) {
      await this.unlessEnded(this.agent.request(cmd));
    }
  }

  private async loadFrames(): Promise<AgentFrame[]> {
    if (!this.frames.length && this.agent?.running) {
      this.frames = await this.agent.request<AgentFrame[]>('stack');
    }
    return this.frames;
  }

  private async stackTrace(req: DebugProtocol.Request, args: DebugProtocol.StackTraceArguments): Promise<void> {
    const frames = await this.loadFrames();
    const start = args.startFrame ?? 0;
    const end = args.levels ? start + args.levels : frames.length;
    const withArgs = args.format?.parameters !== false;
    const stackFrames: DebugProtocol.StackFrame[] = frames.slice(start, end).map((f, i) => ({
      id: start + i,
      name: withArgs && f.args ? `${f.name} ${f.args}` : f.name,
      source: { name: path.basename(f.file), path: f.file },
      line: f.line,
      column: 1,
    }));
    this.respond(req, { stackFrames, totalFrames: frames.length });
  }

  private ref(r: VarRef): number {
    const id = this.nextVarRef++;
    this.varRefs.set(id, r);
    return id;
  }

  private async scopes(req: DebugProtocol.Request, args: DebugProtocol.ScopesArguments): Promise<void> {
    const frames = await this.loadFrames();
    const frame = frames[args.frameId];
    const scopes: DebugProtocol.Scope[] = [];
    if (frame && frame.level > 0) {
      scopes.push({ name: 'Locals', presentationHint: 'locals', variablesReference: this.ref({ kind: 'scope', frameId: args.frameId, scope: 'local' }), expensive: false });
    }
    if (frame?.objns) {
      scopes.push({ name: 'Object', variablesReference: this.ref({ kind: 'scope', frameId: args.frameId, scope: 'object' }), expensive: false });
    }
    scopes.push({ name: 'Globals', variablesReference: this.ref({ kind: 'scope', frameId: args.frameId, scope: 'global' }), expensive: false });
    this.respond(req, { scopes });
  }

  /** Qualified name of variable `name` of a scope of frame `frameId`, as the frame sees it. */
  private varName(frameId: number, scope: Scope, name: string): string {
    const frame = this.frames[frameId];
    if (scope === 'object' && frame?.objns) {
      return `${frame.objns}::${name}`;
    }
    if (scope === 'global' && (frame?.level ?? 0) > 0 && !name.startsWith('::')) {
      return `::${name}`;
    }
    return name;
  }

  private toVariable(v: AgentVar, parent: VarRef): DebugProtocol.Variable {
    const expandable = v.kind !== 'scalar';
    let expr: string;
    if (parent.kind === 'scope') {
      expr = varReference(this.varName(parent.frameId, parent.scope, v.name));
    } else if (parent.container === 'array') {
      expr = varReference(`${this.varName(parent.frameId, parent.scope, parent.name)}(${v.name})`);
    } else if (parent.container === 'dict') {
      expr = `[dict get ${parent.expr} ${tclQuote(v.name)}]`;
    } else {
      expr = `[lindex ${parent.expr} ${v.name}]`;
    }
    const child: VarRef | undefined = !expandable ? undefined : parent.kind === 'scope'
      ? { kind: 'value', frameId: parent.frameId, scope: parent.scope, name: v.name, path: [], container: v.kind, size: v.size, expr }
      : { ...parent, path: [...parent.path, v.name], container: v.kind, size: v.size, expr, range: undefined };
    const variable: DebugProtocol.Variable = {
      name: parent.kind === 'value' && parent.container === 'list' ? `[${v.name}]` : v.name,
      value: displayValue(v),
      type: v.kind === 'scalar' ? undefined : v.kind,
      variablesReference: child ? this.ref(child) : 0,
      // Add to Watch / Copy as Expression: a Tcl command or variable reference.
      evaluateName: expr.startsWith('[') ? expr.slice(1, -1) : expr,
    };
    if (v.kind === 'list') {
      variable.indexedVariables = v.size;
    } else if (v.kind !== 'scalar' && v.size <= KEY_GROUP) {
      variable.namedVariables = v.size;
    }
    return variable;
  }

  private async variables(req: DebugProtocol.Request, args: DebugProtocol.VariablesArguments): Promise<void> {
    const r = this.varRefs.get(args.variablesReference);
    if (!r || !this.agent) {
      this.respond(req, { variables: [] });
      return;
    }
    if (r.kind === 'value' && r.container !== 'list' && !r.range && r.size > KEY_GROUP) {
      // A big dict or array: groups of keys, read when expanded.
      const groups: DebugProtocol.Variable[] = [];
      for (let start = 0; start < r.size; start += KEY_GROUP) {
        const count = Math.min(KEY_GROUP, r.size - start);
        groups.push({
          name: `[${start}…${start + count - 1}]`,
          value: '',
          variablesReference: this.ref({ ...r, range: { start, count } }),
          namedVariables: count,
          presentationHint: { kind: 'virtual' },
        });
      }
      this.respond(req, { variables: groups });
      return;
    }
    let vars: AgentVar[];
    if (r.kind === 'scope') {
      vars = await this.agent.request<AgentVar[]>('vars', r.frameId, r.scope);
    } else {
      // Lists are read by pages (VS Code asks for ranges of indices).
      const start = r.range?.start ?? args.start ?? 0;
      const count = r.range?.count ?? args.count ?? 0;
      vars = await this.agent.request<AgentVar[]>('children', r.frameId, r.scope, r.name, r.path, start, count);
    }
    this.respond(req, { variables: vars.map((v) => this.toVariable(v, r)) });
  }

  private async setVariable(req: DebugProtocol.Request, args: DebugProtocol.SetVariableArguments): Promise<void> {
    const r = this.varRefs.get(args.variablesReference);
    if (!r || !this.agent) {
      throw new Error('Unknown variable');
    }
    if (r.kind === 'value' && !(r.container === 'array' && !r.path.length)) {
      // An element of a dict or list (nested too): the variable gets the changed value.
      const key = r.container === 'list' ? args.name.replace(/^\[(\d+)\]$/, '$1') : args.name;
      const res = await this.agent.request<{ value: string }>('setpath', r.frameId, r.scope, r.name, [...r.path, key], args.value);
      this.respond(req, { value: res.value });
      return;
    }
    const name = r.kind === 'value' ? `${r.name}(${args.name})` : args.name;
    const res = await this.agent.request<{ value: string }>('setvar', r.frameId, r.scope, name, args.value);
    this.respond(req, { value: res.value });
  }

  private async evaluate(req: DebugProtocol.Request, args: DebugProtocol.EvaluateArguments): Promise<void> {
    if (!this.agent?.running) {
      throw new Error('The Tcl program is not running.');
    }
    if (!this.stopped && args.context === 'repl' && this.agent.hasStdin) {
      // The program runs: Debug Console input is a line of its stdin.
      this.agent.writeStdin(`${args.expression}\n`);
      this.respond(req, { result: '', variablesReference: 0 });
      return;
    }
    const frameId = args.frameId ?? 0;
    const res = await this.agent.request<AgentVar>('eval', frameId, args.expression, args.context ?? 'repl');
    const frames = await this.loadFrames();
    const scope: Scope = (frames[frameId]?.level ?? 0) > 0 ? 'local' : 'global';
    const v = this.toVariable(res, { kind: 'scope', frameId, scope });
    this.respond(req, {
      result: v.value,
      type: v.type,
      variablesReference: res.name ? v.variablesReference : 0,
      namedVariables: v.namedVariables,
      indexedVariables: v.indexedVariables,
    });
  }

  /**
   * Tk Inspector requests (custom DAP requests). The agent answers while the
   * program is stopped or waits in Tk's event loop; a program busy elsewhere
   * may not read the request for a long time, so the answer is not awaited
   * past TK_REQUEST_WAIT_MS.
   */
  private async tkRequest(req: DebugProtocol.Request, cmd: string, ...args: Array<string | number>): Promise<void> {
    if (!this.agent?.running) {
      throw new Error('The Tcl program is not running.');
    }
    let timer: NodeJS.Timeout | undefined;
    const p = this.agent.request(cmd, ...args);
    p.catch(() => undefined);
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(TK_BUSY)), TK_REQUEST_WAIT_MS);
    });
    try {
      this.respond(req, await Promise.race([p, late]));
    } finally {
      clearTimeout(timer);
    }
  }

  private sendTerminated(): void {
    if (!this.terminatedSent) {
      this.terminatedSent = true;
      this.sendEvent('terminated');
    }
  }

  /**
   * Ends the program: the agent rolls back and closes its SQLite databases, answers,
   * then exits. Killed if it does not answer within `waitMs` (the program is busy
   * outside Tcl code), or does not exit soon after.
   */
  private async shutdown(waitMs: number): Promise<void> {
    this.shuttingDown = true;
    const agent = this.agent;
    if (agent?.running) {
      let timer: NodeJS.Timeout | undefined;
      const answered = await Promise.race([
        agent.request('terminate').then(() => true, () => false),
        new Promise<boolean>((r) => { timer = setTimeout(() => r(false), waitMs); }),
      ]);
      clearTimeout(timer);
      if (answered) {
        await agent.ended(EXIT_WAIT_MS);
      }
    }
    agent?.kill();
  }

  dispose(): void {
    this.agent?.kill();
  }
}

const SAME_LINE_HELP = 'Another breakpoint of this line is used: the debugger stops on lines, one breakpoint each.';
const HIT_CONDITION_HELP = 'Invalid hit count: use a number (stop on that hit), or >= N, > N, <= N, < N, == N, % N (every Nth hit).';

/**
 * Hit count of a breakpoint ("5", ">= 5", "%3" ...): the agent's operator and count.
 * A plain number stops on that hit only. Undefined when it is not valid.
 */
export function parseHitCondition(text: string | undefined): { op: string; count: number } | undefined {
  const t = (text ?? '').trim();
  if (!t) {
    return { op: '', count: 0 };
  }
  const m = /^(==|=|>=|>|<=|<|%)?\s*(\d+)$/.exec(t);
  if (!m) {
    return undefined;
  }
  const count = Number(m[2]);
  const op = !m[1] || m[1] === '=' ? '==' : m[1];
  if (op === '%' && count === 0) {
    return undefined;
  }
  return { op, count };
}

/** Value shown in the Variables view: arrays, dicts and lists get their size. */
export function displayValue(v: AgentVar): string {
  switch (v.kind) {
    case 'array': return v.value;
    case 'dict': return `dict(${v.size}) ${truncate(v.value)}`;
    case 'list': return `list(${v.size}) ${truncate(v.value)}`;
    default: return v.value;
  }
}

/**
 * Tcl reference to a variable, usable in a command: `$x`, `$::ns::x`,
 * `$a(key)`, or `[set {odd name}]`.
 */
export function varReference(name: string): string {
  return /^(::)?[A-Za-z_][\w:]*(\([\w.:-]*\))?$/.test(name) ? `$${name}` : `[set ${tclQuote(name)}]`;
}

function truncate(s: string, max = 200): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
