// Finding SQLite queries in Tcl text, analysing their variables and building the final SQL.
// Pure functions: no `vscode` import.

export type SqlQuoting = 'braced' | 'quoted';
export type SqlMethod = 'eval' | 'onecolumn' | 'exists' | 'query' | 'query1';

export interface SqlQuery {
  handle: string;
  method: SqlMethod;
  quoting: SqlQuoting;
  start: number;
  sql: string;
  sqlStart: number;
  sqlEnd: number;
  viaVariable?: string;
}

export interface SqlParam {
  name: string;
  prefixes: Array<'$' | ':' | '@'>;
  offsets: number[];
}
export interface TclSubstitution {
  text: string;
  kind: 'variable' | 'command';
  offsets: number[];
}
export interface SqlAnalysis {
  params: SqlParam[];
  substitutions: TclSubstitution[];
}

// ---------------------------------------------------------------- Tcl scanning helpers

/** Index just after the `}` closing the `{` at `i`, or -1. */
function skipBraces(text: string, i: number): number {
  let depth = 0;
  for (let k = i; k < text.length; k++) {
    const c = text[k];
    if (c === '\\') {
      k++;
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) {
        return k + 1;
      }
    }
  }
  return -1;
}

/** Index just after the `"` closing the quote at `i`, or -1. Brackets are skipped as commands. */
function skipQuotes(text: string, i: number): number {
  for (let k = i + 1; k < text.length; k++) {
    const c = text[k];
    if (c === '\\') {
      k++;
    } else if (c === '[') {
      const e = skipBracket(text, k);
      if (e < 0) {
        return -1;
      }
      k = e - 1;
    } else if (c === '"') {
      return k + 1;
    }
  }
  return -1;
}

/** Index just after the `]` closing the `[` at `i`, or -1. Braces and quotes nest as in Tcl. */
function skipBracket(text: string, i: number): number {
  let depth = 0;
  for (let k = i; k < text.length; k++) {
    const c = text[k];
    if (c === '\\') {
      k++;
    } else if (c === '{') {
      const e = skipBraces(text, k);
      if (e < 0) {
        return -1;
      }
      k = e - 1;
    } else if (c === '"') {
      const e = skipQuotes(text, k);
      if (e < 0) {
        return -1;
      }
      k = e - 1;
    } else if (c === '[') {
      depth++;
    } else if (c === ']') {
      depth--;
      if (depth === 0) {
        return k + 1;
      }
    }
  }
  return -1;
}

interface Arg {
  quoting: SqlQuoting;
  sqlStart: number;
  sqlEnd: number;
  /** Index just after the closing delimiter. */
  next: number;
}

/** Parses a braced or quoted word at `j`. */
function parseArg(text: string, j: number): Arg | undefined {
  if (text[j] === '{') {
    const e = skipBraces(text, j);
    return e < 0 ? undefined : { quoting: 'braced', sqlStart: j + 1, sqlEnd: e - 1, next: e };
  }
  if (text[j] === '"') {
    const e = skipQuotes(text, j);
    return e < 0 ? undefined : { quoting: 'quoted', sqlStart: j + 1, sqlEnd: e - 1, next: e };
  }
  return undefined;
}

