// Locating and querying Tcl/Tk interpreters.
//
// This module deliberately does not import `vscode`: it is shared by the run
// commands, the unit tests and (v0.2) the debug adapter, which runs in its own
// process.
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export type InterpreterKind = 'tclsh' | 'wish';

export interface ResolveOptions {
  /** Value of `tcl.tclshPath` / `tcl.wishPath`; empty means auto-detect. */
  configured?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Injected for tests. */
  isFile?: (p: string) => boolean;
}

/** Executable base names to try, most specific first (Tcl 8.6 is the target). */
export function candidateNames(kind: InterpreterKind, platform: NodeJS.Platform = process.platform): string[] {
  const names = platform === 'win32'
    ? [`${kind}86t`, `${kind}86`, kind]
    : [`${kind}8.6`, kind];
  return platform === 'win32' ? names.map((n) => `${n}.exe`) : names;
}

/** Well-known install folders checked after PATH (Windows installers). */
export function wellKnownDirs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform !== 'win32') {
    return ['/usr/local/bin', '/usr/bin', '/opt/homebrew/bin'];
  }
  const dirs = ['C:\\Tcl\\bin'];
  for (const v of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const base = env[v];
    if (base) {
      dirs.push(path.win32.join(base, 'Tcl', 'bin'));
    }
  }
  const local = env.LOCALAPPDATA;
  if (local) {
    dirs.push(path.win32.join(local, 'Apps', 'Tcl86', 'bin'));
  }
  return [...new Set(dirs)];
}

function defaultIsFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Returns the full path of the interpreter to use, or undefined when none is
 * found. A configured path wins; it may be a bare command name found on PATH.
 */
export function resolveInterpreter(kind: InterpreterKind, opts: ResolveOptions = {}): string | undefined {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const isFile = opts.isFile ?? defaultIsFile;
  const p = platform === 'win32' ? path.win32 : path.posix;

  const pathDirs = (env.PATH ?? env.Path ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .filter((d) => d.length > 0);

  const searchDirs = (name: string, dirs: string[]): string | undefined => {
    for (const dir of dirs) {
      const full = p.join(dir, name);
      if (isFile(full)) {
        return full;
      }
    }
    return undefined;
  };

  const configured = opts.configured?.trim();
  if (configured) {
    if (p.isAbsolute(configured) || configured.includes('/') || configured.includes('\\')) {
      return isFile(configured) ? configured : undefined;
    }
    const withExt = platform === 'win32' && !configured.toLowerCase().endsWith('.exe')
      ? [configured, `${configured}.exe`]
      : [configured];
    for (const name of withExt) {
      const found = searchDirs(name, pathDirs);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  const dirs = [...pathDirs, ...wellKnownDirs(platform, env)];
  for (const name of candidateNames(kind, platform)) {
    const found = searchDirs(name, dirs);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** Runs a small Tcl script on stdin and returns its stdout. */
export function evalTcl(interpreter: string, script: string, timeoutMs = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(interpreter, [], { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${path.basename(interpreter)} failed: ${stderr || err.message}`));
      } else {
        resolve(stdout.trim());
      }
    });
    child.stdin?.end(script + '\nexit 0\n');
  });
}

/** `info patchlevel` of a tclsh (e.g. "8.6.14"). */
export function getPatchLevel(interpreter: string): Promise<string> {
  return evalTcl(interpreter, 'puts [info patchlevel]');
}

/** True for any 8.6.x patch level. */
export function isSupportedVersion(patchLevel: string): boolean {
  return /^8\.6(\.|$)/.test(patchLevel);
}
