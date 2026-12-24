import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveInterpreter } from '../../interpreter';
import type { RunResult } from '../../sqlite/runner';

const fixtures = path.resolve(__dirname, '..', '..', '..', 'test', 'fixtures');
const fixtureFile = path.join(fixtures, 'sqlite', 'queries.tcl');
const EXT_ID = 'fleewies.vscode-tcl-tk';
const RUN = 'tcl.sqlite.runQuery';

/** Handle-start markers of the queries of the fixture, in document order. */
const MARKERS = [
  'store eval {SELECT id, name FROM users ORDER BY id}',
  'store eval {SELECT name, age FROM users WHERE id = :id}',
  'store onecolumn {SELECT count(*)',
  '$mDb eval "SELECT [join $cols ,]',
  'store eval $sql',
  'store eval {INSERT INTO users',
  'store exists {SELECT 1',
  'store eval {SELECT id AS uid',
];

type Ok = Extract<RunResult, { ok: true }>;

function startOf(text: string, marker: string): number {
  const i = text.indexOf(marker);
  assert.ok(i >= 0 && text.indexOf(marker, i + 1) < 0, `marker not found once: ${marker}`);
  return i;
}

async function runLenses(uri: vscode.Uri): Promise<vscode.CodeLens[]> {
  const lenses = (await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri, 100)) ?? [];
  return lenses.filter((l) => l.command?.command === RUN);
}

