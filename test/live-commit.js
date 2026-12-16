'use strict';
require('./hide-windows');
/**
 * Commit while 자동 반영 is on (src/core/live.js): every task's live files are in its own changelist, 커밋 준비 sets
 * nothing aside (several tasks at once; overlapping files are picked for the task), and a task committed with an SVN
 * client is found committed.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\live-commit.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');
const { execFileSync } = cp;

const svnRuns = [];
const realSpawn = cp.spawn;
cp.spawn = function (cmd, args, opts) {
  if (/^svn(\.exe)?$/i.test(path.basename(cmd))) svnRuns.push((args || []).find((a) => !a.startsWith('-')) || '');
  return realSpawn.call(this, cmd, args, opts);
};
const countSvn = async (fn) => { svnRuns.length = 0; const r = await fn(); return { r, svn: svnRuns.slice() }; };

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-livecommit-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const { createLive } = require('../src/core/live');
const store = require('../src/core/store');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');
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
  const trunk = path.join(wc, 'trunk');
  const web = path.join(trunk, 'Web');
  const f = (rel) => path.join(web, rel);
  for (const x of ['A.cs', 'B.cs', 'C.cs', 'D.cs', 'E.cs', 'F.cs', 'G.cs']) W(f(x), `${x} base\r\n`);
  svn('add', trunk);
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(trunk)).scope;
  const live = createLive(s);
  const tw = (T, rel) => path.join(T.workPath, 'Web', rel);
  const task = (T) => s.resolveTask(T.id).task;
  /** svn status by changelist: { '': ['M A.cs'], 'svnwt-1': [...] } ('' = in no changelist) */
  const cls = () => {
    const out = {};
    let cur = '';
    for (const l of svn('status', trunk).split(/\r?\n/)) {
      const m = /^--- Changelist '(.*)':/.exec(l);
      if (m) { cur = m[1]; continue; }
      if (!l.trim()) continue;
      (out[cur] = out[cur] || []).push(`${l[0]} ${path.relative(web, l.slice(8)).replace(/\\/g, '/')}`);
    }
    for (const k of Object.keys(out)) out[k].sort();
    return out;
  };

  const T1 = await s.createTask(scope.id, { title: 'one' });
  W(tw(T1, 'A.cs'), 'A one\r\n');
  W(tw(T1, 'Sub/New1.cs'), 'new one\r\n');
  await s.commitTask(T1.id, 'one');
  const T2 = await s.createTask(scope.id, { title: 'two' });
  W(tw(T2, 'B.cs'), 'B two\r\n');
  fs.unlinkSync(tw(T2, 'C.cs'));
  await s.commitTask(T2.id, 'two');
  W(f('G.cs'), 'G mine\r\n'); // the user's own local change, of no task

  // 1) every task's live files are in its own changelist; the user's own change is in none
  let r = await live.sync(scope.id);
  assert.deepStrictEqual(cls(), { '': ['A Sub', 'M G.cs'], [T1.changelist]: ['A Sub/New1.cs', 'M A.cs'], [T2.changelist]: ['D C.cs', 'M B.cs'] }, JSON.stringify(cls()));
  assert.strictEqual(live._read(scope).tasks[T1.id].cl, T1.changelist);
  ok('each task has its changelist on the working copy');
  const notReady = (t) => require('../src/core/live').notReady(live._read(scope).tasks[t.id]);

  // 2) nothing new: no svn process, and nothing is found committed
  let c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], c.svn.join(' '));
  assert.deepStrictEqual(c.r.committed, []);
  assert.deepStrictEqual([c.r.prepared, c.r.unprepared], [[], []]);
  ok('a sync with nothing new starts no svn');

  // 3) 커밋 준비됨 comes by itself: both tasks have it after the first sync, nothing is set aside, nothing was asked
  assert.deepStrictEqual(r.prepared.map((x) => x.no), [T1.no, T2.no], JSON.stringify(r.prepared));
  assert.ok(task(T1).prepared && task(T2).prepared && task(T1).status === 'active');
  assert.strictEqual(task(T1).prepared.files, 2);
  assert.strictEqual(s._commitMarker(scope), null, 'no commit marker: 자동 반영 goes on');
  assert.strictEqual(R(f('G.cs')), 'G mine\r\n');
  const before = cls();
  const p1 = await live.prepare(T1.id); // asked anyway (the tree's command): says the same, changes nothing
  assert.ok(p1.ok && p1.changelist === T1.changelist, JSON.stringify(p1));
  assert.deepStrictEqual(p1.files, ['Web/A.cs', 'Web/Sub/New1.cs']);
  assert.ok(!('message' in p1) && !('messageFile' in p1), 'no commit message is made');
  assert.deepStrictEqual(cls(), before, 'the working copy is as it was');
  ok('two tasks are 커밋 준비됨 at the same time by themselves, nothing set aside');

  // 4) a change in the worktree after that goes to the working copy; the task is still whole there, so it keeps the mark
  W(tw(T2, 'B.cs'), 'B two again\r\n');
  r = await live.sync(scope.id, { tasks: [T2.id] });
  assert.strictEqual(R(f('B.cs')), 'B two again\r\n');
  assert.deepStrictEqual([r.prepared, r.unprepared], [[], []]);
  assert.ok(task(T2).prepared && task(T1).prepared);
  assert.strictEqual((await s.taskInfo(T2.id, { checkSvn: false })).worktree.dirty.length, 1, 'nothing is committed to git for it');
  // a task whose mark is missing (a record made before the mark came by itself) gets it with the next sync, without svn
  s._setPrepared(scope, T2.id, null);
  c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], c.svn.join(' '));
  assert.deepStrictEqual(c.r.prepared.map((x) => x.no), [T2.no]);
  assert.ok(task(T2).prepared);
  ok('a task that changes stays 커밋 준비됨; a task without the mark gets it with the next sync');

  // 5) the user commits one changelist with an SVN client: that task is committed, the other stays as it is
  // (a new folder is in no changelist: it is committed along as a target, as TortoiseSVN does when its file is checked)
  svn('commit', '--depth', 'empty', '-m', 'one', f('A.cs'), f('Sub'), f('Sub/New1.cs'));
  r = await live.sync(scope.id);
  assert.deepStrictEqual(r.committed.map((x) => x.no), [T1.no], JSON.stringify(r));
  assert.strictEqual(task(T1).status, 'committed');
  assert.ok(task(T1).commitVerified && task(T1).landed && task(T1).landed.files.length === 2 && !task(T1).prepared);
  assert.ok(!live._read(scope).tasks[T1.id]);
  assert.deepStrictEqual(cls(), { '': ['M G.cs'], [T2.changelist]: ['D C.cs', 'M B.cs'] }, JSON.stringify(cls()));
  assert.ok(task(T2).prepared, 'the other task is still prepared');
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], c.svn.join(' '));
  // whoever found it (this window, another one, the MCP server): told by one window, once
  const window2 = createLive(new Service());
  assert.deepStrictEqual(window2.takeCommitted().map((x) => x.no), [T1.no]);
  assert.deepStrictEqual(live.takeCommitted(), []);
  ok('a changelist committed in an SVN client: the task is 커밋 완료, found without a commit marker');

  // 6) behind the new SVN base, but nobody changed its files: still 커밋 준비됨
  r = await live.sync(scope.id);
  assert.ok(task(T2).prepared && !notReady(T2), JSON.stringify(live._read(scope).tasks[T2.id]));
  ok('a task behind the base whose files did not change in SVN stays 커밋 준비됨');

  // 7) a file another task has: 커밋 준비 says so; with take the file is this task's and the other one waits
  const T3 = await s.createTask(scope.id, { title: 'three' });
  W(tw(T3, 'B.cs'), 'B three\r\n');
  W(tw(T3, 'E.cs'), 'E three\r\n');
  await s.commitTask(T3.id, 'three');
  r = await live.sync(scope.id);
  assert.ok(!r.prepared.length && notReady(T3) === 'part', 'a task that is not whole on the working copy does not get the mark');
  let p3 = await live.prepare(T3.id);
  assert.ok(!p3.ok && p3.reason === 'overlap', JSON.stringify(p3));
  assert.deepStrictEqual(p3.wait.map((x) => [x.rel, x.with.no]), [['Web/B.cs', T2.no]]);
  assert.ok(!task(T3).prepared && task(T2).prepared);
  p3 = await live.prepare(T3.id, { take: true });
  assert.ok(p3.ok && task(T3).prepared, JSON.stringify(p3));
  assert.strictEqual(R(f('B.cs')), 'B three\r\n');
  assert.deepStrictEqual(cls()[T3.changelist], ['M B.cs', 'M E.cs']);
  assert.deepStrictEqual(cls()[T2.changelist], ['D C.cs']);
  assert.ok(!task(T2).prepared, 'the task that gave the file up is not prepared any more');
  assert.deepStrictEqual(live.taskState(T2.id).waiting, { 'Web/B.cs': T3.id });
  ok('an overlapping file is picked for the task being prepared; the other task waits and loses the mark');

  // 8) the user's own local change of a file, and a live file edited in the working copy
  const T4 = await s.createTask(scope.id, { title: 'four' });
  W(tw(T4, 'G.cs'), 'G four\r\n');
  W(tw(T4, 'F.cs'), 'F four\r\n');
  await s.commitTask(T4.id, 'four');
  await live.sync(scope.id);
  assert.ok(!task(T4).prepared && notReady(T4) === 'part');
  W(f('F.cs'), 'F four, edited by hand\r\n');
  let p4 = await live.prepare(T4.id);
  assert.ok(!p4.ok && p4.reason === 'overlap', JSON.stringify(p4));
  assert.deepStrictEqual(p4.wait.map((x) => [x.rel, !!x.with.local]), [['Web/G.cs', true]]);
  assert.deepStrictEqual(p4.edited, ['Web/F.cs']);
  p4 = await live.prepare(T4.id, { take: true });
  assert.ok(p4.ok && task(T4).prepared, JSON.stringify(p4));
  assert.strictEqual(R(f('G.cs')), 'G four\r\n');
  assert.strictEqual(R(f('F.cs')), 'F four\r\n');
  assert.deepStrictEqual(p4.local, ['Web/G.cs']);
  const saved = (await s.listSaved(scope.id)).flatMap((x) => (x.files || []).map((y) => y.path));
  assert.ok(saved.includes('Web/G.cs') && saved.includes('Web/F.cs'), JSON.stringify(saved));
  assert.deepStrictEqual(cls()[T4.changelist], ['M F.cs', 'M G.cs']);
  assert.ok(!cls()[''], JSON.stringify(cls()));
  ok('a local change and a hand edit in the way go to the 보관본 list, the task is whole');

  // 9) committed: the task is done, and the user's older version of the file stays in the list (not put back over it)
  svn('commit', '--changelist', T4.changelist, '-m', 'four', trunk);
  r = await live.sync(scope.id);
  assert.deepStrictEqual(r.committed.map((x) => x.no), [T4.no]);
  assert.strictEqual(R(f('G.cs')), 'G four\r\n');
  assert.ok(!live._read(scope).local || !Object.keys(live._read(scope).local).length);
  ok('after the commit the file stays as committed');

  // 10) a live file edited by hand in the working copy: the changelist is not the task any more
  const T5 = await s.createTask(scope.id, { title: 'five' });
  W(tw(T5, 'D.cs'), 'D five\r\n');
  await s.commitTask(T5.id, 'five');
  r = await live.sync(scope.id);
  assert.ok(task(T5).prepared);
  W(f('D.cs'), 'D five, edited by hand\r\n');
  r = await live.sync(scope.id);
  assert.deepStrictEqual(r.unprepared.map((x) => x.no), [T5.no], JSON.stringify(r.unprepared));
  assert.strictEqual(notReady(T5), 'edited');
  let p5 = await live.prepare(T5.id, { take: true });
  assert.ok(p5.ok && task(T5).prepared && R(f('D.cs')) === 'D five\r\n', JSON.stringify(p5));
  ok('a live file edited by hand takes the mark off; the task file put back gives it again');

  // 10b) behind, and a file of it changed in SVN since: not 커밋 준비됨 (its commit would put the old content back)
  const other = path.join(ROOT, 'other');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/') + '/trunk', other);
  W(path.join(other, 'Web', 'E.cs'), 'E by someone\r\n');
  svn('commit', '-m', 'someone', other);
  svn('revert', f('E.cs')); // T3 has it: out of the way of the update (held)
  svn('update', trunk);
  await s.refreshScope(scope.id); // what the SVN check of the window does after an update
  r = await live.sync(scope.id);
  assert.ok(task(T5).prepared && !notReady(T5), 'D.cs did not change in SVN'); // behind, but nobody changed its file
  p3 = await live.prepare(T3.id, { take: true });
  assert.ok(!p3.ok && p3.reason === 'behind', JSON.stringify(p3));
  assert.deepStrictEqual(p3.files, ['Web/E.cs']);
  assert.ok(!task(T3).prepared && notReady(T3), JSON.stringify(live._read(scope).tasks[T3.id]));
  assert.deepStrictEqual(live._read(scope).tasks[T3.id].behind, ['Web/E.cs']);
  assert.strictEqual(live.board(scope.id).tasks.find((x) => x.id === T3.id).behind, 1);
  c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], c.svn.join(' '));
  ok('a task behind the base with a file that changed in SVN since is not 커밋 준비됨');

  // 11) a file reverted by hand leaves the changelist; taking a task out leaves nothing in a changelist
  assert.ok(!(cls()[T3.changelist] || []).some((x) => x.endsWith('E.cs')), JSON.stringify(cls()));
  await live.takeBack(T5.id);
  await live.takeBack(T3.id);
  await live.takeBack(T2.id);
  assert.deepStrictEqual(cls(), {}, JSON.stringify(cls()));
  assert.ok(!task(T5).prepared);
  ok('files taken out or reverted are in no changelist');

  // 12) a record made before 0.5.32 (no changelist): the next sync puts the live files in
  await live.putBack(T5.id);
  await live.sync(scope.id);
  assert.deepStrictEqual(cls()[T5.changelist], ['M D.cs']);
  svn('changelist', '--remove', f('D.cs'));
  const file = path.join(scope.home, 'live.json');
  const rec = store.readJson(file, null);
  delete rec.tasks[T5.id].cl;
  store.writeJson(file, rec);
  await live.sync(scope.id);
  assert.deepStrictEqual(cls()[T5.changelist], ['M D.cs'], JSON.stringify(cls()));
  c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], c.svn.join(' '));
  ok('an older record gets its changelist with the first sync, once');

  console.log(`\n${n} checks passed`);
}

main().then(() => { try { execFileSync('powershell.exe', ['-NoProfile', '-Command', `Remove-Item -LiteralPath '${ROOT}' -Recurse -Force`], { windowsHide: true }); } catch (_) { /* left in temp */ } }, (e) => { console.error(e); console.error(`left: ${ROOT}`); process.exit(1); });
