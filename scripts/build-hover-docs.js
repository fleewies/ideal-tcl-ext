#!/usr/bin/env node
// Generates resources/docs/tcl86.json (the hover documentation database) from the Tcl/Tk 8.6 manual pages in nroff
// format. The output is committed; run this script only to refresh it.
//
//   node scripts/build-hover-docs.js <dir with the *.n or *.3tcl/*.3tk (optionally .gz) pages>... [--out file]
//
// Sources: the "doc" folders of the Tcl and Tk 8.6.x source tarballs (*.n), or the pages of the Debian packages
// tcl8.6-doc and tk8.6-doc (`dpkg-deb -x`, folder usr/share/man/man3). Only pages whose title says "Built-In Commands"
// are used. See docs/specs/hover-docs.md for the shape of the output.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAX_SUMMARY = 320;
const MAX_SYNTAX = 10;

function readPage(file) {
  const buf = fs.readFileSync(file);
  return (file.endsWith('.gz') ? zlib.gunzipSync(buf) : buf).toString('utf8').replace(/\r\n/g, '\n');
}

/** nroff escapes -> plain text. */
function unescape(s) {
  return s
    .replace(/\\\(em/g, '\u2014').replace(/\\\(en/g, '\u2013').replace(/\\\(bu/g, '\u2022')
    .replace(/\\\(co/g, '\u00a9').replace(/\\\(->/g, '\u2192').replace(/\\\(fm/g, "'")
    .replace(/\\\*\(lq/g, '"').replace(/\\\*\(rq/g, '"').replace(/\\\(lq/g, '"').replace(/\\\(rq/g, '"')
    .replace(/\\\(aq/g, "'").replace(/\\\(dq/g, '"')
    .replace(/\\-/g, '-').replace(/\\e/g, '\u0001').replace(/\\\\/g, '\u0001')
    .replace(/\\&/g, '').replace(/\\\|/g, '').replace(/\\\^/g, '').replace(/\\0/g, ' ').replace(/\\ /g, ' ')
    .replace(/\\\//g, '').replace(/\\,/g, '').replace(/\\c\n?/g, '').replace(/\\"[^\n]*/g, '')
    .replace(/\u0001/g, '\\');
}

/** Syntax line: no font changes at all. */
function plain(s) {
  return unescape(s).replace(/\\f[BIRP]/g, '').replace(/\s+/g, ' ').trim();
}

/** Prose: bold becomes code, italic becomes emphasis. */
function prose(s) {
  const parts = unescape(s).split(/(\\f[BIRP])/);
  let font = 'R';
  let out = '';
  for (const p of parts) {
    const m = /^\\f([BIRP])$/.exec(p);
    if (m) { font = m[1] === 'P' ? 'R' : m[1]; continue; }
    if (!p) continue;
    const t = p.trim();
    if (font === 'B' && t) out += p.replace(t, '`' + t.replace(/`/g, "'") + '`');
    else if (font === 'I' && t) out += p.replace(t, '_' + t.replace(/_/g, '\\_') + '_');
    else out += p;
  }
  return out.replace(/\s+/g, ' ').replace(/`\s*`/g, '').trim();
}

/** Inline macros (.QW "x" ?punct?, .PQ, .QR) are folded into the text. */
function inlineMacros(line) {
  let m = /^\.(QW|PQ|QR)\s+(.*)$/.exec(line);
  if (!m) return line;
  const args = (m[2].match(/"[^"]*"|\S+/g) || []).map((a) => a.replace(/^"|"$/g, ''));
  const body = args[0] || '';
  const tail = args[1] || '';
  if (m[1] === 'PQ') return ' (\u201c' + body + '\u201d' + tail + ')' + (args[2] || '');
  return '\u201c' + body + '\u201d' + tail;
}

function truncate(s, n) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  const dot = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\u201d'));
  if (dot > n * 0.4) return cut.slice(0, dot + 1);
  return cut.replace(/\s+\S*$/, '') + '\u2026';
}

/** The text lines of the paragraph that starts at lines[i] (stops at the next macro that is not inline). */
function paragraph(lines, i) {
  let buf = '';
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l === '.' || l.startsWith("'\\\"") || l.startsWith('.\\"')) continue;
    if (/^\.(QW|PQ|QR)\s/.test(l)) { buf += ' ' + inlineMacros(l); continue; }
    if (l.startsWith('.')) {
      if (/^\.(VS|VE|br|sp)\b/.test(l) && !buf) continue;
      if (/^\.(VS|VE)\b/.test(l)) continue;
      break;
    }
    buf += ' ' + l;
  }
  return buf.trim();
}

function parsePage(text, file) {
  const lines = text.split('\n');
  const th = lines.find((l) => l.startsWith('.TH '));
  if (!th) return null;
  const targs = (th.slice(4).match(/"[^"]*"|\S+/g) || []).map((a) => a.replace(/^"|"$/g, ''));
  const title = targs[4] || '';
  const kind = /^(Tcl Built-In Commands|TclOO Commands)/i.test(title) ? 'tcl' : /^Tk (Built-In Commands|Themed Widget)/i.test(title) ? 'tk' : '';
  if (!kind) return null;
  const page = path.basename(file).replace(/\.gz$/, '').replace(/\.(n|3tcl|3tk)$/, '');
  const sections = {};
  let cur = '';
  lines.forEach((l, i) => {
    const m = /^\.SH\s+"?([^"]*)"?\s*$/.exec(l);
    if (m) { cur = m[1].trim(); sections[cur] = { start: i + 1, end: lines.length }; }
    else if (/^\.SH\b/.test(l) && cur && sections[cur].end === lines.length) { /* malformed */ }
    if (m) {
      for (const k of Object.keys(sections)) if (k !== cur && sections[k].end === lines.length) sections[k].end = i;
    }
  });
  const sect = (n) => (sections[n] ? lines.slice(sections[n].start, sections[n].end) : []);
  const nameLine = sect('NAME').find((l) => !l.startsWith('.')) || '';
  const nm = /^(.*?)\s+\\-\s+(.*)$/.exec(nameLine);
  if (!nm) return null;
  const names = nm[1].split(',').map((n) => plain(n)).filter(Boolean);
  const oneLine = prose(nm[2]);

  const syntax = [];
  let standard = false; // inside .SO ... .SE: the standard options of a widget, not syntax
  for (const l of sect('SYNOPSIS')) {
    if (/^\.S[OE]\b/.test(l)) standard = l.startsWith('.SO');
    if (standard || l.startsWith('.')) continue;
    const s = plain(l);
    if (s && syntax.length < MAX_SYNTAX) syntax.push(s);
  }
  const desc = sect('DESCRIPTION');
  let first = '';
  for (let i = 0; i < desc.length; i++) {
    if (desc[i].startsWith('.') && !/^\.(QW|PQ|QR)\s/.test(desc[i])) continue;
    first = paragraph(desc, i);
    if (first) break;
  }
  return { kind, page, names, oneLine, syntax, first: prose(first), lines, sections, desc, sect };
}

/** Sub-commands: ".TP" followed by a tag line "\fBcmd sub\fR args", then a "." line and the description. */
function subcommands(p, cmd) {
  const out = {};
  const L = p.desc;
  for (let i = 0; i < L.length - 1; i++) {
    if (L[i] !== '.TP' && !/^\.TP\s/.test(L[i])) continue;
    const tag = L[i + 1];
    if (tag.startsWith('.')) continue;
    const syn = plain(tag);
    const m = /^(\S+)\s+([A-Za-z][\w-]*)(\s|$)/.exec(syn);
    if (!m || m[1] !== cmd) continue;
    // The word must be literal (bold), not a placeholder such as "\\fIms".
    if (!new RegExp('^' + cmd.replace(/[^\\w]/g, '.') + '\\s+' + m[2]).test(plain(tag.split('\\fI')[0]))) continue;
    // Description: skip the lone "." line.
    let j = i + 2;
    while (j < L.length && (L[j] === '.' || /^\.(VS|VE)\b/.test(L[j]))) j++;
    const sum = truncate(prose(paragraph(L, j)), MAX_SUMMARY);
    // Several tags can share one description (a run of .TP lines).
    const key = m[2];
    if (!out[key]) out[key] = { syntax: [syn], summary: sum };
    else if (out[key].syntax.length < 4 && !out[key].syntax.includes(syn)) out[key].syntax.push(syn);
  }
  return out;
}

/** Widget commands: ".TP" with a tag "\fIpathName \fBmethod\fR ...". */
function widgetMethods(p) {
  const out = {};
  const L = p.sect('WIDGET COMMAND');
  for (let i = 0; i < L.length - 1; i++) {
    if (L[i] !== '.TP') continue;
    const syn = plain(L[i + 1]);
    const m = /^pathName\s+([A-Za-z][\w-]*)(\s|$)/.exec(syn);
    if (!m) continue;
    let j = i + 2;
    while (j < L.length && (L[j] === '.' || /^\.(VS|VE)\b/.test(L[j]))) j++;
    if (!out[m[1]]) out[m[1]] = { syntax: [syn], summary: truncate(prose(paragraph(L, j)), MAX_SUMMARY) };
  }
  return out;
}

/** Options: ".OP -name dbName dbClass" (or .OOP) followed by the description. */
function options(lines) {
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^\.O?OP\s+(\\?-\S+)\s+(\S+)\s+(\S+)/.exec(lines[i]);
    if (!m) continue;
    const name = plain(m[1]);
    out[name] = truncate(prose(paragraph(lines, i + 1)), MAX_SUMMARY);
  }
  return out;
}

function standardOptionsOf(lines) {
  const out = [];
  let on = false;
  for (const l of lines) {
    if (l.startsWith('.SO')) { on = true; continue; }
    if (l.startsWith('.SE')) break;
    if (on) for (const t of l.split('\t')) { const n = plain(t); if (n.startsWith('-')) out.push(n); }
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  let outFile = path.join(__dirname, '..', 'resources', 'docs', 'tcl86.json');
  const dirs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') outFile = args[++i];
    else dirs.push(args[i]);
  }
  if (!dirs.length) {
    console.error('usage: build-hover-docs.js <manual pages dir>... [--out file]');
    process.exit(2);
  }
  const files = [];
  for (const d of dirs) {
    for (const f of fs.readdirSync(d).sort()) {
      if (/\.(n|3tcl|3tk)(\.gz)?$/.test(f) && !/^(Tcl_|Tk_|Ttk_)/.test(f)) files.push(path.join(d, f));
    }
  }
  const db = { version: '8.6', commands: {}, widgets: {}, options: {} };
  for (const f of files) {
    const p = parsePage(readPage(f), f);
    if (!p) continue;
    const optLines = p.lines;
    if (p.page === 'options') {
      db.options = options(optLines);
      continue;
    }
    if (p.page === 'ttk_widget') p.names = ['ttk::widget'];
    for (const name of p.names) {
      if (!/^[\w:.]+$/.test(name)) continue;
      const isWidget = p.kind === 'tk' && !/^tk_/.test(name) && (p.page === 'ttk_widget'
        || (name.replace(/::/g, '_') === p.page && p.syntax.some((s) => /pathName/.test(s))));
      const entry = {
        kind: p.kind, page: p.page, summary: p.oneLine,
        syntax: p.syntax, description: truncate(p.first, MAX_SUMMARY),
      };
      const subs = subcommands(p, name);
      if (Object.keys(subs).length) entry.subcommands = subs;
      if (isWidget) {
        const own = options(optLines);
        const widget = { page: p.page, methods: widgetMethods(p), options: own,
          standard: standardOptionsOf(optLines) };
        db.widgets[name] = widget;
        delete entry.subcommands;
      }
      db.commands[name] = entry;
    }
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(db) + '\n');
  const n = Object.keys(db.commands).length;
  console.log(`${n} commands, ${Object.keys(db.widgets).length} widgets, ${Object.keys(db.options).length} standard options -> ${outFile}`);
}

main();
