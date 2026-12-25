// The same editor actions on two equivalent projects: Tcl (lsp/server.tcl) and Python (pyright, the engine of Pylance).
'use strict';
const fs = require('fs');
const path = require('path');
const { ROOT, Lsp, uriOf, sleep } = require('./clients');

// §name§ marks a cursor position; the marks are removed from the text.
const PROJECT = {
  tcl: {
    lib: `# Library.

# Adds two numbers.
proc §addDef§add_numbers {§aDef§first {second 1}} {
    set §totalDef§total [expr {$fi§aUse§rst + $second}]
    return $to§totalUse§tal
}

oo::class create Sh§classDef§ape {
    constructor {name} {
        my variable label
        set label $name
    }
    # Area of the shape.
    method ar§methodDef§ea {} {
        return 0
    }
}

oo::class create Cir§circleDef§cle {
    superclass Shape
    method ar§circleArea§ea {} {
        return [expr {3 * 2}]
    }
}
`,
    main: `package require Tcl 8.6
source [file join [file dirname [info script]] §srcPath§lib.tcl]

set counter 1
set §strVar§title "add_numbers"
# add_numbers in a comment
set result [add_§addUse§numbers §sig1§$cou§varUse§nter §sig2§2]
set shape [Cir§classUse§cle new disc]
$shape ar§methodUse§ea
puts "res: $res§inString§ult"
foreach item {1 2} {
    puts $item
    puts [str§builtin§ing length $title]
}
`,
    comp: { fn: 'puts [add_¦]', local: 'set zebra 1\nputs $zeb¦', method: 'set s [Circle new disc]\n$s ¦', comment: '# add_¦', string: 'puts "add_¦"', keyword: 'whi¦' },
    bad: {
      'variable inconnue': 'proc f {} {\n    return $missing\n}\nf\n',
      'variable inconnue hors fonction': 'puts $missing\n',
      'fonction inconnue': 'missing_function 1\n',
      'trop d’arguments': 'proc f {a} {\n    return $a\n}\nf 1 2\n',
      'argument manquant': 'proc f {a b} {\n    return $a$b\n}\nf 1\n',
      'variable jamais utilisée': 'proc f {} {\n    set unused 1\n    return 2\n}\nf\n',
      'paramètre jamais utilisé': 'proc f {unused} {\n    return 2\n}\nf 1\n',
      'code inatteignable': 'proc f {} {\n    return 1\n    puts never\n}\nf\n',
      'fonction définie deux fois': 'proc f {} {\n    return 1\n}\nproc f {} {\n    return 2\n}\nf\n',
      'module introuvable': 'package require no_such_module\n',
      'fichier inclus introuvable': 'source no_such_file.tcl\n',
      'erreur de syntaxe': 'proc f {} {\n    puts [list 1 2\n}\n',
      'méthode inconnue': 'oo::class create K {\n    method m {} {}\n}\nset k [K new]\n$k nothing\n',
      'argument trop nombreux d’une méthode': 'oo::class create K {\n    method m {} {}\n}\nset k [K new]\n$k m 1 2\n',
      'variable peut-être non définie': 'proc f {c} {\n    if {$c} {\n        set v 1\n    }\n    return $v\n}\nf 0\n',
    },
  },
  python: {
    lib: `"""Library."""


def §addDef§add_numbers(§aDef§first, second=1):
    """Adds two numbers."""
    §totalDef§total = fi§aUse§rst + second
    return to§totalUse§tal


class Sh§classDef§ape:
    def __init__(self, name):
        self.label = name

    def ar§methodDef§ea(self):
        """Area of the shape."""
        return 0


class Cir§circleDef§cle(Shape):
    def ar§circleArea§ea(self):
        return 3 * 2
`,
    main: `import sys
from §srcPath§lib import add_numbers, Circle

counter = 1
§strVar§title = "add_numbers"
# add_numbers in a comment
result = add_§addUse§numbers(§sig1§cou§varUse§nter, §sig2§2)
shape = Cir§classUse§cle("disc")
shape.ar§methodUse§ea()
print(f"res: {res§inString§ult}")
for item in [1, 2]:
    print(item)
    print(le§builtin§n(title))
`,
    comp: { fn: 'print(add_¦)', local: 'zebra = 1\nprint(zeb¦)', method: 'from lib import Circle\ns = Circle("disc")\ns.¦', comment: '# add_¦', string: 'print("add_¦")', keyword: 'whi¦' },
    bad: {
      'variable inconnue': 'def f():\n    return missing\nf()\n',
      'variable inconnue hors fonction': 'print(missing)\n',
      'fonction inconnue': 'missing_function(1)\n',
      'trop d’arguments': 'def f(a):\n    return a\nf(1, 2)\n',
      'argument manquant': 'def f(a, b):\n    return a + b\nf(1)\n',
      'variable jamais utilisée': 'def f():\n    unused = 1\n    return 2\nf()\n',
      'paramètre jamais utilisé': 'def f(unused):\n    return 2\nf(1)\n',
      'code inatteignable': 'def f():\n    return 1\n    print("never")\nf()\n',
      'fonction définie deux fois': 'def f():\n    return 1\ndef f():\n    return 2\nf()\n',
      'module introuvable': 'import no_such_module\n',
      'fichier inclus introuvable': 'from . import no_such_file\n',
      'erreur de syntaxe': 'def f():\n    print([1, 2\n',
      'méthode inconnue': 'class K:\n    def m(self): pass\nk = K()\nk.nothing()\n',
      'argument trop nombreux d’une méthode': 'class K:\n    def m(self): pass\nk = K()\nk.m(1, 2)\n',
      'variable peut-être non définie': 'def f(c):\n    if c:\n        v = 1\n    return v\nf(0)\n',
    },
  },
};

