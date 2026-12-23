// JSON-RPC connection to the Tcl language server (lsp/server.tcl) over the
// child process's stdin/stdout, with LSP Content-Length framing.
//
// No `vscode` import: the unit tests drive the real server through it.
import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';

export interface ServerSpec {
  interpreter: string;
  serverPath: string;
  cwd?: string;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

export class ResponseError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/**
 * Emits 'notification' (method, params), 'stderr' (text) and 'exit' (code).
 */
export class LspConnection extends EventEmitter {
  private child?: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = Buffer.alloc(0);
  private exited = false;

  start(spec: ServerSpec): void {
    const child = spawn(spec.interpreter, [spec.serverPath], {
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stdout!.on('data', (chunk: Buffer) => this.onData(chunk));
    child.stderr!.on('data', (chunk: Buffer) => this.emit('stderr', chunk.toString('utf8')));
    child.stdin!.on('error', () => undefined);
    child.on('error', (err) => this.onExit(-1, err.message));
    child.on('exit', (code) => this.onExit(code ?? -1));
  }

  get running(): boolean {
    return !!this.child && !this.exited;
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = 30000): Promise<T> {
    if (!this.running) {
      return Promise.reject(new Error('Tcl language server is not running'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer from the Tcl language server`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.running) {
      this.write({ jsonrpc: '2.0', method, params });
    }
  }

  /** Polite shutdown, then kill if the server does not exit. */
  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    const exited = new Promise<void>((resolve) => this.once('exit', () => resolve()));
    try {
      await this.request('shutdown', null, 2000);
      this.notify('exit', null);
    } catch {
      // fall through to kill
    }
    const timer = setTimeout(() => this.child?.kill(), 2000);
    await exited;
    clearTimeout(timer);
  }

  private write(msg: unknown): void {
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    this.child!.stdin!.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child!.stdin!.write(body);
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const sep = this.buffer.indexOf('\r\n\r\n');
      if (sep < 0) {
        return;
      }
      const header = this.buffer.subarray(0, sep).toString('ascii');
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) {
        this.buffer = this.buffer.subarray(sep + 4);
        continue;
      }
      const len = Number(m[1]);
      if (this.buffer.length < sep + 4 + len) {
        return;
      }
      const body = this.buffer.subarray(sep + 4, sep + 4 + len).toString('utf8');
      this.buffer = this.buffer.subarray(sep + 4 + len);
      let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };
      try {
        msg = JSON.parse(body);
      } catch {
        this.emit('stderr', `bad message from server: ${body.slice(0, 200)}\n`);
        continue;
      }
      if (msg.method !== undefined) {
        this.emit('notification', msg.method, msg.params);
      } else if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) {
            p.reject(new ResponseError(msg.error.code, msg.error.message));
          } else {
            p.resolve(msg.result);
          }
        }
      }
    }
  }

  private onExit(code: number, message?: string): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    for (const p of this.pending.values()) {
      p.reject(new Error(message ?? `Tcl language server exited (${code})`));
    }
    this.pending.clear();
    this.emit('exit', code);
  }
}
