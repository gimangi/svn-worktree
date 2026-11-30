'use strict';
require('./hide-windows');
/**
 * Review examples: first reviewed version vs committed version -> bad / good examples.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\examples.js
 * Part 1 is pure (no git/svn); part 2 runs the real flow against a file:// SVN repository.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-examples-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const examples = require('../src/core/examples');
const { Service } = require('../src/core/service');
const env = require('../src/core/env');

let step = 0;
function ok(msg) { console.log(`  ok ${++step} - ${msg}`); }
const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');

const patch = (file, hunks) => [`diff --git a/${file} b/${file}`, 'index 1..2 100644', `--- a/${file}`, `+++ b/${file}`,
  ...hunks.flatMap(([old, lines]) => [`@@ -${old},${lines.filter((l) => l[0] !== '+').length} +${old},${lines.filter((l) => l[0] !== '-').length} @@`, ...lines])].join('\n');

async function main() {
  // ---------------------------------------------------------------- pure comparison
  const first = patch('src/a.cs', [
    [10, [' void Load() {', '+  var x = Get();', '+  Console.WriteLine(x);', '+  Save(x);', ' }']],
    [80, [' void Other() {', '+  int count = items.Count;', '+  int total = Sum(items);', '+  Log(count, total);', ' }']],
  ]) + '\n' + patch('src/b.cs', [[5, [' class B {', '+  public int Debug = 1;', ' }']]]);
  // after review (and a rebase that moved the lines): Console.WriteLine replaced by the logger, b.cs dropped
  const fin = patch('src/a.cs', [
    [14, [' void Load() {', '+  var x = Get();', '+  logger.Info(x);', '+  Save(x);', ' }']],
    [84, [' void Other() {', '+  int count = items.Count;', '+  int total = Sum(items);', '+  Log(count, total);', ' }']],
  ]);
  const c = examples.compare(first, fin);
  assert.strictEqual(c.bad.length, 2, JSON.stringify(c));
  const a = c.bad.find((x) => x.file === 'src/a.cs');
  assert(/Console\.WriteLine/.test(a.before) && /logger\.Info/.test(a.after), JSON.stringify(a));
  const b = c.bad.find((x) => x.file === 'src/b.cs');
  assert(/Debug/.test(b.before) && b.after === null, JSON.stringify(b));
  assert.strictEqual(c.good.length, 1);
  assert(/Sum\(items\)/.test(c.good[0].code));
  // a deletion the user had undone is a correction too
  const del = examples.compare(patch('x.js', [[3, [' a();', '-  check(input);', ' b();']]]), '');
  assert.strictEqual(del.bad.length, 1);
  assert.deepStrictEqual(examples.compare('', fin), { bad: [], good: [] });
  ok('compare: changed hunk -> before/after, dropped file -> after null, unchanged hunk -> good, line moves ignored');

  // ---------------------------------------------------------------- real flow
  const t = await env.detect(true);
  assert(t.git && t.svn, 'git/svn required');
  const SVN = t.svn.path;
  const svn = (...args) => execFileSync(SVN, ['--non-interactive', ...args], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const url = 'file:///' + repo.replace(/\\/g, '/');
  const wc = path.join(ROOT, 'wc');
  svn('checkout', url, wc);
  const app = path.join(wc, 'app');
  W(path.join(app, 'svc', 'order.cs'), 'class Order {\r\n  void Load() {\r\n  }\r\n}\r\n');
  W(path.join(app, 'web', 'page.js'), 'function page() {\r\n}\r\n');
  svn('add', app);
  svn('commit', '-m', 'initial', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(app)).scope;

  const T = await s.createTask(scope.id, { title: 'order load' });
  const f = path.join(T.workPath, 'svc', 'order.cs');
  fs.writeFileSync(f, R(f).replace('  void Load() {\r\n', '  void Load() {\r\n    var rows = Query();\r\n    Console.WriteLine(rows);\r\n    Cache(rows);\r\n'));
  W(path.join(T.workPath, 'svc', 'helper.cs'), 'static class Helper {\r\n  public static int Twice(int x) => x * 2;\r\n  public static int Thrice(int x) => x * 3;\r\n  public static int Half(int x) => x / 2;\r\n}\r\n');
  await s.commitTask(T.id, 'first version');
  await s.requestChangelist(T.id);
  assert(examples.hasSnapshot(T.id), 'first ready -> snapshot');
  const snap = examples.readSnapshot(T.id);

  // review round 1 (one chat) and round 2 (another chat), each ending with "ready" again
  fs.writeFileSync(f, R(f).replace('Console.WriteLine(rows)', 'log.Info(rows)'));
  await s.commitTask(T.id, 'review 1');
  await s.requestChangelist(T.id);
  fs.writeFileSync(f, R(f).replace('Cache(rows);', 'Cache(rows); // keep'));
  await s.commitTask(T.id, 'review 2');
  await s.requestChangelist(T.id);
  assert.strictEqual(examples.readSnapshot(T.id), snap, 'later rounds keep the first version');
  await s.harvestExamples();
  assert(examples.hasSnapshot(T.id) && !examples.list().length, 'nothing before the SVN commit');
  ok('snapshot taken once at the first "ready", kept through later rounds, unused before the commit');

  assert((await s.landTask(T.id)).ok);
  await s.beginCommit(T.id);
  assert((await s.runSvnCommit(T.id)).ok);
  assert((await s.endCommit(T.id)).committed);
  await Promise.all([s.harvestExamples(), s.harvestExamples()]); // two windows at once
  await s.harvestExamples();
  assert(!examples.hasSnapshot(T.id), 'snapshot used once');
  const all = s.listExamples();
  const bad = all.filter((e) => e.kind === 'bad');
  const good = all.filter((e) => e.kind === 'good');
  assert.strictEqual(bad.length, 1, JSON.stringify(all));
  assert(/Console\.WriteLine/.test(bad[0].before) && /log\.Info/.test(bad[0].after) && bad[0].file === 'svc/order.cs' && bad[0].taskNo === T.no, JSON.stringify(bad[0]));
  assert(good.length === 1 && good[0].file === 'svc/helper.cs', JSON.stringify(good));
  ok('after the SVN commit: corrected hunk -> bad example (first -> committed), untouched file -> good example, no duplicates');

  // picked for the same area, not for unrelated files
  const near = await s.examplesFor({ scope: scope.id, files: ['svc/other.cs'] });
  assert(near.bad.length === 1 && near.good.length === 1);
  const far = await s.examplesFor({ scope: scope.id, files: ['web/page.js'] });
  assert(!far.bad.length && !far.good.length, JSON.stringify(far));
  const U = await s.createTask(scope.id, { title: 'next order work' });
  const pf = path.join(U.workPath, 'svc', 'order.cs');
  fs.writeFileSync(pf, R(pf) + '// more\r\n');
  await s.commitTask(U.id, 'touch order');
  const forTask = await s.examplesFor({ task: U.id });
  assert.strictEqual(forTask.bad.length, 1);
  const { TOOLS } = require('../src/mcp/tools');
  const status = await TOOLS.find((x) => x.name === 'svnwt_status').handler(s, { path: pf }, { workspaceFolders: [] });
  assert(status.examples && /Console/.test(status.examples.rejected[0].before) && /write it like after/.test(status.examples.note), JSON.stringify(status.examples));
  const { systemPrompt } = require('../src/agent/runner');
  assert(systemPrompt(scope, U, [], [], examples.forPrompt(forTask)).includes('### rejected: svc/order.cs'));
  ok('examples picked by file / folder / extension; in svnwt_status and the agent prompt');

  // a task dropped without a commit leaves nothing behind
  await s.requestChangelist(U.id);
  assert(examples.hasSnapshot(U.id));
  await s.removeTask(U.id, { force: true });
  await s.harvestExamples();
  assert(!examples.hasSnapshot(U.id) && s.listExamples().length === 2);
  s.removeExample(bad[0].id);
  assert.strictEqual(s.listExamples().length, 1);
  ok('removed task: snapshot dropped; example removed from the sidebar list');

  console.log(`\n# all ${step} example checks passed`);
}

main().then(() => {
  try { execFileSync('powershell', ['-NoProfile', '-Command', `Remove-Item -Recurse -Force '${ROOT}'`], { windowsHide: true }); } catch (_) { /* temp */ }
}, (e) => { console.error(e); console.error(`# root kept: ${ROOT}`); process.exit(1); });
