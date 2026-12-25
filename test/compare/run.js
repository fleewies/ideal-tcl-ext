// Compares the Tcl tools of this extension with those of the Python extension, action by action:
//   node test/compare/run.js --python <python with debugpy> --pyright <…/pyright/langserver.index.js> [--out report.md]
// See README.md. It reports differences and does not fail on them: they are choices to make, not errors.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT } = require('./clients');

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };

async function main() {
  const { resolveInterpreter } = require(path.join(ROOT, 'out', 'interpreter.js'));
  const tools = { tclsh: arg('tclsh', resolveInterpreter('tclsh')), python: arg('python', 'python3'), pyright: arg('pyright'), typeChecking: 'basic' };
  if (!tools.tclsh || !tools.pyright) throw new Error('tclsh and --pyright are needed (see test/compare/README.md)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-compare-'));
  const md = [];
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  try {
    for (const [title, file] of [['Éditeur (serveur de langage)', './lsp'], ['Débogueur', './dap']]) {
      const [tcl, python] = await Promise.all(['tcl', 'python'].map((l) => require(file).run(l, tools, dir)));
      md.push(`## ${title}`, '', '| Action | Tcl | Python |', '|---|---|---|');
      for (const k of Object.keys(tcl)) md.push(`| ${cell(k)} | ${cell(tcl[k])} | ${cell(python[k])} |`);
      md.push('');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  const text = md.join('\n');
  const out = arg('out');
  if (out) fs.writeFileSync(out, text); else console.log(text);
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
