// The same debugging actions on two equivalent programs: the Tcl debugger and debugpy (the Python Debugger of VS Code).
'use strict';
const fs = require('fs');
const path = require('path');
const { tclDap, pythonDap, sleep } = require('./clients');

const PROG = {
  tcl: {
    main: `# comment
set counter 0

proc inner {n} {
    set twice [expr {$n * 2}]
    return $twice
}

proc outer {items} {
    set sum 0
    foreach i $items {
        set sum [expr {$sum + [inner $i]}]
    }
    return $sum
}

set numbers {1 2 3}
set person [dict create name Ada age 36]
set r [outer $numbers]
puts "result $r"
puts [inner 5]; set done 1
`,
    fail: 'proc boom {v} {\n    set local 7\n    error "bad value $v"\n}\nputs before\nboom 3\nputs after\n',
    caught: 'proc boom {v} {\n    error "bad value $v"\n}\nif {[catch {boom 3} msg]} {\n    puts "caught $msg"\n}\nputs after\n',
    loop: 'set n 0\nwhile {1} {\n    incr n\n}\n',
    exit: 'puts out\nputs stderr err\nexit 3\n',
    io: 'puts "arg:[lindex $argv 0] env:$env(CMP_X) cwd:[file tail [pwd]] é€"\n',
    lib: 'proc libfn {} {\n    return 1\n}\n',
    uselib: 'source [file join [file dirname [info script]] lib.tcl]\nset a [libfn]\nputs $a\n',
    recursion: 'proc fact {n} {\n    if {$n < 2} {\n        return 1\n    }\n    return [expr {$n * [fact [expr {$n - 1}]]}]\n}\nputs [fact 5]\n',
    mcond: '$i == 2', badcond: '$nope == 2', log: 'i vaut {$i}, double {[expr {$i*2}]}', sum: '$sum + 1', assign: 'set sum 40', multi: 'set a 1\nset b 2\nexpr {$a+$b}',
  },
  python: {
    main: `# comment
counter = 0

def inner(n):
    twice = n * 2
    return twice


def outer(items):
    sum = 0
    for i in items:
        sum = sum + inner(i)

    return sum


numbers = [1, 2, 3]
person = dict(name="Ada", age=36)
r = outer(numbers)
print(f"result {r}")
print(inner(5)); done = 1
`,
    fail: 'def boom(v):\n    local = 7\n    raise ValueError(f"bad value {v}")\n\nprint("before")\nboom(3)\nprint("after")\n',
    caught: 'def boom(v):\n    raise ValueError(f"bad value {v}")\n\ntry:\n    boom(3)\nexcept ValueError as e: print("caught", e)\nprint("after")\n',
    loop: 'n = 0\nwhile True:\n    n += 1\n',
    exit: 'import sys\nprint("out"); print("err", file=sys.stderr)\nsys.exit(3)\n',
    io: 'import sys, os\nprint(f"arg:{sys.argv[1]} env:{os.environ[\'CMP_X\']} cwd:{os.path.basename(os.getcwd())} é€")\n',
    lib: 'def libfn():\n    return 1\n',
    uselib: 'from lib import libfn\na = libfn()\nprint(a)\n',
    recursion: 'def fact(n):\n    if n < 2:\n        return 1\n    return n * fact(n - 1)\n\nprint(fact(5))\n',
    mcond: 'i == 2', badcond: 'nope == 2', log: 'i vaut {i}, double {i*2}', sum: 'sum + 1', assign: 'sum = 40', multi: 'a = 1\nb = 2\na+b',
  },
};