const HANDLE_RE = /(\$)?((?:::)?(?:[A-Za-z_]\w*::)*[A-Za-z0-9_]+)(?=[ \t])/y;
const DB_NAME_RE = /^[A-Za-z0-9_]*(?:(?<![A-Za-z])db(?![a-z])|db(?![\w])|(?<![A-Z])D[bB](?![a-z]))[A-Za-z0-9_]*$/;
const METHOD_RE = /[ \t]+(eval|onecolumn|exists|query1|query)(?=[ \t])/y;
const OPTION_RE = /[ \t]+-\S*/y;
const SET_RE = /set[ \t]+([A-Za-z0-9_:]+)[ \t]+(?=[{"])/y;
const SQLITE3_RE = /(?:^|[;[{])[ \t]*sqlite3[ \t]+([^\s;\]}]+)/gm;

function stripColons(name: string): string {
  return name.startsWith('::') ? name.slice(2) : name;
}

function isCommentLine(text: string, pos: number): boolean {
  const ls = pos === 0 ? 0 : text.lastIndexOf('\n', pos - 1) + 1;
  let k = ls;
  while (k < pos && (text[k] === ' ' || text[k] === '\t')) {
    k++;
  }
  return text[k] === '#';
}

/** Finds `db eval|onecolumn|exists|query|query1` calls with a literal or `set`-resolved SQL argument. */
export function findQueries(text: string): SqlQuery[] {
  const handles = new Set<string>();
  SQLITE3_RE.lastIndex = 0;
  for (let m = SQLITE3_RE.exec(text); m; m = SQLITE3_RE.exec(text)) {
    handles.add(stripColons(m[1]));
  }
  const sets: Array<{ name: string; start: number; arg: Arg }> = [];
  const out: SqlQuery[] = [];

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const lineStart = i === 0 || text[i - 1] === '\n';
    if (!lineStart && c !== ';' && c !== '[' && c !== '{') {
      continue;
    }
    // A delimiter at the line start gives two command starts: the line itself and what follows it.
    const starts: number[] = [];
    if (lineStart) {
      starts.push(i);
    }
    if (c === ';' || c === '[' || c === '{') {
      starts.push(i + 1);
    }
    for (let p of starts) {
    while (text[p] === ' ' || text[p] === '\t') {
      p++;
    }
    if (isCommentLine(text, p)) {
      continue;
    }

    SET_RE.lastIndex = p;
    const sm = SET_RE.exec(text);
    if (sm) {
      const arg = parseArg(text, p + sm[0].length);
      if (arg) {
        sets.push({ name: stripColons(sm[1]), start: p, arg });
      }
      continue;
    }

    HANDLE_RE.lastIndex = p;
    const hm = HANDLE_RE.exec(text);
    if (!hm) {
      continue;
    }
    const name = hm[2];
    const last = name.slice(name.lastIndexOf(':') + 1);
    if (!DB_NAME_RE.test(last) && !handles.has(stripColons(name))) {
      continue;
    }
    let q = p + hm[0].length;
    METHOD_RE.lastIndex = q;
    const mm = METHOD_RE.exec(text);
    if (!mm) {
      continue;
    }
    const method = mm[1] as SqlMethod;
    q += mm[0].length;
    if (method === 'eval' || method === 'query' || method === 'query1') {
      for (;;) {
        OPTION_RE.lastIndex = q;
        const om = OPTION_RE.exec(text);
        if (!om) {
          break;
        }
        q += om[0].length;
      }
    }
    while (text[q] === ' ' || text[q] === '\t') {
      q++;
    }
    const handle = hm[0];
    const base = { handle, method, start: p };
    const arg = parseArg(text, q);
    if (arg) {
      out.push({
        ...base, quoting: arg.quoting, sql: text.slice(arg.sqlStart, arg.sqlEnd),
        sqlStart: arg.sqlStart, sqlEnd: arg.sqlEnd,
      });
      if (arg.quoting === 'braced') {
        i = arg.sqlEnd - 1;
      }
      continue;
    }
    if (text[q] === '$') {
      const vm = /\$(?:([A-Za-z0-9_:]+)|\{([^}]+)\})(?=[\s;\]}]|$)/y;
      vm.lastIndex = q;
      const v = vm.exec(text);
      if (v) {
        const vname = v[1] ?? v[2];
        const key = stripColons(vname);
        for (let s = sets.length - 1; s >= 0; s--) {
          if (sets[s].name === key && sets[s].start < p) {
            const a = sets[s].arg;
            out.push({
              ...base, quoting: a.quoting, sql: text.slice(a.sqlStart, a.sqlEnd),
              sqlStart: a.sqlStart, sqlEnd: a.sqlEnd, viaVariable: vname,
            });
            break;
          }
        }
      }
    }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------- SQL analysis

/** End index of the skipped SQL region (string, quoted identifier, comment) starting at `i`, or -1. */
function skipRegion(sql: string, i: number): number {
  const c = sql[i];
  if (c === "'" || c === '"' || c === '`' || c === '[') {
    const e = sql.indexOf(c === '[' ? ']' : c, i + 1);
    return e < 0 ? sql.length : e + 1;
  }
  if (c === '-' && sql[i + 1] === '-') {
    const e = sql.indexOf('\n', i);
    return e < 0 ? sql.length : e;
  }
  if (c === '/' && sql[i + 1] === '*') {
    const e = sql.indexOf('*/', i + 2);
    return e < 0 ? sql.length : e + 2;
  }
  return -1;
}

interface RawSub extends TclSubstitution {
  start: number;
  end: number;
}

/** Tcl substitutions of quoted SQL, in text order. */
function scanSubstitutions(sql: string): RawSub[] {
  const subs: RawSub[] = [];
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === '\\') {
      i++;
    } else if (c === '$') {
      let end = -1;
      if (sql[i + 1] === '{') {
        const e = sql.indexOf('}', i + 2);
        end = e < 0 ? -1 : e + 1;
      } else {
        const m = /(?:[A-Za-z0-9_]|::)+/y;
        m.lastIndex = i + 1;
        const r = m.exec(sql);
        if (r) {
          end = i + 1 + r[0].length;
          if (sql[end] === '(') {
            let depth = 0;
            for (let k = end; k < sql.length; k++) {
              if (sql[k] === '(') {
                depth++;
              } else if (sql[k] === ')' && --depth === 0) {
                end = k + 1;
                break;
              }
            }
          }
        }
      }
      if (end > 0) {
        subs.push({ text: sql.slice(i, end), kind: 'variable', offsets: [i], start: i, end });
        i = end - 1;
      }
    } else if (c === '[') {
      const end = skipBracket(sql, i);
      if (end > 0) {
        subs.push({ text: sql.slice(i, end), kind: 'command', offsets: [i], start: i, end });
        i = end - 1;
      }
    }
  }
  return subs;
}

