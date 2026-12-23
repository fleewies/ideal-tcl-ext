// Result of a coverage run (written by debugger/agent/coverage.tcl, see docs/specs/coverage.md).
import * as path from 'path';

export interface FileCoverageData {
  /** 1-based lines that ran. */
  executed: number[];
  /** 1-based lines that could run (a superset of `executed`). */
  executable: number[];
}

export interface CoverageData {
  /** By absolute file path. */
  files: Map<string, FileCoverageData>;
}

/** Parses the JSON file of the agent. Throws on a file that is not a coverage result. */
export function parseCoverage(json: string): CoverageData {
  const raw = JSON.parse(json) as { version?: number; files?: Record<string, Partial<FileCoverageData>> };
  if (raw.version !== 1 || typeof raw.files !== 'object' || raw.files === null) {
    throw new Error('Not a Tcl coverage file (version 1 expected).');
  }
  const files = new Map<string, FileCoverageData>();
  for (const [file, entry] of Object.entries(raw.files)) {
    const executed = [...new Set(entry.executed ?? [])].sort((a, b) => a - b);
    const executable = [...new Set([...(entry.executable ?? []), ...executed])].sort((a, b) => a - b);
    files.set(path.normalize(file), { executed, executable });
  }
  return { files };
}

/** Percentage of executable lines that ran, rounded; undefined when the file has no executable line. */
export function percent(file: FileCoverageData): number | undefined {
  return file.executable.length ? Math.round((100 * file.executed.length) / file.executable.length) : undefined;
}

/** Lines that could run and did not. */
export function missedLines(file: FileCoverageData): number[] {
  const ran = new Set(file.executed);
  return file.executable.filter((n) => !ran.has(n));
}