function strip(text) {
  const marks = {};
  let out = '';
  for (const [i, part] of text.split('§').entries()) {
    if (i % 2) marks[part] = posAt(out, out.length); else out += part;
  }
  return { text: out, marks };
}
function posAt(text, offset) {
  const before = text.slice(0, offset).split('\n');
  return { line: before.length - 1, character: before.at(-1).length };
}

const brief = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 160);
const hoverText = (h) => (h ? brief([].concat(h.contents).map((c) => c.value ?? c).join(' ')) : 'rien');
const locs = (r) => {
  const l = (Array.isArray(r) ? r : r ? [r] : []).map((x) => `${path.basename(decodeURIComponent(x.uri ?? x.targetUri))}:${(x.range ?? x.targetSelectionRange).start.line + 1}`);
  return l.length ? [...new Set(l)].sort().join(', ') : 'rien';
};
const flat = (s, d = 0) => s.flatMap((x) => [`${'>'.repeat(d)}${x.name}`, ...flat(x.children ?? [], d + 1)]);
const sevs = ['', 'erreur', 'avertissement', 'info', 'indice'];

async function run(lang, tools, dir) {
  const P = PROJECT[lang];
  const ext = lang === 'tcl' ? 'tcl' : 'py';
  const ws = path.join(dir, `lsp-${lang}`);
  fs.mkdirSync(ws, { recursive: true });
  const lib = strip(P.lib);
  const main = strip(P.main);
  const libF = path.join(ws, `lib.${ext}`);
  const mainF = path.join(ws, `main.${ext}`);
  fs.writeFileSync(libF, lib.text);
  fs.writeFileSync(mainF, main.text);

  const s = lang === 'tcl'
    ? new Lsp(tools.tclsh, [path.join(ROOT, 'lsp', 'server.tcl')], {})
    : new Lsp(process.execPath, [tools.pyright, '--stdio'], { python: { pythonPath: tools.python, analysis: { typeCheckingMode: tools.typeChecking } } });
  const out = {};
  const probe = async (name, fn) => {
    try { out[name] = await fn(); } catch (e) { out[name] = /^unsupported$/.test(e.message) ? 'non géré' : `erreur : ${brief(e.message)}`; }
  };
  const doc = (f, m) => ({ textDocument: { uri: uriOf(f) }, position: (f === libF ? lib : main).marks[m] });
  try {
    await s.init(ws, {});
    s.open(libF, lang, lib.text);
    s.open(mainF, lang, main.text);
    await probe('Projet valide : problèmes signalés', async () => {
      const d = [...await s.diagnostics(libF), ...await s.diagnostics(mainF)].filter((x) => x.severity < 4);
      return d.length ? d.map((x) => brief(x.message)).join(' ; ') : 'aucun';
    });
    const caps = s.capabilities;
    out.capabilities = Object.keys(caps).filter((k) => caps[k]).sort();

    for (const [n, f, m] of [
      ['fonction importée', mainF, 'addUse'], ['fonction (sa définition)', libF, 'addDef'], ['variable locale', libF, 'totalUse'],
      ['variable globale', mainF, 'varUse'], ['paramètre', libF, 'aUse'], ['classe', mainF, 'classUse'],
      ['méthode d’un objet', mainF, 'methodUse'], ['commande intégrée', mainF, 'builtin'], ['variable dans une chaîne', mainF, 'inString'],
    ]) {
      await probe(`Survol : ${n}`, async () => hoverText(await s.request('textDocument/hover', doc(f, m))));
      await probe(`Aller à la définition : ${n}`, async () => locs(await s.request('textDocument/definition', doc(f, m))));
    }
    await probe('Aller à la définition : fichier importé', async () => locs(await s.request('textDocument/definition', doc(mainF, 'srcPath'))));
    for (const [n, f, m] of [['fonction', libF, 'addDef'], ['variable locale', libF, 'totalUse'], ['paramètre', libF, 'aDef'], ['variable globale', mainF, 'varUse'], ['classe (héritage)', libF, 'classDef'], ['classe (création d’objet)', libF, 'circleDef'], ['méthode', libF, 'circleArea']]) {
      await probe(`Références : ${n}`, async () => locs(await s.request('textDocument/references', { ...doc(f, m), context: { includeDeclaration: true } })));
    }
    await probe('Surlignage des occurrences (variable)', async () => {
      const r = await s.request('textDocument/documentHighlight', doc(libF, 'totalUse'));
      return r?.length ? r.map((x) => `ligne ${x.range.start.line + 1}`).join(', ') : 'rien';
    });
    for (const [n, f, m] of [['variable locale', libF, 'totalUse'], ['fonction dans deux fichiers', libF, 'addDef'], ['méthode', libF, 'methodDef']]) {
      await probe(`Renommer : ${n}`, async () => {
        const r = await s.request('textDocument/rename', { ...doc(f, m), newName: 'renamed' });
        const by = r?.documentChanges?.map((c) => [c.textDocument.uri, c.edits]) ?? Object.entries(r?.changes ?? {});
        return by.map(([u, e]) => `${path.basename(u)} : ${e.length} modif.`).sort().join(', ') || 'rien';
      });
    }
    for (const m of ['sig1', 'sig2']) {
      await probe(`Aide aux paramètres : argument ${m.slice(3)}`, async () => {
        const r = await s.request('textDocument/signatureHelp', { ...doc(mainF, m), context: { triggerKind: 1, isRetrigger: false } });
        if (!r?.signatures.length) return 'rien';
        const sg = r.signatures[r.activeSignature ?? 0];
        const p = sg.parameters?.[sg.activeParameter ?? r.activeParameter ?? 0]?.label;
        const d = sg.documentation?.value ?? sg.documentation;
        return `${sg.label} ; actif : ${Array.isArray(p) ? sg.label.slice(...p) : p} ; doc : ${d ? brief(d) : 'non'}`;
      });
    }
    await probe('Plan du fichier', async () => flat(await s.request('textDocument/documentSymbol', { textDocument: { uri: uriOf(libF) } })).join(' '));
    await probe('Plan du fichier : variables globales', async () => flat(await s.request('textDocument/documentSymbol', { textDocument: { uri: uriOf(mainF) } })).join(' ') || 'rien');
    await probe('Recherche de symboles : « addnum » (approximatif)', async () => (await s.request('workspace/symbol', { query: 'addnum' }))?.map((x) => x.name).join(', ') || 'rien');
    await probe('Recherche de symboles : « area »', async () => (await s.request('workspace/symbol', { query: 'area' }))?.map((x) => x.name).join(', ') || 'rien');
    await probe('Hiérarchie des appels entrants', async () => {
      const [i] = await s.request('textDocument/prepareCallHierarchy', doc(libF, 'addDef'));
      const r = await s.request('callHierarchy/incomingCalls', { item: i });
      return r.map((x) => `${x.from.name} (${path.basename(x.from.uri)})`).join(', ') || 'rien';
    });
    await probe('Hiérarchie des types', async () => {
      const [i] = await s.request('textDocument/prepareTypeHierarchy', doc(mainF, 'classUse'));
      return (await s.request('typeHierarchy/supertypes', { item: i })).map((x) => x.name).join(', ');
    });

    // Completion: '¦' is the cursor.
    let n = 0;
    for (const [name, src] of Object.entries(P.comp)) {
      const f = path.join(ws, `comp${n++}.${ext}`);
      const at = src.indexOf('¦');
      const text = `${src.replace('¦', '')}\n`;
      s.open(f, lang, text);
      await probe(`Complétion : ${name}`, async () => {
        await sleep(400);
        const r = await s.request('textDocument/completion', { textDocument: { uri: uriOf(f) }, position: posAt(text, at), context: { triggerKind: 1 } });
        const items = Array.isArray(r) ? r : r?.items ?? [];
        const want = { fn: 'add_numbers', local: 'zebra', method: 'area', comment: 'add_numbers', string: 'add_numbers', keyword: 'while' }[name];
        const hit = items.find((i) => i.label.replace(/^\$/, '') === want);
        if (!hit) return items.length ? `absent (${items.length} propositions : ${items.slice(0, 4).map((i) => i.label).join(', ')})` : 'aucune proposition';
        let full = hit;
        if (s.capabilities.completionProvider.resolveProvider) full = await s.request('completionItem/resolve', hit);
        const docu = full.documentation?.value ?? full.documentation;
        return `proposé (genre ${hit.kind}, ${items.length} propositions${full.additionalTextEdits ? ', ajoute l’import' : ''}) ; détail : ${brief(full.detail ?? 'non')} ; doc : ${docu ? brief(docu) : 'non'}`;
      });
      s.notify('textDocument/didClose', { textDocument: { uri: uriOf(f) } });
    }

    // Line ends of Windows, and a character of two UTF-16 units before the name on the line.
    const call = lang === 'tcl' ? 'set result [add_numbers 1 2]' : 'result = add_numbers(1, 2)';
    const before = lang === 'tcl' ? '' : 'from lib import add_numbers; ';
    for (const [name, line, eol] of [
      ['fichier CRLF', before + call, '\r\n'],
      ['émoji sur la ligne', `${before}${lang === 'tcl' ? 'set x "😀"' : 'x = "😀"'}; ${call}`, '\n'],
    ]) {
      await probe(`Survol d’une fonction : ${name}`, async () => {
        const text = ['# x', line, ''].join(eol);
        const f = path.join(ws, `line${n++}.${ext}`);
        s.open(f, lang, text);
        await sleep(400);
        const row = text.split('\n')[1];
        const r = hoverText(await s.request('textDocument/hover', { textDocument: { uri: uriOf(f) }, position: { line: 1, character: row.lastIndexOf('add_numbers') + 9 } }));
        s.notify('textDocument/didClose', { textDocument: { uri: uriOf(f) } });
        return r;
      });
    }
    await probe('Fichier de 5 000 lignes : premiers problèmes, puis survol', async () => {
      const f = path.join(ws, `big.${ext}`);
      const one = (i) => (lang === 'tcl' ? `proc big${i} {a} {\n    set b [expr {$a + ${i}}]\n    puts $b\n    return $b\n}\n` : `def big${i}(a):\n    b = a + ${i}\n    print(b)\n    return b\n\n`);
      const text = `${Array.from({ length: 1000 }, (_, i) => one(i)).join('')}${lang === 'tcl' ? 'nope_cmd 1' : 'nope_cmd(1)'}\n`;
      const t0 = Date.now();
      s.open(f, lang, text);
      const found = () => s.notes.some((x) => x.method === 'textDocument/publishDiagnostics' && x.params.uri.endsWith(`big.${ext}`) && x.params.diagnostics.some((y) => /nope_cmd/.test(y.message)));
      while (!found() && Date.now() - t0 < 15000) await sleep(20);
      const t1 = Date.now();
      await s.request('textDocument/hover', { textDocument: { uri: uriOf(f) }, position: { line: 5, character: lang === 'tcl' ? 6 : 5 } });
      const t2 = Date.now();
      s.notify('textDocument/didClose', { textDocument: { uri: uriOf(f) } });
      return `${((t1 - t0) / 1000).toFixed(1)} s, puis ${t2 - t1} ms`;
    });

    // Diagnostics: one file per mistake, all opened at once.
    const files = Object.entries(P.bad).map(([name, text], i) => ({
      // A name of its own in each file: the Tcl server knows the procs of the whole workspace.
      name, text: text.replace(/\b(f|K)\b/g, `$1${i}`), f: path.join(ws, `bad${i}.${ext}`),
    }));
    for (const b of files) s.open(b.f, lang, b.text);
    for (const [i, b] of files.entries()) {
      await probe(`Problème : ${b.name}`, async () => {
        const d = await s.diagnostics(b.f, 0, i ? 200 : 2500);
        return d.length ? d.map((x) => `${sevs[x.severity]}${x.tags?.includes(1) ? ' (grisé)' : ''} l.${x.range.start.line + 1} ${brief(x.message)}${x.code ? ` [${x.code}]` : ''}`).join(' ; ') : 'rien';
      });
    }
    for (const b of files) s.notify('textDocument/didClose', { textDocument: { uri: uriOf(b.f) } });

    // An edit of the library (not saved) must show in the file that uses it.
    await probe('Paramètre ajouté dans la bibliothèque : l’appel est signalé dans l’autre fichier', async () => {
      const since = s.notes.length;
      s.change(libF, lang === 'tcl' ? lib.text.replace('{second 1}', 'second third') : lib.text.replace('second=1', 'second, third'));
      const d = (await s.diagnostics(mainF, since, 800)).filter((x) => x.severity < 4);
      s.change(libF, lib.text);
      return d.length ? brief(d[0].message) : 'non signalé';
    });
  } finally {
    await s.close();
  }
  return out;
}
module.exports = { run };
