'use strict';
require('./hide-windows');
/**
 * 로컬 반영, 합쳐서 반영 (merge: true): local changes stay, files both the task and the user changed are merged,
 * a conflict leaves the task's version with the user's set aside; 되돌리기 / 커밋 준비 / 취소 on top.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\local-merge.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-lm-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');
const lines = (...a) => a.map((x) => `${x}\r\n`).join('');
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);

async function main() {
  const t = await env.detect(true);
  const SVN = t.svn.path;
  const svn = (...a) => execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const web = path.join(wc, 'trunk', 'Web');
  const appF = path.join(web, 'App.cs');
  const conF = path.join(web, 'Conflict.cs');
  const othF = path.join(web, 'Other.txt');
  const newF = path.join(web, 'New.cs');
  const base = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];
  W(appF, lines(...base));
  W(conF, lines('a', 'b', 'c'));
  W(othF, lines('other'));
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const st = () => svn('status', path.join(wc, 'trunk')).split(/\r?\n/).filter(Boolean).sort();

  const T = await s.createTask(scope.id, { title: 'merge me' });
  const tw = (rel) => path.join(T.workPath, 'Web', rel);
  W(tw('App.cs'), lines('1', '2 task', ...base.slice(2)));
  W(tw('Conflict.cs'), lines('a task', 'b', 'c'));
  W(tw('New.cs'), lines('new'));
  await s.commitTask(T.id, 'merge me');

  // the user's own changes: one merges cleanly, one is the same line as the task, one the task does not touch
  const appUser = lines(...base.slice(0, 8), '9 user', '10');
  const conUser = lines('a user', 'b', 'c');
  const othUser = lines('other user');
  W(appF, appUser);
  W(conF, conUser);
  W(othF, othUser);
  const before = st();

  const plan = await s.localApplyPlan(T.id);
  assert.strictEqual(plan.overlap, 2, JSON.stringify(plan));
  assert.strictEqual(plan.merge, false);
  ok('the plan counts the files both changed');

  // 1) 합쳐서 반영
  const r = await s.localApply(T.id, { build: false, merge: true });
  assert(r.ok, JSON.stringify(r.blocked || r));
  assert.strictEqual(R(appF), lines('1', '2 task', ...base.slice(2, 8), '9 user', '10'), 'merged');
  assert.strictEqual(R(conF), lines('a task', 'b', 'c'), 'conflict: the task version');
  assert.strictEqual(R(othF), othUser, 'the other change stays');
  assert.strictEqual(R(newF), lines('new'));
  assert.deepStrictEqual(r.merged, ['Web/App.cs']);
  assert.deepStrictEqual(r.conflicts.map((c) => c.path), ['Web/Conflict.cs']);
  assert.strictEqual(R(r.conflicts[0].copy), conUser, 'the conflict copy holds the user version');
  assert.strictEqual(r.setAside, 1, JSON.stringify(r));
  assert.deepStrictEqual(r.left, ['Web/Other.txt'], JSON.stringify(r.left));
  ok('합쳐서 반영: clean merge written, conflict keeps the task version, other changes stay');

  // 2) 되돌리기: every file as the user had it
  const e = await s.endTest(T.id);
  assert(!e.errors.length && !e.kept.length && !e.edited.length, JSON.stringify(e));
  assert.deepStrictEqual(st(), before);
  assert.strictEqual(R(appF), appUser);
  assert.strictEqual(R(conF), conUser);
  assert.strictEqual(R(othF), othUser);
  assert(!fs.existsSync(newF));
  ok('되돌리기 after 합쳐서 반영: the user versions are back');

  // 3) 커밋 준비 on top: the merged file gets the task version (with an edit made during the test), the rest is set
  // aside; 취소 brings it all back
  assert((await s.localApply(T.id, { build: false, merge: true })).ok);
  W(appF, R(appF) + lines('11 test edit'));
  const pf = await s.prepareFromLocal(T.id);
  assert(pf.ok, JSON.stringify(pf));
  assert.strictEqual(R(appF), lines('1', '2 task', ...base.slice(2), '11 test edit'), 'task version plus the edit made during the test');
  assert.strictEqual(R(conF), lines('a task', 'b', 'c'));
  assert.strictEqual(R(othF), lines('other'), 'the other change is set aside for the commit');
  assert.strictEqual(pf.setAside, 3, JSON.stringify(pf));
  const ec = await s.endCommit(T.id);
  assert(!ec.errors.length && !ec.kept.length, JSON.stringify(ec));
  assert.deepStrictEqual(st(), before);
  assert.strictEqual(R(appF), appUser);
  assert.strictEqual(R(conF), conUser);
  assert.strictEqual(R(othF), othUser);
  ok('합쳐서 반영 → 커밋 준비 → 취소: the commit holds the task alone, everything back afterwards');

  // 4) 빼 두고 반영 (the default) is as before: nothing merged
  const r4 = await s.localApply(T.id, { build: false });
  assert(r4.ok && !r4.merged.length && !r4.conflicts.length && r4.setAside === 3, JSON.stringify(r4));
  assert.strictEqual(R(appF), lines('1', '2 task', ...base.slice(2)));
  assert.strictEqual(R(othF), lines('other'));
  await s.endTest(T.id);
  assert.deepStrictEqual(st(), before);
  ok('빼 두고 반영 unchanged');

  // 5) the choice is remembered per scope
  s.setLocalMerge(scope.id, true);
  assert.strictEqual((await s.localApplyPlan(T.id)).merge, true);
  assert.strictEqual(new Service().resolveScope(scope.id).localMerge, true, 'saved');
  s.setLocalMerge(scope.id, false);
  assert.strictEqual((await s.localApplyPlan(T.id)).merge, false);
  ok('the mode is remembered per scope');

  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