export function analyzeSql(sql: string, quoting: SqlQuoting): SqlAnalysis {
  const params: SqlParam[] = [];
  const addParam = (name: string, prefix: '$' | ':' | '@', offset: number): void => {
    let p = params.find((x) => x.name === name);
    if (!p) {
      p = { name, prefixes: [], offsets: [] };
      params.push(p);
    }
    if (!p.prefixes.includes(prefix)) {
      p.prefixes.push(prefix);
    }
    p.offsets.push(offset);
  };
  const nameAt = (i: number): string | undefined => {
    const m = /(?:[A-Za-z0-9_]|::)+(?:\([^)]*\))?/y;
    m.lastIndex = i;
    return m.exec(sql)?.[0];
  };

  const rawSubs = quoting === 'quoted' ? scanSubstitutions(sql) : [];
  let si = 0;
  for (let i = 0; i < sql.length;) {
    if (quoting === 'quoted') {
      while (si < rawSubs.length && rawSubs[si].end <= i) {
        si++;
      }
      if (si < rawSubs.length && rawSubs[si].start <= i) {
        i = rawSubs[si].end;
        continue;
      }
    }
    const c = sql[i];
    if (quoting === 'quoted' && c === '\\') {
      if (sql[i + 1] === '$') {
        const n = nameAt(i + 2);
        if (n) {
          addParam(n, '$', i + 1);
          i += 2 + n.length;
          continue;
        }
      }
      i += 2;
      continue;
    }
    const r = skipRegion(sql, i);
    if (r >= 0) {
      i = r;
      continue;
    }
    if (c === ':' && sql[i + 1] === ':') {
      i += 2;
      continue;
    }
    if ((c === ':' || c === '@' || (c === '$' && quoting === 'braced'))) {
      const n = nameAt(i + 1);
      if (n) {
        addParam(n, c, i);
        i += 1 + n.length;
        continue;
      }
    }
    i++;
  }

  const substitutions: TclSubstitution[] = [];
  for (const s of rawSubs) {
    const prev = substitutions.find((x) => x.text === s.text);
    if (prev) {
      prev.offsets.push(s.start);
    } else {
      substitutions.push({ text: s.text, kind: s.kind, offsets: [s.start] });
    }
  }
  return { params, substitutions };
}

export function buildSql(sql: string, quoting: SqlQuoting, values: Record<string, string>): string {
  if (quoting === 'braced') {
    return sql;
  }
  const subs = scanSubstitutions(sql);
  let out = '';
  let si = 0;
  for (let i = 0; i < sql.length;) {
    if (si < subs.length && subs[si].start === i) {
      out += values[subs[si].text] ?? '';
      i = subs[si].end;
      si++;
      continue;
    }
    const c = sql[i];
    if (c !== '\\') {
      out += c;
      i++;
      continue;
    }
    const n = sql[i + 1];
    if (n === undefined) {
      out += '\\';
      i++;
    } else if (n === '\n') {
      i += 2;
      while (sql[i] === ' ' || sql[i] === '\t') {
        i++;
      }
      out += ' ';
    } else {
      out += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n;
      i += 2;
    }
  }
  return out;
}

const TX_RE = /^(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const LEADING_RE = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))*/;

/** Statements of the SQL (split on `;` outside strings, identifiers and comments). */
function splitStatements(sql: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (let i = 0; i < sql.length;) {
    const r = skipRegion(sql, i);
    if (r >= 0) {
      i = r;
    } else if (sql[i] === ';') {
      parts.push(sql.slice(from, i));
      from = ++i;
    } else {
      i++;
    }
  }
  parts.push(sql.slice(from));
  return parts;
}

export function hasTransactionControl(sql: string): boolean {
  // The body of CREATE TRIGGER ... BEGIN ...; END holds `;` and ends with END:
  // those pieces are not statements of their own.
  let inTrigger = false;
  for (const s of splitStatements(sql)) {
    const head = s.replace(LEADING_RE, '');
    if (inTrigger) {
      if (/^END\b/i.test(head)) {
        inTrigger = false;
      }
      continue;
    }
    if (TRIGGER_RE.test(head)) {
      inTrigger = true;
      continue;
    }
    if (TX_RE.test(head)) {
      return true;
    }
  }
  return false;
}

const TRIGGER_RE = /^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i;

/** The SQL up to (not including) the first `;` outside strings, identifiers and comments. */
export function firstStatement(sql: string): string {
  return splitStatements(sql)[0];
}
