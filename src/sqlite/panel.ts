// The SQLite query webview: HTML, CSP and the in-page script. Messages only; the
// webview never runs anything itself.
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ParamType, RunMode, RunResult } from './runner';

export const PANEL_VIEW_TYPE = 'tcl.sqliteQuery';

export interface PanelParam { name: string; label: string; type: ParamType; value: string }
export interface PanelSub { text: string; value: string }

/** State sent to the page when it is created. */
export interface PanelInit {
  database: string;
  message?: string;
  params: PanelParam[];
  subs: PanelSub[];
  mode: RunMode;
  sql: string;
  result?: RunResult;
  maxRows?: number;
}

/** Messages from the page. */
export type PanelMessage =
  | { type: 'run'; params: Array<{ name: string; value: string; type: ParamType }>;
      substitutions: Record<string, string>; mode: RunMode; explain: boolean }
  | { type: 'preview'; substitutions: Record<string, string> }
  | { type: 'changeDatabase' };

// Typed here, executed in the webview (see `pageHtml`): the DOM is `any`.
declare const document: any;
declare const acquireVsCodeApi: any;

function webviewMain(): void {
  const api = acquireVsCodeApi();
  const init = JSON.parse(document.getElementById('init').textContent);
  const root = document.getElementById('root');

  function el(tag: string, props?: Record<string, any>, text?: string): any {
    const e = document.createElement(tag);
    for (const k of Object.keys(props ?? {})) {
      e[k] = (props as any)[k];
    }
    if (text !== undefined) {
      e.textContent = text;
    }
    return e;
  }
  function add(parent: any, ...children: any[]): any {
    for (const c of children) {
      parent.appendChild(c);
    }
    return parent;
  }

  const dbPath = el('code', { className: 'path' }, init.database || '(none)');
  const dbMsg = el('div', { className: 'msg' }, init.message || '');
  add(root,
    add(el('section'), el('h3', {}, 'Database'),
      add(el('div', { className: 'row' }, ''), dbPath,
        add(el('button', { type: 'button' }, 'Change...'))), dbMsg));
  root.querySelector('button').addEventListener('click', () => api.postMessage({ type: 'changeDatabase' }));

  const rows: any[] = [];
  const table = el('table', { className: 'vars' });
  for (const p of init.params) {
    const type = el('select');
    for (const t of ['auto', 'text', 'integer', 'real', 'null']) {
      add(type, el('option', { value: t, selected: t === p.type }, t));
    }
    const input = el('input', { type: 'text', value: p.value, disabled: p.type === 'null' });
    type.addEventListener('change', () => { input.disabled = type.value === 'null'; });
    rows.push({ kind: 'param', name: p.name, type, input });
    add(table, add(el('tr'), add(el('td'), el('code', {}, p.label)), add(el('td'), type), add(el('td'), input)));
  }
  for (const s of init.subs) {
    const input = el('input', { type: 'text', value: s.value });
    rows.push({ kind: 'sub', text: s.text, input });
    add(table, add(el('tr'), add(el('td'), el('code', {}, s.text)),
      add(el('td'), el('span', { className: 'tag' }, 'Tcl')), add(el('td'), input)));
  }
  if (rows.length > 0) {
    add(root, add(el('section'), el('h3', {}, 'Variables'), table));
  }

  const sqlBox = el('pre', { className: 'sql' }, init.sql);
  add(root, add(el('section'), el('h3', {}, 'SQL'), sqlBox));

  const mode = el('select');
  for (const [v, l] of [['readonly', 'Read only'], ['rollback', 'Run and roll back'], ['commit', 'Apply changes']]) {
    add(mode, el('option', { value: v, selected: v === init.mode }, l));
  }
  const runBtn = el('button', { type: 'button' }, 'Run');
  const explainBtn = el('button', { type: 'button', className: 'secondary' }, 'Explain query plan');
  add(root, add(el('section'), add(el('div', { className: 'row' }), el('label', {}, 'Mode '), mode, runBtn, explainBtn)));

  const out = el('section', { className: 'result' });
  add(root, out);

  function subsValues(): Record<string, string> {
    const r: Record<string, string> = {};
    for (const x of rows) {
      if (x.kind === 'sub') {
        r[x.text] = x.input.value;
      }
    }
    return r;
  }
  function run(explain: boolean): void {
    api.postMessage({
      type: 'run',
      params: rows.filter((x) => x.kind === 'param')
        .map((x) => ({ name: x.name, value: x.input.value, type: x.type.value })),
      substitutions: subsValues(),
      mode: mode.value,
      explain,
    });
  }
  runBtn.addEventListener('click', () => run(false));
  explainBtn.addEventListener('click', () => run(true));
  for (const x of rows) {
    x.input.addEventListener('keydown', (ev: any) => { if (ev.key === 'Enter') { run(false); } });
    if (x.kind === 'sub') {
      x.input.addEventListener('input', () => api.postMessage({ type: 'preview', substitutions: subsValues() }));
    }
  }

  function renderPlan(set: any): any {
    const children: Record<string, any[]> = {};
    for (const r of set.rows) {
      (children[r[1]] = children[r[1]] || []).push(r);
    }
    function build(parent: string): any {
      const ul = el('ul', { className: 'plan' });
      for (const r of children[parent] || []) {
        add(ul, add(el('li'), el('span', {}, r[3]), build(r[0])));
      }
      return ul;
    }
    const ids = new Set(set.rows.map((r: any) => r[0]));
    const top = set.rows.filter((r: any) => !ids.has(r[1])).map((r: any) => r[1]);
    const ul = el('ul', { className: 'plan' });
    for (const parent of new Set(top) as any) {
      add(ul, ...build(parent).childNodes);
    }
    return ul;
  }

  function renderResult(res: any, maxRows?: number, hint?: string): void {
    out.textContent = '';
    if (!res.ok) {
      add(out, el('div', { className: 'error' }, res.error));
      if (hint) {
        add(out, el('div', { className: 'msg' }, hint));
      }
      return;
    }
    const total = res.results.reduce((n: number, s: any) => n + s.rows.length, 0);
    let line = `${total} ${total === 1 ? 'row' : 'rows'} · ${Number(res.elapsedMs).toFixed(1)} ms`;
    if (res.truncated) {
      line += ` · truncated at ${maxRows}`;
    }
    if (res.changes > 0) {
      line += res.mode === 'rollback' ? ` · ${res.changes} changes rolled back` : ` · ${res.changes} changes`;
    }
    add(out, el('div', { className: 'summary' }, line));
    if (res.explain) {
      for (const s of res.results) {
        add(out, renderPlan(s));
      }
      return;
    }
    if (total === 0) {
      add(out, el('div', { className: 'msg' }, 'No rows'));
    }
    for (const s of res.results) {
      const t = el('table', { className: 'grid' });
      add(t, add(el('tr'), ...s.columns.map((c: string) => el('th', {}, c))));
      for (const r of s.rows) {
        add(t, add(el('tr'), ...r.map((v: string | null) =>
          v === null ? el('td', { className: 'null' }, 'NULL') : el('td', {}, v))));
      }
      add(out, add(el('div', { className: 'scroll' }), t));
    }
  }

  window.addEventListener('message', (ev: any) => {
    const m = ev.data;
    if (m.type === 'result') {
      renderResult(m.result, m.maxRows, m.hint);
    } else if (m.type === 'sql') {
      sqlBox.textContent = m.sql;
    } else if (m.type === 'database') {
      dbPath.textContent = m.database || '(none)';
      dbMsg.textContent = m.message || '';
    }
  });
  if (init.result) {
    renderResult(init.result, init.maxRows);
  }
}
declare const window: any;

