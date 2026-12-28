// Where a breakpoint set on a line without a command goes. No `vscode` import: unit tested.

const DEFINITION = /^\s*((::)?(oo::(define|objdefine)\s+\S+\s+)?((itcl::)?(proc|body|configbody)|method|constructor|destructor|self\s+method)\s|\}\s*\{\s*$)/;

const indent = (s: string): number => /^\s*/.exec(s)![0].length;
/** The line goes on with the next one (backslash at its end). */
const continues = (s: string | undefined): boolean => s !== undefined && /(^|[^\\])(\\\\)*\\$/.test(s);

/**
 * The line (1-based) for a breakpoint set on `line`: `line` itself, unless it is blank, a comment, only closing
 * braces, or after the end of the file. Then the next command, or the one before when the next is outside the
 * proc or in another branch (`} else {`), or when there is none.
 */
export function breakpointLine(lines: string[], line: number): number {
  const comment: boolean[] = [];
  lines.forEach((s, i) => {
    comment.push(/^\s*#/.test(s) || (i > 0 && comment[i - 1] && continues(lines[i - 1])));
  });
  const closes = (i: number): boolean => /^\s*[}\]][\s}\])"]*;?\s*$/.test(lines[i]);
  const empty = (i: number): boolean => comment[i] || !lines[i].trim();
  const at = line - 1;
  if (at < 0 || (at < lines.length && !empty(at) && !closes(at))) {
    return line;
  }
  for (let i = at; i < lines.length; i++) {
    if (empty(i)) {
      continue;
    }
    if (closes(i)) {
      // The line that opened this block: the nearest one above with its indentation.
      let open = i - 1;
      while (open >= 0 && (empty(open) || closes(open) && indent(lines[open]) !== indent(lines[i]) || indent(lines[open]) > indent(lines[i]))) {
        open--;
      }
      if (open >= 0 && DEFINITION.test(lines[open])) {
        break;
      }
      continue;
    }
    if (/^\s*[}\]]/.test(lines[i])) {
      break;
    }
    return i + 1;
  }
  for (let i = Math.min(at, lines.length) - 1; i >= 0; i--) {
    if (!empty(i) && !closes(i)) {
      while (i > 0 && continues(lines[i - 1])) {
        i--;
      }
      return i + 1;
    }
  }
  return line;
}
