import * as assert from 'assert';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { TclDebugSession } from '../../debugger/session';

const root = path.resolve(__dirname, '..', '..', '..');
const agentPath = path.join(root, 'debugger', 'agent.tcl');
import { resolveInterpreter } from '../../interpreter';
export const fixture = (name: string): string => path.join(root, 'test', 'fixtures', 'debug', name);
export { resolveInterpreter };
/** Minimal DAP client around the in-process session. */
export class Client {
  private seq = 1;
  readonly messages: DebugProtocol.ProtocolMessage[] = [];
  private waiters: Array<(m: DebugProtocol.ProtocolMessage) => boolean> = [];
  readonly session = new TclDebugSession(agentPath);

  /** Process started for a runInTerminal request (stands for VS Code's terminal). */
  terminal?: ChildProcess;
  terminalOutput = '';
  terminalStderr = '';

  constructor() {
    this.session.onDidSendMessage((m) => {
      this.messages.push(m);
      if (m.type === 'request' && (m as DebugProtocol.Request).command === 'runInTerminal') {
        this.runInTerminal(m as DebugProtocol.RunInTerminalRequest);
      }
      this.waiters = this.waiters.filter((w) => !w(m));
    });
  }

  private runInTerminal(req: DebugProtocol.RunInTerminalRequest): void {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(req.arguments.env ?? {})) {
      if (v === null) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
    const [cmd, ...args] = req.arguments.args;
    const child = spawn(cmd, args, { cwd: req.arguments.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s: string) => { this.terminalOutput += s; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s: string) => { this.terminalStderr += s; });
    this.terminal = child;
    this.session.handleMessage({
      type: 'response', seq: 0, request_seq: req.seq, success: true, command: 'runInTerminal', body: { processId: child.pid },
    } as DebugProtocol.Response);
  }

  /** Resolves once `predicate` holds for the output so far. */
  async waitOutput(predicate: () => boolean, timeoutMs = 15000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > end) {
        throw new Error(`timeout waiting for output; got: ${this.output()}${this.terminalOutput}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  request<T extends DebugProtocol.Response = DebugProtocol.Response>(command: string, args?: unknown): Promise<T> {
    const seq = this.seq++;
    const p = new Promise<T>((resolve, reject) => {
      this.waiters.push((m) => {
        const r = m as DebugProtocol.Response;
        if (r.type === 'response' && r.request_seq === seq) {
          if (r.success) {
            resolve(r as T);
          } else {
            reject(new Error(r.message));
          }
          return true;
        }
        return false;
      });
    });
    this.session.handleMessage({ type: 'request', seq, command, arguments: args } as DebugProtocol.Request);
    return p;
  }

  event<T extends DebugProtocol.Event = DebugProtocol.Event>(name: string, timeoutMs = 15000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${name}`)), timeoutMs);
      this.waiters.push((m) => {
        if (m.type === 'event' && (m as DebugProtocol.Event).event === name) {
          clearTimeout(timer);
          resolve(m as T);
          return true;
        }
        return false;
      });
    });
  }

  output(category?: string): string {
    return this.messages
      .filter((m): m is DebugProtocol.OutputEvent => m.type === 'event' && (m as DebugProtocol.Event).event === 'output')
      .filter((m) => !category || m.body.category === category)
      .map((m) => m.body.output)
      .join('');
  }

  /** initialize + launch + breakpoints + configurationDone; resolves on the first stop (if expected). */
  async start(
    args: Record<string, unknown>,
    breakpoints: Record<string, DebugProtocol.SourceBreakpoint[]> = {},
    exceptionFilters?: string[],
    initArgs: Record<string, unknown> = {},
  ): Promise<void> {
    await this.request('initialize', { adapterID: 'tcl', ...initArgs });
    await this.request('launch', args);
    for (const [file, bps] of Object.entries(breakpoints)) {
      await this.request('setBreakpoints', { source: { path: file }, breakpoints: bps });
    }
    if (exceptionFilters) {
      await this.request('setExceptionBreakpoints', { filters: exceptionFilters });
    }
    await this.request('configurationDone');
  }

  async eval(expression: string, frameId = 0, context = 'watch'): Promise<string> {
    const r = await this.request<DebugProtocol.EvaluateResponse>('evaluate', { expression, frameId, context });
    return r.body.result;
  }

  exitCode(): number | undefined {
    const exited = this.messages.find((m) => (m as DebugProtocol.Event).event === 'exited') as DebugProtocol.ExitedEvent | undefined;
    return exited?.body.exitCode;
  }

  async top(): Promise<DebugProtocol.StackFrame[]> {
    const r = await this.request<DebugProtocol.StackTraceResponse>('stackTrace', { threadId: 1, format: { parameters: false } });
    return r.body.stackFrames;
  }

  async vars(frameId: number, scopeName: string): Promise<Record<string, DebugProtocol.Variable>> {
    const s = await this.request<DebugProtocol.ScopesResponse>('scopes', { frameId });
    const scope = s.body.scopes.find((x) => x.name === scopeName);
    assert.ok(scope, `no scope ${scopeName}`);
    const v = await this.request<DebugProtocol.VariablesResponse>('variables', { variablesReference: scope.variablesReference });
    return Object.fromEntries(v.body.variables.map((x) => [x.name, x]));
  }

  async childVars(v: DebugProtocol.Variable): Promise<Record<string, DebugProtocol.Variable>> {
    assert.ok(v.variablesReference > 0, `${v.name} is not expandable`);
    const r = await this.request<DebugProtocol.VariablesResponse>('variables', { variablesReference: v.variablesReference });
    return Object.fromEntries(r.body.variables.map((x) => [x.name, x]));
  }

  async children(v: DebugProtocol.Variable): Promise<Record<string, string>> {
    const c = await this.childVars(v);
    return Object.fromEntries(Object.entries(c).map(([k, x]) => [k, x.value]));
  }

  async step(command: string): Promise<DebugProtocol.StackFrame[]> {
    const stopped = this.event('stopped');
    await this.request(command, { threadId: 1 });
    await stopped;
    return this.top();
  }
}
