// tcltest support that does not need VS Code: finding the `test` commands of a
// file, building the command line, and reading the verbose output of tcltest.
// See docs/specs/tcltest-explorer.md.

export interface FoundTest {
  name: string;
  /** 0-based line of the `test` command. */
  line: number;
  /** 0-based last line of the command (>= line). */
  endLine: number;
}

/** `-verbose` value passed to tcltest: one argument, a list of levels. */
export const VERBOSE_LEVELS = 'pass skip start error';

const TEST_COMMAND = /^[ \t]*(?:::)?(?:tcltest::)?test[ \t]+/;

/** Offset just after the Tcl word starting at `i` (which is not blank). */
function skipWord(text: string, i: number): number {
  const c = text[i];
  if (c === '{') {
    let depth = 0;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\\') {
        i++;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}' && --depth === 0) {
        return i + 1;
      }
    }
    return text.length;
  }
  if (c === '"') {
    for (i++; i < text.length; i++) {
      if (text[i] === '\\') {
        i++;
      } else if (text[i] === '"') {
        return i + 1;
      }
    }
    return text.length;
  }
  let bracket = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
    } else if (ch === '[') {
      bracket++;
    } else if (ch === ']' && bracket > 0) {
      bracket--;
    } else if (bracket === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ';')) {
      return i;
    }
  }
  return text.length;
}

/** Offset of the end of the command that has its first word at `i` (newline, `;` or end of text). */
function endOfCommand(text: string, i: number): number {
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t') {
      i++;
    } else if (ch === '\\' && (text[i + 1] === '\n' || text[i + 1] === '\r')) {
      i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2;
    } else if (ch === '\n' || ch === '\r' || ch === ';') {
      return i;
    } else {
      i = skipWord(text, i);
    }
  }
  return text.length;
}

/** Value of a word as written in the source, or undefined when it is computed (`$x`, `[cmd]`, backslashes). */
function literalWord(word: string): string | undefined {
  if (word.startsWith('{') && word.endsWith('}') && word.length >= 2) {
    return word.slice(1, -1);
  }
  const inner = word.startsWith('"') && word.endsWith('"') && word.length >= 2 ? word.slice(1, -1) : word;
  return /[$[\\]/.test(inner) ? undefined : inner;
}

/** The tests (`test name ...` at the start of a line) of a tcltest file, in file order. */
export function findTests(text: string): FoundTest[] {
  const lines = text.split(/\r\n|\n|\r/);
  // Offset of the start of each line, to map offsets back to lines.
  const starts: number[] = [];
  const eol = /\r\n|\n|\r/g;
  starts.push(0);
  for (let m = eol.exec(text); m; m = eol.exec(text)) {
    starts.push(m.index + m[0].length);
  }
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  };

  const found: FoundTest[] = [];
  const seen = new Set<string>();
  for (let n = 0; n < lines.length; n++) {
    const m = TEST_COMMAND.exec(lines[n]);
    if (!m) {
      continue;
    }
    const wordStart = starts[n] + m[0].length;
    const end = endOfCommand(text, wordStart);
    const name = literalWord(text.slice(wordStart, skipWord(text, wordStart)));
    const endLine = Math.max(n, lineOf(Math.max(starts[n], end - 1)));
    if (name !== undefined && name !== '' && !seen.has(name)) {
      seen.add(name);
      found.push({ name, line: n, endLine });
    }
    n = endLine;
  }
  return found;
}

// ------------------------------------------------------------ Command line

/** Escapes `\ * ? [ ]` so that `string match` takes the name literally. */
export function escapeGlob(name: string): string {
  return name.replace(/[\\*?[\]]/g, (c) => `\\${c}`);
}

