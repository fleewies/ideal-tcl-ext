// Script arguments typed as a Tcl list. No `vscode` import (unit tested).
//
// splitArguments is adapted from tcl-debug (MIT License), see
// THIRD_PARTY_NOTICES.md.

/**
 * Splits a command line the way Tcl splits a list: words separated by
 * blanks, "double quotes" and {braces} (nested) group a word, a backslash
 * escapes the next character. Lenient: an unclosed quote or brace runs to
 * the end of the line.
 *     -v "my file.txt" {a {b c}}   →   ["-v", "my file.txt", "a {b c}"]
 */
export function splitArguments(line: string): string[] {
  const words: string[] = [];
  let i = 0;
  const n = line.length;
  const isBlank = (c: string): boolean => /\s/.test(c);
  while (i < n) {
    while (i < n && isBlank(line[i])) {
      i++;
    }
    if (i >= n) {
      break;
    }
    let word = '';
    if (line[i] === '{') {
      let depth = 1;
      i++;
      while (i < n) {
        const c = line[i];
        if (c === '\\' && i + 1 < n) {
          word += c + line[i + 1];
          i += 2;
          continue;
        }
        if (c === '{') {
          depth++;
        } else if (c === '}' && --depth === 0) {
          i++;
          break;
        }
        word += c;
        i++;
      }
    } else if (line[i] === '"') {
      i++;
      while (i < n && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < n) {
          word += unescape(line[i + 1]);
          i += 2;
          continue;
        }
        word += line[i++];
      }
      i++;
    } else {
      while (i < n && !isBlank(line[i])) {
        if (line[i] === '\\' && i + 1 < n) {
          word += unescape(line[i + 1]);
          i += 2;
          continue;
        }
        word += line[i++];
      }
    }
    words.push(word);
  }
  return words;
}

function unescape(c: string): string {
  return ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[c] ?? c;
}

/** Arguments shown back as a Tcl list: words with blanks or braces in braces. */
export function joinArguments(args: string[]): string {
  return args.map((x) => (/[\s{}"]|^$/.test(x) ? `{${x}}` : x)).join(' ');
}

/**
 * Glob pattern of the skipFiles setting for a file or folder, from its path
 * relative to the workspace: `*` matches across folders.
 *     lib/tde3.9.1 (folder)  →  * /lib/tde3.9.1/*   (without the space)
 */
export function skipPattern(relative: string, isFolder: boolean): string {
  const p = relative.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return isFolder ? `*/${p}/*` : `*/${p}`;
}