suite('SQLite queries', function () {
  this.timeout(60000);
  let tclsh: string | undefined;
  let tmp = '';
  let template = '';
  let counter = 0;
  let doc: vscode.TextDocument;
  let text = '';

  function tcl(script: string, ...args: string[]): string {
    const file = path.join(tmp, `helper-${++counter}.tcl`);
    fs.writeFileSync(file, 'package require sqlite3\nfconfigure stdout -encoding utf-8 -translation lf\n' + script + '\nexit 0\n');
    return execFileSync(tclsh!, [file, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  }

  function scalar(db: string, sql: string): string {
    return tcl('sqlite3 h [lindex $argv 0] -create 0\nputs -nonewline [h onecolumn [lindex $argv 1]]\nh close', db, sql);
  }

  function freshDb(): string {
    const file = path.join(tmp, `db-${++counter}.sqlite`);
    fs.copyFileSync(template, file);
    return file;
  }

  async function runAt(marker: string, options: Record<string, unknown>, delta = 0): Promise<RunResult | undefined> {
    return vscode.commands.executeCommand<RunResult | undefined>(RUN, doc.uri, startOf(text, marker) + delta, options);
  }

  async function runOk(marker: string, options: Record<string, unknown>, delta = 0): Promise<Ok> {
    const r = await runAt(marker, options, delta);
    assert.ok(r && r.ok, `expected success, got ${JSON.stringify(r)}`);
    return r as Ok;
  }

  suiteSetup(async () => {
    if (process.env.TCLSH) {
      await vscode.workspace.getConfiguration('tcl').update('tclshPath', process.env.TCLSH, vscode.ConfigurationTarget.Global);
      tclsh = resolveInterpreter('tclsh', { configured: process.env.TCLSH });
    }
    if (tclsh) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-sqlite-int-'));
      template = path.join(tmp, 'template.sqlite');
      tcl([
        'sqlite3 h [lindex $argv 0]',
        'h eval {CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER, note TEXT)}',
        "h eval {INSERT INTO users VALUES (1, 'alice', 31, NULL)}",
        "h eval {INSERT INTO users VALUES (2, 'bob', 27, '')}",
        "h eval {INSERT INTO users VALUES (3, 'dave', 15, NULL)}",
        'h close',
      ].join('\n'), template);
    }
    doc = await vscode.workspace.openTextDocument(fixtureFile);
    text = doc.getText();
    await vscode.window.showTextDocument(doc);
    const ext = vscode.extensions.getExtension(EXT_ID)!;
    await ext.activate();
  });

  suiteTeardown(() => {
    if (tmp) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // A file may still be locked on Windows.
      }
    }
  });

  test('the commands are registered', async () => {
    const cmds = await vscode.commands.getCommands(true);
    for (const c of ['tcl.sqlite.runQuery', 'tcl.sqlite.selectDatabase']) {
      assert.ok(cmds.includes(c), `missing command ${c}`);
    }
  });

  test('the settings exist with their defaults', () => {
    const cfg = vscode.workspace.getConfiguration('tcl.sqlite');
    assert.strictEqual(cfg.inspect('database')?.defaultValue, '');
    assert.strictEqual(cfg.inspect('maxRows')?.defaultValue, 500);
    assert.strictEqual(cfg.inspect('codeLens')?.defaultValue, true);
    assert.strictEqual(cfg.inspect('timeout')?.defaultValue, 30);
  });

  test('one Run SQL lens per query, on the line of its start, with [uri, start]', async () => {
    const starts = MARKERS.map((m) => startOf(text, m));
    const lenses = (await runLenses(doc.uri)).sort((a, b) => (a.command!.arguments![1] as number) - (b.command!.arguments![1] as number));
    assert.strictEqual(lenses.length, MARKERS.length, JSON.stringify(lenses.map((l) => l.command?.arguments?.[1])));
    lenses.forEach((lens, i) => {
      assert.strictEqual(lens.command!.title, '$(play) Run SQL');
      const args = lens.command!.arguments!;
      assert.strictEqual(args.length, 2);
      assert.strictEqual((args[0] as vscode.Uri).toString(), doc.uri.toString());
      assert.strictEqual(args[1], starts[i]);
      assert.strictEqual(lens.range.start.line, doc.positionAt(starts[i]).line);
    });
  });

  test('with tcl.sqlite.codeLens false there are no Run SQL lenses', async () => {
    const cfg = () => vscode.workspace.getConfiguration('tcl.sqlite');
    await cfg().update('codeLens', false, vscode.ConfigurationTarget.Global);
    try {
      let lenses = await runLenses(doc.uri);
      for (let i = 0; i < 50 && lenses.length > 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        lenses = await runLenses(doc.uri);
      }
      assert.strictEqual(lenses.length, 0);
    } finally {
      await cfg().update('codeLens', undefined, vscode.ConfigurationTarget.Global);
    }
    let back = await runLenses(doc.uri);
    for (let i = 0; i < 50 && back.length !== MARKERS.length; i++) {
      await new Promise((r) => setTimeout(r, 100));
      back = await runLenses(doc.uri);
    }
    assert.strictEqual(back.length, MARKERS.length);
  });

  suite('runQuery with options', () => {
    suiteSetup(function () {
      if (!tclsh) {
        this.skip();
      }
    });

    test('readonly: rows of a braced query', async () => {
      const r = await runOk(MARKERS[0], { database: template });
      assert.strictEqual(r.mode, 'readonly');
      assert.strictEqual(r.explain, false);
      assert.deepStrictEqual(r.results, [{ columns: ['id', 'name'], rows: [['1', 'alice'], ['2', 'bob'], ['3', 'dave']] }]);
    });

    test('the offset may be anywhere in [start, sqlEnd]', async () => {
      const marker = MARKERS[0];
      const sqlEnd = startOf(text, marker) + marker.length - 1; // sqlEnd: the offset of the closing brace
      const r = await vscode.commands.executeCommand<RunResult>(RUN, doc.uri, sqlEnd, { database: template });
      assert.ok(r && r.ok, JSON.stringify(r));
      assert.deepStrictEqual((r as Ok).results[0].columns, ['id', 'name']);
    });

    test('a bound parameter', async () => {
      const r = await runOk(MARKERS[1], { database: template, params: { id: '2' } }, 5);
      assert.deepStrictEqual(r.results, [{ columns: ['name', 'age'], rows: [['bob', '27']] }]);
    });

    test('a NULL parameter', async () => {
      const r = await runOk(MARKERS[1], { database: template, params: { id: null } });
      assert.strictEqual(r.results.reduce((n, s) => n + s.rows.length, 0), 0);
    });

    test('onecolumn', async () => {
      const r = await runOk(MARKERS[2], { database: template });
      assert.deepStrictEqual(r.results[0].rows, [['2']]);
    });

    test('Tcl substitutions of a quoted query', async () => {
      const r = await runOk(MARKERS[3], {
        database: template,
        substitutions: { '[join $cols ,]': 'name, age', $table: 'users' },
      }, 6);
      assert.deepStrictEqual(r.results, [{ columns: ['name', 'age'], rows: [['alice', '31'], ['bob', '27'], ['dave', '15']] }]);
    });

    test('a query through a variable', async () => {
      const r = await runOk(MARKERS[4], { database: template });
      assert.deepStrictEqual(r.results, [{ columns: ['name'], rows: [['alice'], ['dave']] }]);
    });

    test('exists with a $ parameter', async () => {
      const r = await runOk(MARKERS[6], { database: template, params: { who: 'bob' } });
      assert.deepStrictEqual(r.results[0].rows, [['1']]);
    });

    test('readonly mode refuses a write', async () => {
      const db = freshDb();
      const r = await runAt(MARKERS[5], { database: db, params: { name: 'carol', age: '22' } });
      assert.ok(r && !r.ok, JSON.stringify(r));
      assert.ok((r as { error: string }).error.includes('readonly'), JSON.stringify(r));
      assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3');
    });

    test('rollback mode runs the write and undoes it', async () => {
      const db = freshDb();
      const r = await runOk(MARKERS[5], { database: db, mode: 'rollback', params: { name: 'carol', age: '22' } });
      assert.strictEqual(r.mode, 'rollback');
      assert.strictEqual(r.changes, 1);
      assert.strictEqual(scalar(db, 'SELECT count(*) FROM users'), '3');
    });

    test('commit mode writes', async () => {
      const db = freshDb();
      const r = await runOk(MARKERS[5], { database: db, mode: 'commit', params: { name: 'carol', age: '22' } });
      assert.strictEqual(r.mode, 'commit');
      assert.strictEqual(r.changes, 1);
      assert.strictEqual(scalar(db, "SELECT age FROM users WHERE name = 'carol'"), '22');
    });

    test('explain query plan', async () => {
      const r = await runOk(MARKERS[1], { database: template, explain: true, params: { id: '1' } });
      assert.strictEqual(r.explain, true);
      assert.strictEqual(r.results.length, 1);
      assert.deepStrictEqual(r.results[0].columns, ['id', 'parent', 'notused', 'detail']);
    });
  });
});