const STYLE = `
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 8px 16px; }
h3 { margin: 12px 0 4px; font-size: 1em; text-transform: uppercase; opacity: .7; }
.row { display: flex; gap: 8px; align-items: center; }
.path { word-break: break-all; }
button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; padding: 4px 12px; cursor: pointer; }
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
input, select { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); padding: 3px 6px; }
input[type=text] { width: 28em; max-width: 100%; }
table.vars td { padding: 2px 8px 2px 0; }
.tag { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); padding: 0 6px; border-radius: 8px; font-size: .85em; }
pre.sql { background: var(--vscode-textCodeBlock-background); padding: 8px; white-space: pre-wrap; font-family: var(--vscode-editor-font-family); }
.error { color: var(--vscode-errorForeground); white-space: pre-wrap; }
.msg { opacity: .8; }
.summary { margin: 8px 0; opacity: .85; }
.scroll { overflow: auto; max-height: 60vh; margin-bottom: 12px; }
table.grid { border-collapse: collapse; font-family: var(--vscode-editor-font-family); }
table.grid th, table.grid td { border: 1px solid var(--vscode-panel-border, #8884); padding: 2px 8px; text-align: left; white-space: pre; }
table.grid th { background: var(--vscode-editorWidget-background); position: sticky; top: 0; }
td.null { opacity: .5; font-style: italic; }
ul.plan { list-style: none; padding-left: 18px; margin: 2px 0; }
`;

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function pageHtml(init: PanelInit, cspSource: string): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  const data = JSON.stringify(init).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${escapeHtml(cspSource)} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>SQLite query</title>
<style nonce="${nonce}">${STYLE}</style></head>
<body><div id="root"></div>
<script id="init" type="application/json">${data}</script>
<script nonce="${nonce}">(${webviewMain.toString()})();</script>
</body></html>`;
}

/** Title of the panel for a SQL text. */
export function panelTitle(sql: string): string {
  return `SQL: ${sql.replace(/\s+/g, ' ').trim().slice(0, 30)}`;
}