async function run(lang, tools, dir) {
  const P = PROG[lang];
  const ext = lang === 'tcl' ? 'tcl' : 'py';
  const ws = path.join(dir, `dap-${lang}`);
  fs.mkdirSync(ws, { recursive: true });
  const F = {};
  for (const n of ['main', 'fail', 'caught', 'loop', 'exit', 'io', 'lib', 'uselib', 'recursion']) {
    F[n] = path.join(ws, `${n}.${ext}`);
    fs.writeFileSync(F[n], P[n]);
  }
  const launch = (n, more = {}) => (lang === 'tcl'
    ? { type: 'tcl', program: F[n], cwd: ws, interpreterPath: tools.tclsh, ...more }
    : { type: 'debugpy', program: F[n], cwd: ws, python: [tools.python], console: 'internalConsole', redirectOutput: true, ...more });

  const out = {};
  const jobs = [];
  /** Each probe has its own debug session; they run a few at a time. */
  const probe = (name, prog, opts, fn) => jobs.push({ name, go: async () => {
    const d = lang === 'tcl' ? tclDap() : pythonDap(tools.python);
    try {
      const answers = opts.noStart ? undefined : await d.start(launch(prog, opts.launch), opts);
      out[name] = await fn(d, answers);
    } catch (e) {
      out[name] = `erreur : ${String(e.message).replace(/\s+/g, ' ').slice(0, 200)}`;
    } finally {
      await d.close();
    }
  } });
  const bp = (n, ...lines) => ({ [F[n]]: lines.map((l) => (typeof l === 'number' ? { line: l } : l)) });
  const where = async (d, s) => {
    if (s.ended) return 'programme terminé';
    if (s.timeout) return 'pas d’arrêt';
    const f = await d.frames();
    return `${s.reason} l.${f[0].line} ${f[0].name}`;
  };
  const evaluate = async (d, frameId, expression, context) => {
    try {
      const r = await d.request('evaluate', { expression, frameId, context });
      return `${r.result}${r.type ? ` (${r.type})` : ''}${r.variablesReference ? ' ▸' : ''}`;
    } catch (e) { return `erreur « ${e.message.replace(/\s+/g, ' ').slice(0, 140)} »`; }
  };
  const showVars = (v) => v.map((x) => `${x.name}=${x.value}${x.type ? ` (${x.type})` : ''}`).join(', ');

  probe('capabilities', 'main', {}, async (d) => Object.keys(d.capabilities).filter((k) => d.capabilities[k] === true).sort());
  probe('Filtres d’exceptions (★ actif par défaut)', 'main', {}, async (d) => d.capabilities.exceptionBreakpointFilters.map((f) => `${f.label}${f.default ? '★' : ''}`).join(', '));
  probe('Point d’arrêt dans une fonction', 'main', { bps: bp('main', 5) }, async (d) => where(d, await d.next()));
  probe('Point d’arrêt sur un commentaire ou une ligne vide', 'main', { bps: bp('main', 1, 3) }, async (d, a) => {
    const v = a[F.main].map((b) => `${b.verified ? 'validé' : 'refusé'} l.${b.line}`).join(' et ');
    return `${v} ; arrêt : ${await where(d, await d.next())}`;
  });
  probe('Point d’arrêt après la fin du fichier', 'main', { bps: bp('main', 200) }, async (d, a) => {
    const b = a[F.main][0];
    return `${b.verified ? 'validé' : 'refusé'} l.${b.line} ; ${await where(d, await d.next())}`;
  });
  probe('Point d’arrêt sur la ligne « proc / def »', 'main', { bps: bp('main', 4) }, async (d) => where(d, await d.next()));
  probe('Point d’arrêt conditionnel', 'main', { bps: bp('main', { line: 12, condition: P.mcond }) }, async (d) => {
    const s = await d.next();
    const f = await d.frames();
    return `${s.reason} l.${f[0].line}, i=${await evaluate(d, f[0].id, lang === 'tcl' ? '$i' : 'i', 'watch')}`;
  });
  probe('Condition en erreur', 'main', { bps: bp('main', { line: 12, condition: P.badcond }) }, async (d) => {
    const w = await where(d, await d.next());
    return `${w} ; message : ${d.output().split('\n').filter((l) => /nope/.test(l)).slice(-1)[0] ?? 'aucun'}`;
  });
  for (const hit of ['2', '>=2', '%2', '== 2']) {
    probe(`Nombre de passages « ${hit} »`, 'main', { bps: bp('main', { line: 12, hitCondition: hit }) }, async (d, a) => {
      const seen = [];
      for (let s = await d.next(); !s.ended && !s.timeout && seen.length < 5; s = await d.go('continue')) {
        seen.push(await evaluate(d, (await d.frames())[0].id, lang === 'tcl' ? '$i' : 'i', 'watch'));
      }
      return `${a[F.main][0].verified ? '' : 'refusé ; '}arrêts pour i = ${seen.join(', ') || 'aucun'}`;
    });
  }
  probe('Message de journalisation (logpoint)', 'main', { bps: bp('main', { line: 12, logMessage: P.log }) }, async (d) => {
    await d.next();
    return d.output().split('\n').filter((l) => /vaut/.test(l)).join(' | ') || 'aucun';
  });
  probe('Arrêt à l’entrée', 'main', { launch: { stopOnEntry: true } }, async (d) => where(d, await d.next()));
  const steps = (cmds) => async (d) => {
    let s = await d.next();
    const seen = [await where(d, s)];
    for (const c of cmds) {
      if (s.ended || s.timeout) break;
      s = await d.go(c);
      let at = await where(d, s);
      // The turn of the loop, when there is one.
      const i = s.ended || s.timeout ? '' : await evaluate(d, (await d.frames())[0].id, lang === 'tcl' ? '$i' : 'i', 'watch');
      if (/^\d/.test(i)) at += ` i=${i[0]}`;
      seen.push(`${c} → ${at}`);
    }
    return seen.join(' ; ');
  };
  probe('Pas à pas : entrer puis sortir', 'main', { bps: bp('main', 12) }, steps(['stepIn', 'next', 'stepOut', 'next', 'next']));
  probe('Pas à pas : tour de boucle', 'main', { bps: bp('main', 10) }, steps(['next', 'next', 'next', 'next', 'next', 'next', 'next', 'next']));
  probe('Pas à pas : fin de fonction', 'main', { bps: bp('main', 6) }, steps(['next', 'next']));
  // Step Over a call whose function has a breakpoint: both stop there, then go on in the caller.
  probe('Pas à pas : passer un appel qui contient un point d’arrêt', 'main', { bps: bp('main', 12, 6) }, steps(['next', 'next', 'next', 'next', 'next']));
  probe('Pas à pas : deux instructions sur une ligne', 'main', { bps: bp('main', 21) }, steps(['next', 'next']));
  probe('Pas à pas : dernière ligne du programme', 'uselib', { bps: bp('uselib', 3) }, steps(['next']));
  probe('Pas à pas : passer un appel récursif', 'recursion', { bps: bp('recursion', { line: lang === 'tcl' ? 5 : 4 }) }, async (d) => {
    await d.next();
    await d.request('setBreakpoints', { source: { path: F.recursion }, breakpoints: [] });
    const s = await d.go('next');
    return `${await where(d, s)}, pile de ${(await d.frames()).length} niveaux`;
  });
  probe('Entrer dans un autre fichier', 'uselib', { bps: bp('uselib', 2) }, async (d) => {
    await d.next();
    await d.go('stepIn');
    const f = await d.frames();
    return `${path.basename(f[0].source.path)} l.${f[0].line}`;
  });
  probe('Pile d’appels', 'main', { bps: bp('main', 5) }, async (d) => { await d.next(); return (await d.frames()).map((f) => `${f.name} l.${f.line}`).join(' < '); });
  probe('Valeur de retour après un pas', 'main', { bps: bp('main', 19) }, async (d) => {
    await d.next();
    await d.go('next');
    const f = await d.frames();
    const v = (await Promise.all((await d.scopes(f[0].id)).map((s) => d.vars(s.variablesReference)))).flat();
    return v.filter((x) => /return/i.test(x.name)).map((x) => `${x.name} = ${x.value}`).join(', ') || 'non affichée';
  });
  probe('Zones de variables', 'main', { bps: bp('main', 5) }, async (d) => { await d.next(); return (await d.scopes((await d.frames())[0].id)).map((s) => s.name).join(', '); });
  probe('Variables locales', 'main', { bps: bp('main', 12) }, async (d) => { await d.next(); const s = await d.scopes((await d.frames())[0].id); return showVars(await d.vars(s[0].variablesReference)); });
  probe('Variables globales du programme', 'main', { bps: bp('main', 19) }, async (d) => {
    await d.next();
    const v = await d.vars((await d.scopes((await d.frames())[0].id)).at(-1).variablesReference);
    return `${v.length} éléments : ${v.map((x) => x.name).join(', ').slice(0, 200)}`;
  });
  probe('Dictionnaire déplié', 'main', { bps: bp('main', 19) }, async (d) => {
    await d.next();
    const all = (await Promise.all((await d.scopes((await d.frames())[0].id)).map((s) => d.vars(s.variablesReference)))).flat();
    const p = all.find((x) => x.name === 'person');
    return `${p.value} ▸ ${showVars(await d.vars(p.variablesReference))}`;
  });
  const inOuter = (fn) => async (d) => { await d.next(); return fn(d, (await d.frames())[0].id); };
  const at12 = { bps: bp('main', 12) };
  probe('Console : expression', 'main', at12, inOuter((d, f) => evaluate(d, f, P.sum, 'repl')));
  probe('Espion (watch) : expression', 'main', at12, inOuter((d, f) => evaluate(d, f, P.sum, 'watch')));
  probe('Survol : nom de variable', 'main', at12, inOuter((d, f) => evaluate(d, f, 'items', 'hover')));
  probe('Survol : appel de fonction (effet de bord)', 'main', at12, inOuter((d, f) => evaluate(d, f, lang === 'tcl' ? 'inner 4' : 'inner(4)', 'hover')));
  probe('Espion : nom de variable seul', 'main', at12, inOuter((d, f) => evaluate(d, f, 'sum', 'watch')));
  probe('Console : affectation', 'main', at12, inOuter(async (d, f) => { const r = await evaluate(d, f, P.assign, 'repl'); return `${r || 'sans résultat'} ; ensuite sum+1 = ${await evaluate(d, f, P.sum, 'watch')}`; }));
  probe('Console : plusieurs lignes', 'main', at12, inOuter((d, f) => evaluate(d, f, P.multi, 'repl')));
  probe('Console : erreur', 'main', at12, inOuter((d, f) => evaluate(d, f, lang === 'tcl' ? '$nothing' : 'nothing', 'repl')));
  probe('Console : complétion', 'main', at12, inOuter(async (d, f) => {
    if (!d.capabilities.supportsCompletionsRequest) return 'non gérée';
    return (await d.request('completions', { frameId: f, text: 'ite', column: 4 })).targets.map((t) => t.label).join(', ');
  }));
  probe('Modifier une variable', 'main', at12, inOuter(async (d, f) => {
    const s = await d.scopes(f);
    await d.request('setVariable', { variablesReference: s[0].variablesReference, name: 'sum', value: '100' });
    await d.request('setBreakpoints', { source: { path: F.main }, breakpoints: [] });
    await d.go('continue');
    return d.output('stdout').trim().split('\n')[0];
  }));
  probe('Exception non gérée (réglages par défaut)', 'fail', {}, async (d) => {
    const s = await d.next();
    if (s.ended) return `pas d’arrêt ; code ${d.events('exited')[0]?.exitCode}`;
    const i = await d.request('exceptionInfo', { threadId: await d.thread() });
    const w = await where(d, s);
    const f = await d.frames();
    const v = showVars(await d.vars((await d.scopes(f[0].id))[0].variablesReference));
    await d.go('continue');
    return `${w} ; ${i.exceptionId} : ${i.description} ; variables : ${v} ; ensuite code ${d.events('exited')[0]?.exitCode}`;
  });
  probe('Trace affichée d’une exception', 'fail', { filters: [] }, async (d) => { await d.next(); return d.output('stderr').trim().split('\n').map((l) => l.trim()).join(' / ').split(ws + path.sep).join(''); });
  probe('Exception gérée (réglages par défaut)', 'caught', {}, async (d) => where(d, await d.next()));
  probe('Exception gérée, « toutes » coché', 'caught', { filters: ['raised'] }, async (d) => where(d, await d.next()));
  probe('Pause dans une boucle infinie', 'loop', {}, async (d) => { await sleep(700); const t = Date.now(); await d.request('pause', { threadId: await d.thread() }); const w = await where(d, await d.next(5000)); return `${w}${Date.now() - t > 3000 ? ' (lent)' : ''}`; });
  probe('Point d’arrêt ajouté pendant une boucle infinie', 'loop', {}, async (d) => { await sleep(700); await d.request('setBreakpoints', { source: { path: F.loop }, breakpoints: [{ line: 3 }] }); return where(d, await d.next(5000)); });
  probe('Arrêter une boucle infinie', 'loop', {}, async (d) => { await sleep(500); const t = Date.now(); await d.request(d.capabilities.supportsTerminateRequest ? 'terminate' : 'disconnect', { terminateDebuggee: true }); const s = await d.next(8000); return `${s.ended ? 'arrêté' : 'non arrêté'} en ${Date.now() - t < 3000 ? 'moins de 3 s' : 'plus de 3 s'}`; });
  probe('Code de sortie et sorties', 'exit', {}, async (d) => {
    let stop = '';
    // (debugpy stops on SystemExit when the code is not 0.)
    for (let s = await d.next(); !s.ended && !s.timeout; s = await d.go('continue')) stop = `arrêt « ${s.reason} » puis `;
    return `${stop}code ${d.events('exited')[0]?.exitCode} ; stdout « ${d.output('stdout').trim()} » ; stderr « ${d.output('stderr').trim()} »`;
  });
  probe('Arguments, environnement, dossier, accents', 'io', { launch: { args: ['a b'], env: { CMP_X: 'x1' } } }, async (d) => { await d.next(); return d.output('stdout').trim(); });
  probe('Lancer sans déboguer (Ctrl+F5) : point d’arrêt ignoré', 'main', { launch: { noDebug: true }, bps: bp('main', 5) }, async (d) => where(d, await d.next()));
  probe('Définir l’instruction suivante (goto)', 'main', { bps: bp('main', 10) }, async (d) => {
    await d.next();
    if (!d.capabilities.supportsGotoTargetsRequest) return 'non géré';
    const t = (await d.request('gotoTargets', { source: { path: F.main }, line: 14 })).targets[0];
    await d.request('goto', { threadId: await d.thread(), targetId: t.id });
    return where(d, await d.next());
  });
  probe('Point d’arrêt sur un nom de fonction', 'main', { extra: async (d) => { if (d.capabilities.supportsFunctionBreakpoints) await d.request('setFunctionBreakpoints', { breakpoints: [{ name: 'inner' }] }); } },
    async (d) => (d.capabilities.supportsFunctionBreakpoints ? where(d, await d.next()) : 'non géré'));
  probe('Point d’arrêt sur une variable', 'main', { bps: bp('main', 10) }, async (d) => {
    await d.next();
    if (!d.capabilities.supportsDataBreakpoints) return 'non géré';
    await d.go('next');
    const sc = await d.scopes((await d.frames())[0].id);
    const i = await d.request('dataBreakpointInfo', { variablesReference: sc[0].variablesReference, name: 'sum' });
    await d.request('setDataBreakpoints', { breakpoints: [{ dataId: i.dataId, accessType: 'write' }] });
    return where(d, await d.go('continue'));
  });

  let next = 0;
  const worker = async () => { while (next < jobs.length) await jobs[next++].go(); };
  await Promise.all([worker(), worker(), worker()]);
  return Object.fromEntries(jobs.map((j) => [j.name, out[j.name]]));
}
module.exports = { run };
