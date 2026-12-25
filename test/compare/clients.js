// Minimal LSP and DAP clients that talk the same way to the Tcl and Python tools.
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A client only sends what the server announces (VS Code does the same).
const NEEDS = {
  'textDocument/documentHighlight': 'documentHighlightProvider', 'textDocument/rename': 'renameProvider',
  'textDocument/prepareTypeHierarchy': 'typeHierarchyProvider', 'textDocument/prepareCallHierarchy': 'callHierarchyProvider',
  'textDocument/signatureHelp': 'signatureHelpProvider', 'textDocument/completion': 'completionProvider',
};

/** Content-Length framed JSON over the stdio of a child process. */
class Framed {
  constructor(cmd, args, opts = {}) {
    this.stderr = '';
    this.child = spawn(cmd, args, { stdio: 'pipe', ...opts });
    this.child.on('error', (e) => { this.stderr += String(e); });
    this.child.stderr.on('data', (d) => { this.stderr += d; });
    this.child.stdin.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    this.child.stdout.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const h = buf.indexOf('\r\n\r\n');
        if (h < 0) return;
        const n = Number(/Content-Length: *(\d+)/i.exec(buf.subarray(0, h).toString())[1]);
        if (buf.length < h + 4 + n) return;
        const msg = JSON.parse(buf.subarray(h + 4, h + 4 + n).toString('utf8'));
        buf = buf.subarray(h + 4 + n);
        this.onMessage(msg);
      }
    });
  }
  send(msg) {
    const b = Buffer.from(JSON.stringify(msg));
    this.child.stdin.write(`Content-Length: ${b.length}\r\n\r\n`);
    this.child.stdin.write(b);
  }
  kill() { this.child.kill('SIGKILL'); }
}

const uriOf = (f) => pathToFileURL(f).toString();

class Lsp {
  constructor(cmd, args, settings) {
    this.settings = settings;
    this.id = 0;
    this.pending = new Map();
    this.notes = [];
    this.versions = new Map();
    this.io = new Framed(cmd, args);
    this.io.onMessage = (m) => this.receive(m);
  }
  receive(m) {
    if (m.method && m.id !== undefined) {
      const items = m.method === 'workspace/configuration' ? m.params.items : undefined;
      const result = items ? items.map((i) => i.section.split('.').reduce((o, k) => (o ?? {})[k], this.settings) ?? null) : null;
      this.io.send({ jsonrpc: '2.0', id: m.id, result });
    } else if (m.method) {
      this.notes.push(m);
    } else {
      this.pending.get(m.id)?.(m);
      this.pending.delete(m.id);
    }
  }
  request(method, params, timeoutMs = 20000) {
    if (NEEDS[method] && !this.capabilities[NEEDS[method]]) {
      return Promise.reject(new Error('unsupported'));
    }
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(t);
        if (m.error) reject(new Error(`${m.error.code} ${m.error.message}`)); else resolve(m.result);
      });
      this.io.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) { this.io.send({ jsonrpc: '2.0', method, params }); }
  async init(folder, initializationOptions) {
    const uri = uriOf(folder);
    const r = await this.request('initialize', {
      processId: process.pid, rootUri: uri, workspaceFolders: [{ uri, name: 'ws' }], initializationOptions,
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true, symbol: {}, workspaceEdit: { documentChanges: true } },
        textDocument: {
          publishDiagnostics: { tagSupport: { valueSet: [1, 2] }, relatedInformation: true },
          hover: { contentFormat: ['markdown'] },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          completion: { completionItem: { snippetSupport: true, documentationFormat: ['markdown'], resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] } }, contextSupport: true },
          signatureHelp: { signatureInformation: { parameterInformation: { labelOffsetSupport: true }, activeParameterSupport: true }, contextSupport: true },
          rename: { prepareSupport: true }, callHierarchy: {}, typeHierarchy: {},
          codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix', 'refactor', 'source'] } } },
        },
      },
    });
    this.capabilities = r.capabilities;
    this.notify('initialized', {});
    this.notify('workspace/didChangeConfiguration', { settings: this.settings });
  }
  open(file, languageId, text) {
    this.versions.set(file, 1);
    this.notify('textDocument/didOpen', { textDocument: { uri: uriOf(file), languageId, version: 1, text } });
  }
  change(file, text) {
    const version = this.versions.get(file) + 1;
    this.versions.set(file, version);
    this.notify('textDocument/didChange', { textDocument: { uri: uriOf(file), version }, contentChanges: [{ text }] });
  }
  /** Diagnostics of a file once none has been published for `quietMs`. */
  async diagnostics(file, since = 0, quietMs = 1500) {
    const mine = () => this.notes.slice(since).filter((n) => n.method === 'textDocument/publishDiagnostics'
      && decodeURIComponent(n.params.uri) === decodeURIComponent(uriOf(file)));
    let n = -1;
    for (let i = 0; i < 6 && (mine().length !== n || !n); i++) {
      n = mine().length;
      await sleep(quietMs);
    }
    return mine().at(-1)?.params.diagnostics ?? [];
  }
  async close() {
    try { await this.request('shutdown', null, 3000); this.notify('exit'); await sleep(100); } catch { /* killed below */ }
    this.io.kill();
  }
}

