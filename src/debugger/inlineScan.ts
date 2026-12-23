// Adapted from tcl-debug (MIT License), see THIRD_PARTY_NOTICES.md.
/**
 * Inline values: while the program is stopped, VS Code shows the value of
 * the variables used in the code at the end of each line, up to the
 * stopped line. VS Code fetches the values itself (through the debug
 * session): this module only finds where variables appear.
 *
 * Scoping matters: stopped inside a proc, only the lines of that proc are
 * annotated; stopped in global code, the bodies of procs are skipped (a
 * local variable must not show the value of a global one with the same
 * name).
 */

export interface VariableRef {
  /** 0-based line */
  line: number;
  start: number;
  end: number;
  /** Simple local/global name, looked up in the frame's scopes. */
  name?: string;
  /** Anything else ($::ns::v, $arr(key), ${odd name}): evaluated. */
  expression?: string;
}

/** Start of a header with parameters: "proc name ", "method name ", "constructor ". */
const PARAMS_AT = /^\s*(?:proc\s+\S+|(?:(?:::)?oo::define\s+\S+\s+)?method\s+\S+|constructor)\s+/;
const PROC_HEADER = /^\s*(?:proc|method|constructor|destructor|(?:::)?oo::define\s+\S+\s+(?:method|constructor|destructor))\b/;

const NAME = '(?:::)?[A-Za-z0-9_]+(?:::[A-Za-z0-9_]+)*';
const DOLLAR = new RegExp(`(?<!\\\\)\\$(?:\\{([^}]+)\\}|(${NAME})(\\([^)\\s]*\\))?)`, 'g');
const ASSIGN = new RegExp(`(?:^|[;\\[{]|\\s)(?:set|incr|append|lappend|dict\\s+(?:set|lappend|incr|append|unset|update|with))\\s+(${NAME})(?=\\s|$|\\]|;)`, 'g');
const LOOP_VARS = /(?:^|[;[{]|\s)(?:foreach|lmap)\s+(\{[^}]*\}|[A-Za-z_]\w*)\s/g;

/**
 * Body ranges [header, closing line] of procs and methods, by brace
 * counting from the brace that opens the body (the last one of the header
 * line: the parameter list has its own braces).
 */
export function procRanges(lines: string[]): { start: number; end: number }[] {
  const ranges = [];
  for (let i = 0; i < lines.length; i++) {
    if (!PROC_HEADER.test(lines[i]) || !/\{\s*$/.test(lines[i])) {
      continue;
    }
    let depth = 1;
    let end = lines.length - 1;
    scan: for (let j = i + 1; j < lines.length; j++) {
      const text = lines[j];
      for (let k = 0; k < text.length; k++) {
        const c = text[k];
        if (c === '\\') { k++; continue; }
        if (c === '{') { depth++; }
        if (c === '}' && --depth === 0) { end = j; break scan; }
      }
    }
    ranges.push({ start: i, end });
  }
  return ranges;
}

/** Lines whose variables belong to the frame stopped at `stoppedLine`. */
export function scopeLines(lines: string[], stoppedLine: number): number[] {
  const ranges = procRanges(lines);
  // Innermost body containing the stopped line
  const enclosing = ranges
    .filter((r) => r.start <= stoppedLine && stoppedLine <= r.end)
    .sort((a, b) => (b.start - a.start))[0];
  const result: number[] = [];
  const first = enclosing ? enclosing.start : 0;
  for (let line = first; line <= stoppedLine; line++) {
    // Skip nested bodies (other procs) inside the scope
    const nested = ranges.some((r) => r !== enclosing && r.start <= line && line <= r.end
      && (!enclosing || r.start > enclosing.start));
    if (!nested || line === stoppedLine) {
      result.push(line);
    }
  }
  return result;
}

/** Variable references on the given lines, one per name and line. */
export function findVariables(lines: string[], lineNumbers: number[]): VariableRef[] {
  const refs: VariableRef[] = [];
  for (const line of lineNumbers) {
    const text = lines[line] ?? '';
    if (/^\s*#/.test(text)) {
      continue;
    }
    const seen = new Set<string>();
    const add = (start: number, end: number, raw: string, simple: boolean) => {
      if (seen.has(raw)) { return; }
      seen.add(raw);
      refs.push(simple ? { line, start, end, name: raw } : { line, start, end, expression: raw });
    };
    for (const p of headerParams(text)) {
      add(p.start, p.start + p.name.length, p.name, true);
    }
    for (const m of text.matchAll(ASSIGN)) {
      const name = m[1];
      const at = (m.index ?? 0) + m[0].lastIndexOf(name);
      add(at, at + name.length, name, !name.includes('::'));
    }
    for (const m of text.matchAll(LOOP_VARS)) {
      for (const name of m[1].replace(/[{}]/g, ' ').split(/\s+/).filter((n) => /^\w+$/.test(n))) {
        const at = text.indexOf(name, m.index ?? 0);
        add(at, at + name.length, name, true);
      }
    }
    for (const m of text.matchAll(DOLLAR)) {
      const start = m.index ?? 0;
      if (m[1] !== undefined) {
        add(start, start + m[0].length, m[0], false);           // ${odd name}
      } else if (m[3] !== undefined || m[2].includes('::')) {
        add(start, start + m[0].length, m[0], false);           // $arr(key), $::ns::v
      } else {
        add(start + 1, start + m[0].length, m[2], true);        // $name
      }
    }
  }
  return refs;
}

/**
 * Parameter names of a proc/method header line: "proc f {a {b 2} args} {"
 * gives a, b, args (the first word of each element of the parameter list).
 */
function headerParams(text: string): { name: string; start: number }[] {
  const head = PARAMS_AT.exec(text);
  if (!head) { return []; }
  let i = head[0].length;
  let list: string;
  if (text[i] === '{') {
    let depth = 0;
    let j = i;
    for (; j < text.length; j++) {
      if (text[j] === '{') { depth++; }
      if (text[j] === '}' && --depth === 0) { break; }
    }
    list = text.slice(i + 1, j);
    i += 1;
  } else {
    list = /^\S+/.exec(text.slice(i))?.[0] ?? '';
  }
  const params = [];
  // Elements: bare words or {name default}
  for (const m of list.matchAll(/\{\s*(\w+)[^{}]*(?:\{[^}]*\}[^{}]*)*\}|(\w+)/g)) {
    const name = m[1] ?? m[2];
    params.push({ name, start: i + (m.index ?? 0) + m[0].indexOf(name) });
  }
  return params;
}

