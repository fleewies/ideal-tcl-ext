// Connection to the Tcl debug agent (debugger/agent.tcl).
//
// No `vscode` import: used by the debug session, which is also driven
// directly by the unit tests.
import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as net from 'net';

/** Quotes one word for a Tcl list, on a single line (newlines escaped). */
export function tclQuote(word: string): string {
  if (word === '') {
    return '{}';
  }
  if (/^[^\s{}[\]$"\\;]+$/.test(word) && !word.startsWith('#')) {
    return word;
  }
  return word.replace(/[\s{}[\]$"\\;#]/g, (c) => {
    switch (c) {
      case '\n': return '\\n';
      case '\r': return '\\r';
      case '\t': return '\\t';
      case '\v': return '\\v';
      case '\f': return '\\f';
      default: return '\\' + c;
    }
  });
}

/** Builds a Tcl list from words (strings, numbers, nested arrays). */
export type TclWord = string | number | boolean | TclWord[];

export function tclList(words: TclWord[]): string {
  return words
    .map((w) => (Array.isArray(w) ? tclQuote(tclList(w)) : tclQuote(String(typeof w === 'boolean' ? Number(w) : w))))
    .join(' ');
}

export interface AgentEvent {
  type: 'event';
  event: string;
  [key: string]: unknown;
}

interface AgentResponse {
  type: 'response';
  id: number;
  ok: boolean;
  body?: unknown;
  message?: string;
}

export interface LaunchSpec {
  interpreter: string;
  agentPath: string;
  program: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Starts the interpreter elsewhere (a VS Code terminal, through the runInTerminal
   * request) instead of as a child process: gets the command line, resolves with
   * the process id when known.
   */
  runInTerminal?: (args: string[], cwd: string) => Promise<number | undefined>;
}

/**
 * Starts the interpreter with the agent and exchanges requests with it.
 * Emits 'event' (AgentEvent), 'stdout' / 'stderr' (process output not seen
 * by the agent) and 'exit' (code).
 */
export class AgentConnection extends EventEmitter {
  private server?: net.Server;
  private socket?: net.Socket;
  private child?: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buffer = '';
  private exited = false;
  private pid?: number;

  /** Resolves once the agent is connected and has sent its `ready` event. */
  start(spec: LaunchSpec, timeoutMs = 15000): Promise<AgentEvent> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      };
      const timer = setTimeout(() => {
        fail(new Error(`The Tcl interpreter did not connect to the debugger within ${timeoutMs / 1000}s.`));
        this.kill();
      }, timeoutMs);

      this.server = net.createServer((sock) => {
        if (this.socket) {
          sock.destroy();
          return;
        }
        this.socket = sock;
        this.server?.close();
        sock.setEncoding('utf8');
        sock.setNoDelay(true);
        sock.on('data', (chunk: string) => {
          this.onData(chunk);
          // Answer every chunk with an empty line (the agent skips it). Tcl cannot
          // turn off Nagle's algorithm on the agent's side: its next message (the
          // stop after a step, often right after a response or an output event)
          // would wait for this side's delayed ACK, 40 ms on Linux, up to 200 ms on
          // Windows, at every step. Data sent back carries the ACK at once.
          if (!sock.destroyed) {
            sock.write('\n');
          }
        });
        sock.on('error', () => undefined);
        sock.on('close', () => this.rejectAll(new Error('The Tcl program ended.')));
        this.once('ready', (ev: AgentEvent) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(ev);
          }
        });
      });
      this.server.on('error', (err) => fail(err));
      this.server.listen(0, '127.0.0.1', () => {
        const port = (this.server!.address() as net.AddressInfo).port;
        const argv = [spec.agentPath, String(port), spec.program, ...spec.args];
        if (spec.runInTerminal) {
          // No child process: the program has ended when the agent's socket closes.
          this.once('ready', () => {
            this.socket?.on('close', () => {
              if (!this.exited) {
                this.exited = true;
                this.emit('exit', 0);
              }
            });
          });
          spec.runInTerminal([spec.interpreter, ...argv], spec.cwd).then(
            (pid) => { this.pid = pid; },
            (err: unknown) => fail(new Error(`Cannot start ${spec.interpreter} in a terminal: ${err instanceof Error ? err.message : String(err)}`)),
          );
          return;
        }
        const child = spawn(spec.interpreter, argv, {
          cwd: spec.cwd,
          env: spec.env ?? process.env,
          windowsHide: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.child = child;
        // The program's stdin: see writeStdin.
        child.stdin?.on('error', () => undefined);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (s: string) => this.emit('stdout', s));
        child.stderr?.on('data', (s: string) => this.emit('stderr', s));
        child.on('error', (err) => fail(new Error(`Cannot start ${spec.interpreter}: ${err.message}`)));
        child.on('exit', (code, signal) => {
          fail(new Error(`${spec.interpreter} exited (code ${code}) before the debugger connected.`));
          // The agent's last messages (error trace, databases closed) may still be
          // on their way: the end of the program is reported after them.
          const done = (): void => {
            clearTimeout(timer);
            if (this.exited) {
              return;
            }
            this.exited = true;
            this.rejectAll(new Error('The Tcl program ended.'));
            this.server?.close();
            this.emit('exit', code ?? 0, signal ?? undefined);
          };
          const timer = setTimeout(done, 500);
          if (this.socket && !this.socket.destroyed) {
            this.socket.once('close', done);
          } else {
            done();
          }
        });
      });
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) {
        continue;
      }
      let msg: AgentEvent | AgentResponse;
      try {
        msg = JSON.parse(line);
      } catch {
        this.emit('stderr', `[debugger] unreadable agent message: ${line}\n`);
        continue;
      }
      if (msg.type === 'response') {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.ok) {
            p.resolve(msg.body);
          } else {
            p.reject(new Error(msg.message ?? 'error'));
          }
        }
      } else if (msg.type === 'event') {
        if (msg.event === 'ready') {
          this.emit('ready', msg);
        }
        this.emit('event', msg);
      }
    }
  }

  private rejectAll(err: Error): void {
    for (const p of this.pending.values()) {
      p.reject(err);
    }
    this.pending.clear();
  }

  get running(): boolean {
    return !!this.socket && !this.socket.destroyed && !this.exited;
  }

  request<T = unknown>(cmd: string, ...args: TclWord[]): Promise<T> {
    if (!this.running) {
      return Promise.reject(new Error('The Tcl program is not running.'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.socket!.write(tclList([id, cmd, ...args]) + '\n');
    });
  }

  /** Sends text to the program's stdin (child process only). */
  writeStdin(text: string): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || this.exited) {
      return false;
    }
    stdin.write(text);
    return true;
  }

  /** Closes the program's stdin: the program then reads end of file. */
  endStdin(): void {
    this.child?.stdin?.end();
  }

  /** True when the program runs as a child process (its stdin is a pipe). */
  get hasStdin(): boolean {
    return !!this.child?.stdin;
  }

  /** Resolves once the program has ended, or after `ms`. */
  ended(ms: number): Promise<void> {
    if (this.exited) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.off('exit', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.once('exit', done);
    });
  }

  kill(): void {
    this.socket?.destroy();
    this.server?.close();
    if (this.child && !this.exited) {
      this.child.kill();
    } else if (this.pid && !this.exited) {
      try {
        process.kill(this.pid);
      } catch {
        // Already ended.
      }
    }
  }
}
