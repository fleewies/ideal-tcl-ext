// Runs a SQL request through tclsh + resources/sqlite-runner.tcl. No `vscode` import.
import { spawn } from 'child_process';
import * as path from 'path';
import { firstStatement, hasTransactionControl } from './extract';

export type RunMode = 'readonly' | 'rollback' | 'commit';
export type ParamType = 'auto' | 'text' | 'integer' | 'real' | 'null';

export interface RunParam { name: string; value: string; type: ParamType }
export interface RunRequest {
  database: string;
  sql: string;
  params: RunParam[];
  mode: RunMode;
  explain?: boolean;
  maxRows?: number;
}
export interface ResultSet { columns: string[]; rows: Array<Array<string | null>> }
export type RunResult =
  | { ok: true; results: ResultSet[]; truncated: boolean; changes: number;
      elapsedMs: number; sqliteVersion: string; mode: RunMode; explain: boolean }
  | { ok: false; error: string };

export interface RunOptions { timeoutMs?: number; runnerPath?: string }

const DEFAULT_RUNNER = path.join(__dirname, '..', '..', 'resources', 'sqlite-runner.tcl');

export function runQuery(tclsh: string, req: RunRequest, opts: RunOptions = {}): Promise<RunResult> {
  const explain = req.explain === true;
  if (!explain && req.mode !== 'readonly' && hasTransactionControl(req.sql)) {
    return Promise.resolve({
      ok: false,
      error: 'Transaction control statements (BEGIN, COMMIT, ...) cannot run in rollback mode',
    });
  }
  const timeoutMs = opts.timeoutMs ?? 30000;
  const payload = JSON.stringify({
    database: req.database,
    sql: explain ? firstStatement(req.sql) : req.sql,
    params: req.params.map((p) => ({ name: p.name, value: p.value, type: p.type })),
    mode: req.mode,
    explain,
    maxRows: req.maxRows ?? 500,
  });

  return new Promise<RunResult>((resolve) => {
    let done = false;
    const finish = (r: RunResult): void => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(r);
      }
    };
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let child;
    try {
      child = spawn(tclsh, [opts.runnerPath ?? DEFAULT_RUNNER], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ ok: false, error: `Cannot start ${tclsh}: ${String(e)}` });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, error: `Query timed out after ${Math.round(timeoutMs / 1000)} s` });
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => finish({ ok: false, error: `Cannot start ${tclsh}: ${e.message}` }));
    child.on('close', () => {
      const text = Buffer.concat(out).toString('utf8');
      try {
        const parsed = JSON.parse(text) as RunResult;
        if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
          finish(parsed);
          return;
        }
      } catch {
        // fall through to the stderr text
      }
      finish({ ok: false, error: Buffer.concat(err).toString('utf8').trim() || 'SQLite runner failed' });
    });
    // The child may exit before reading stdin (bad runner): ignore EPIPE.
    child.stdin.on('error', () => undefined);
    child.stdin.end(payload, 'utf8');
  });
}