/** One element of a Tcl list. */
function listElement(s: string): string {
  if (s !== '' && !/[\s{}"\\;$[\]]/.test(s)) {
    return s;
  }
  let depth = 0;
  let balanced = s !== '';
  for (const ch of s) {
    if (ch === '{') {
      depth++;
    } else if (ch === '}' && --depth < 0) {
      balanced = false;
    }
  }
  if (balanced && depth === 0 && !s.endsWith('\\') && !/\\[\r\n]/.test(s)) {
    return `{${s}}`;
  }
  return s.replace(/[\s{}"\\;$[\]]/g, (c) => (c === '\n' ? '\\n' : c === '\t' ? '\\t' : c === '\r' ? '\\r' : `\\${c}`));
}

/** The `-match` value (a Tcl list of glob patterns) selecting exactly these tests. */
export function matchPattern(names: string[]): string {
  return names.map((n) => listElement(escapeGlob(n))).join(' ');
}

/** Arguments after the test file: `-match` only for a subset of the tests. */
export function testArguments(names?: string[]): string[] {
  const args: string[] = [];
  if (names) {
    args.push('-match', matchPattern(names));
  }
  args.push('-verbose', VERBOSE_LEVELS);
  return args;
}

/** Glob (`**`, `*`, `?`, `{a,b}`) to a regular expression on a `/` separated relative path. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      re += '(?:';
    } else if (c === '}') {
      re += ')';
    } else if (c === ',' && /\{[^}]*$/.test(glob.slice(0, i))) {
      re += '|';
    } else {
      re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

// ----------------------------------------------------------------- Output

export type TestEvent =
  | { kind: 'start'; name: string }
  | { kind: 'passed'; name: string }
  | { kind: 'skipped'; name: string; reason: string }
  | {
    kind: 'failed';
    name: string;
    /** Raw lines of the failure block (result, error info...). */
    details: string;
    expected?: string;
    actual?: string;
    /** `exact`, `glob`, `regexp`. */
    match?: string;
    /** True when the body raised an error instead of returning a wrong result. */
    error: boolean;
  };

function trimBlank(lines: string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && lines[a].trim() === '') {
    a++;
  }
  while (b > a && lines[b - 1].trim() === '') {
    b--;
  }
  return lines.slice(a, b);
}

function failure(name: string, block: string[]): TestEvent {
  const lines = trimBlank(block);
  const was = lines.findIndex((l) => l.startsWith('---- Result was:'));
  const should = lines.findIndex((l) => l.startsWith('---- Result should have been'));
  const ev: TestEvent = { kind: 'failed', name, details: lines.join('\n'), error: false };
  if (was >= 0 && should > was) {
    ev.actual = lines.slice(was + 1, should).join('\n');
    let stop = lines.length;
    for (let i = should + 1; i < lines.length; i++) {
      if (lines[i].startsWith('---- ')) {
        stop = i;
        break;
      }
    }
    ev.expected = lines.slice(should + 1, stop).join('\n');
    ev.match = /\((\w+) matching\)/.exec(lines[should])?.[1];
  } else {
    ev.error = lines.some((l) => l.startsWith('---- Test generated error'));
  }
  return ev;
}

/**
 * Reads the output of `tclsh file.test -verbose {pass skip start error}`. Feed
 * it chunks as they arrive; `feed` and `flush` return the events completed.
 */
export class TcltestOutputParser {
  private pending = '';
  private current: string | undefined;
  private block: string[] | undefined;

  feed(chunk: string): TestEvent[] {
    const text = this.pending + chunk;
    // A chunk cut after a CR may be the first half of CRLF: wait for the next one.
    if (text.endsWith('\r')) {
      this.pending = text;
      return [];
    }
    const lines = text.split(/\r\n|\n|\r/);
    this.pending = lines.pop() ?? '';
    const events: TestEvent[] = [];
    for (const line of lines) {
      this.line(line, events);
    }
    return events;
  }

  /** Call at the end of the output: handles a last line without newline. */
  flush(): TestEvent[] {
    const events: TestEvent[] = [];
    const lines = this.pending.split(/\r\n|\n|\r/);
    this.pending = '';
    if (lines[lines.length - 1] === '') {
      lines.pop();
    }
    for (const line of lines) {
      this.line(line, events);
    }
    return events;
  }

  private line(line: string, events: TestEvent[]): void {
    const cur = this.current;
    if (this.block && cur !== undefined) {
      if (line === `==== ${cur} FAILED`) {
        events.push(failure(cur, this.block));
        this.block = undefined;
        this.current = undefined;
      } else {
        this.block.push(line);
      }
      return;
    }
    let m = /^---- (.*) start$/.exec(line);
    if (m) {
      this.current = m[1];
      events.push({ kind: 'start', name: m[1] });
      return;
    }
    m = /^\+\+\+\+ (.*) PASSED$/.exec(line);
    if (m) {
      events.push({ kind: 'passed', name: m[1] });
      this.current = undefined;
      return;
    }
    m = /^\+\+\+\+ (.*?) SKIPPED: (.*)$/.exec(line);
    if (m) {
      events.push({ kind: 'skipped', name: m[1], reason: m[2] });
      return;
    }
    if (cur !== undefined && line === `==== ${cur} FAILED`) {
      events.push(failure(cur, []));
      this.current = undefined;
    } else if (cur !== undefined && line.startsWith(`==== ${cur} `) && line.endsWith(' FAILED')) {
      this.block = [];
    }
  }
}