/** DAP client; `transport` is { send(msg), onMessage, kill() }. */
class Dap {
  constructor(transport) {
    this.io = transport;
    this.seq = 0;
    this.pending = new Map();
    this.messages = [];
    this.cursor = 0;
    transport.onMessage = (m) => {
      this.messages.push(m);
      if (m.type === 'response') {
        this.pending.get(m.request_seq)?.(m);
        this.pending.delete(m.request_seq);
      } else if (m.type === 'request') {
        this.io.send({ type: 'response', seq: ++this.seq, request_seq: m.seq, success: false, command: m.command, message: 'not supported' });
      }
    };
  }
  request(command, args, timeoutMs = 10000) {
    const seq = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout: ${command}`)), timeoutMs);
      this.pending.set(seq, (m) => {
        clearTimeout(t);
        if (m.success) resolve(m.body ?? {}); else reject(new Error(m.message ?? m.body?.error?.format ?? 'failed'));
      });
      this.io.send({ type: 'request', seq, command, arguments: args });
    });
  }
  events(name) { return this.messages.filter((m) => m.type === 'event' && m.event === name).map((m) => m.body ?? {}); }
  /** Next `stopped` (body) or `terminated` ({ended:true}) event not seen yet. */
  async next(timeoutMs = 10000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      while (this.cursor < this.messages.length) {
        const m = this.messages[this.cursor++];
        if (m.type !== 'event') continue;
        if (m.event === 'stopped') return m.body;
        if (m.event === 'terminated') { await sleep(150); return { ended: true }; }
      }
      await sleep(10);
    }
    return { timeout: true };
  }
  output(category) {
    return this.events('output').filter((b) => !category || b.category === category).map((b) => b.output).join('');
  }
  async start(launch, { bps = {}, filters, extra } = {}) {
    this.capabilities = await this.request('initialize', {
      adapterID: 'x', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path', supportsVariableType: true,
    });
    // debugpy sends `initialized` during launch and answers launch after configurationDone.
    const launched = this.request('launch', launch, 20000);
    launched.catch(() => undefined);
    for (let i = 0; i < 1000 && !this.events('initialized').length; i++) await sleep(10);
    const answers = {};
    for (const [f, b] of Object.entries(bps)) {
      try {
        answers[f] = (await this.request('setBreakpoints', { source: { path: f }, breakpoints: b })).breakpoints;
      } catch (e) {
        if (!launch.noDebug) throw e; // debugpy has no breakpoints then
      }
    }
    const def = (this.capabilities.exceptionBreakpointFilters ?? []).filter((f) => f.default).map((f) => f.filter);
    if (!launch.noDebug) await this.request('setExceptionBreakpoints', { filters: filters ?? def });
    if (extra) await extra(this);
    try {
      await this.request('configurationDone');
    } catch (e) {
      if (!launch.noDebug) throw e; // debugpy already runs the program
    }
    await launched;
    return answers;
  }
  async thread() { return (await this.request('threads')).threads[0].id; }
  async frames() { return (await this.request('stackTrace', { threadId: await this.thread() })).stackFrames; }
  async scopes(frameId) { return (await this.request('scopes', { frameId })).scopes; }
  async vars(ref) { return (await this.request('variables', { variablesReference: ref })).variables; }
  async go(command) { await this.request(command, { threadId: await this.thread() }); return this.next(); }
  async close() {
    try { await this.request('disconnect', { terminateDebuggee: true }, 3000); } catch { /* ended */ }
    this.io.kill();
  }
}

function tclDap() {
  const { TclDebugSession } = require(path.join(ROOT, 'out', 'debugger', 'session.js'));
  const s = new TclDebugSession(path.join(ROOT, 'debugger', 'agent.tcl'));
  const t = { send: (m) => s.handleMessage(m), kill: () => s.dispose() };
  s.onDidSendMessage((m) => t.onMessage(m));
  return new Dap(t);
}
const pythonDap = (python) => new Dap(new Framed(python, ['-m', 'debugpy.adapter']));

module.exports = { ROOT, Lsp, tclDap, pythonDap, sleep, uriOf };
