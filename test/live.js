'use strict';
require('./hide-windows');
/**
 * 자동 반영 (src/core/live.js): worktree changes go onto the SVN working copy for every task at once; a file another
 * task has there (or the user changed locally) waits, the rest of the task goes in, and the user picks who has it.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\live.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');
const { execFileSync } = cp;

// the svn processes the service starts (proc.js takes spawn from child_process when it loads): a sync runs after every
// edit of an agent, so with nothing new in the working copy it must start none
const svnRuns = [];
const realSpawn = cp.spawn;
cp.spawn = function (cmd, args, opts) {
  if (/^svn(\.exe)?$/i.test(path.basename(cmd))) svnRuns.push((args || []).find((a) => !a.startsWith('-')) || '');
  return realSpawn.call(this, cmd, args, opts);
};
const countSvn = async (fn) => { svnRuns.length = 0; const r = await fn(); return { r, svn: svnRuns.slice() }; };

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-live-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const { createLive } = require('../src/core/live');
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
  const web = path.join(wc, 'trunk', 'Web');
  const f = (rel) => path.join(web, rel);
  for (const x of ['A.cs', 'B.cs', 'C.cs', 'D.cs', 'E.cs']) W(f(x), `${x} base\r\n`);
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const live = createLive(s);
  const st = () => svn('status', path.join(wc, 'trunk')).split(/\r?\n/).filter((l) => l && !l.startsWith('---')).map((l) => `${l[0]} ${path.relative(web, l.slice(8)).replace(/\\/g, '/')}`).sort();
  const tw = (T, rel) => path.join(T.workPath, 'Web', rel);

  const T1 = await s.createTask(scope.id, { title: 'one' });
  W(tw(T1, 'A.cs'), 'A one\r\n');
  W(tw(T1, 'Sub/New1.cs'), 'new one\r\n');
  await s.commitTask(T1.id, 'one');
  const T2 = await s.createTask(scope.id, { title: 'two' });
  W(tw(T2, 'B.cs'), 'B two\r\n'); // not committed: the working copy follows the worktree as it is
  fs.unlinkSync(tw(T2, 'C.cs'));
  const T3 = await s.createTask(scope.id, { title: 'three' });
  W(tw(T3, 'A.cs'), 'A three\r\n');
  W(tw(T3, 'E.cs'), 'E three\r\n');
  await s.commitTask(T3.id, 'three');

  // 1) every task goes in; of the one that collides only the contested file waits, and that is told once
  let r = await live.sync(scope.id);
  assert.deepStrictEqual(r.live.map((x) => [x.no, x.files, x.wait]), [[T1.no, 2, 0], [T2.no, 2, 0], [T3.no, 1, 1]], JSON.stringify(r));
  assert.deepStrictEqual(r.out, []);
  assert.deepStrictEqual(live.taskState(T3.id).waiting, { 'Web/A.cs': T1.id });
  assert.deepStrictEqual(r.notify.map((x) => [x.no, x.with.map((w) => w.no), x.files]), [[T3.no, [T1.no], ['Web/A.cs']]]);
  assert.strictEqual(R(f('E.cs')), 'E three\r\n', 'the rest of the colliding task is in');
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert.strictEqual(R(f('Sub/New1.cs')), 'new one\r\n');
  assert.strictEqual(R(f('B.cs')), 'B two\r\n');
  assert(!fs.existsSync(f('C.cs')));
  assert.deepStrictEqual(st(), ['A Sub', 'A Sub/New1.cs', 'D C.cs', 'M A.cs', 'M B.cs', 'M E.cs']);
  assert.deepStrictEqual((await s.scopeChanges(scope.id)).changes, [], 'not offered as left-over local changes');
  {
    const b = live.board(scope.id);
    const a = b.files.find((x) => x.rel === 'Web/A.cs');
    assert.deepStrictEqual([a.owner, a.cells, a.contested], [T1.id, { [T1.id]: 'in', [T3.id]: 'wait' }, true], JSON.stringify(a));
    assert.deepStrictEqual(b.tasks.map((x) => [x.no, x.state, x.in, x.total]), [[T1.no, 'live', 2, 2], [T2.no, 'live', 2, 2], [T3.no, 'part', 1, 2]]);
  }
  ok('every task is on the working copy, uncommitted edits too; a contested file stays with the task that had it first');

  r = await live.sync(scope.id);
  assert.strictEqual(r.notify.length, 0, 'told once');
  assert.strictEqual(r.changed, 0);
  // the task kept out and the added files are looked at with every sync: svn only while something is new
  let c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], 'every task, nothing new: no svn process');
  c = await countSvn(() => live.sync(scope.id, { tasks: [T1.id] }));
  assert.deepStrictEqual(c.svn, [], 'one task, nothing new: no svn process');
  ok('a sync with nothing new changes nothing, tells nothing again and starts no svn');

  // 2) the agent goes on in the worktree
  W(tw(T1, 'A.cs'), 'A one v2\r\n');
  W(tw(T1, 'Sub/Deep/New2.cs'), 'new two\r\n');
  r = await live.sync(scope.id, { tasks: [T1.id] });
  assert.strictEqual(R(f('A.cs')), 'A one v2\r\n');
  assert.strictEqual(R(f('Sub/Deep/New2.cs')), 'new two\r\n');
  fs.unlinkSync(tw(T1, 'Sub/Deep/New2.cs'));
  r = await live.sync(scope.id, { tasks: [T1.id] });
  assert(!fs.existsSync(f('Sub/Deep')), 'the folder it made goes with its last file');
  assert.deepStrictEqual(st(), ['A Sub', 'A Sub/New1.cs', 'D C.cs', 'M A.cs', 'M B.cs', 'M E.cs']);
  ok('edits, new and removed files follow at once');

  // 3) the user picks the other task for the contested file: only that file changes hands
  r = await live.pick(T3.id, 'Web/A.cs');
  assert.strictEqual(R(f('A.cs')), 'A three\r\n');
  assert.strictEqual(R(f('Sub/New1.cs')), 'new one\r\n', 'the rest of T1 stays');
  assert.deepStrictEqual(r.took.map((x) => [x.no, x.files]), [[T1.no, ['Web/A.cs']]]);
  assert.deepStrictEqual(r.live.map((x) => [x.no, x.files, x.wait]), [[T1.no, 1, 1], [T2.no, 2, 0], [T3.no, 2, 0]], JSON.stringify(r.live));
  assert.deepStrictEqual(st(), ['A Sub', 'A Sub/New1.cs', 'D C.cs', 'M A.cs', 'M B.cs', 'M E.cs']);
  W(tw(T1, 'A.cs'), 'A one v3\r\n');
  r = await live.sync(scope.id);
  assert.strictEqual(R(f('A.cs')), 'A three\r\n', 'the file stays with the picked task while T1 goes on');
  assert.strictEqual(r.notify.length, 0, 'the user chose it: no notice');
  r = await live.win(T1.id); // every file T1 waits for
  assert.strictEqual(R(f('A.cs')), 'A one v3\r\n');
  assert.deepStrictEqual(live.taskState(T3.id).waiting, { 'Web/A.cs': T1.id });
  r = await live.switchTo(T3.id); // the task whole (what an agent asks for): the same for every file it waits for
  assert(r.ok, JSON.stringify(r));
  assert.strictEqual(R(f('A.cs')), 'A three\r\n');
  assert.deepStrictEqual(r.took.map((x) => [x.no, x.files]), [[T1.no, ['Web/A.cs']]]);
  ok('picking a task for a contested file moves that file alone, either way');

  // 4) a live file the user edits in the working copy is theirs: not overwritten, saved when taken out
  W(f('B.cs'), 'B by hand\r\n');
  W(tw(T2, 'B.cs'), 'B two v2\r\n');
  r = await live.sync(scope.id, { tasks: [T2.id] });
  assert.strictEqual(R(f('B.cs')), 'B by hand\r\n');
  W(tw(T2, 'B.cs'), 'B two v3\r\n');
  c = await countSvn(() => live.sync(scope.id, { tasks: [T2.id] }));
  assert.deepStrictEqual(c.svn, [], 'the hand edit was looked at once: svn is not asked with every edit of the agent');
  assert.strictEqual(R(f('B.cs')), 'B by hand\r\n');
  const tb = await live.takeBack(T2.id);
  assert.strictEqual(R(f('B.cs')), 'B.cs base\r\n');
  assert.strictEqual(R(f('C.cs')), 'C.cs base\r\n');
  const saved = s.listSaved(scope.id).find((x) => x.kind === 'live');
  assert(saved && tb.stash, JSON.stringify(s.listSaved(scope.id)));
  assert.deepStrictEqual(saved.files.map((x) => x.path), ['Web/B.cs']);
  assert.strictEqual(R(saved.files[0].copy), 'B by hand\r\n');
  r = await live.sync(scope.id);
  assert(!r.live.some((x) => x.id === T2.id), 'taken out by the user: stays out');
  ok('a hand edit survives in the 보관본 list; a task the user took out stays out');

  // 5) the user's own local change is in the way
  W(f('D.cs'), 'D mine\r\n');
  const T4 = await s.createTask(scope.id, { title: 'four' });
  W(tw(T4, 'D.cs'), 'D four\r\n');
  r = await live.sync(scope.id);
  assert.deepStrictEqual(live.taskState(T4.id).waiting, { 'Web/D.cs': 'local' });
  assert.strictEqual(R(f('D.cs')), 'D mine\r\n');
  assert(r.notify.some((x) => x.task === T4.id && x.with[0].local));
  c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], 'a task kept out by a local change: svn is not asked again while nothing changed');
  W(f('D.cs'), 'D mine v2\r\n');
  c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, ['status'], 'the local change changed: asked once');
  assert.deepStrictEqual(live.taskState(T4.id).waiting, { 'Web/D.cs': 'local' });
  W(f('D.cs'), 'D mine\r\n');
  r = await live.sync(scope.id);
  r = await live.switchTo(T4.id);
  assert(!r.ok && r.blockedBy.with[0] === 'local');
  assert.strictEqual(R(f('A.cs')), 'A three\r\n', 'nothing taken out for a switch that cannot happen');
  // picked for the file: the user's version goes to the 보관본 list, and comes back when asked or when the task leaves
  r = await live.pick(T4.id, 'Web/D.cs');
  assert.strictEqual(R(f('D.cs')), 'D four\r\n');
  assert.strictEqual(live.board(scope.id).files.find((x) => x.rel === 'Web/D.cs').local, 'saved');
  assert(s.listSaved(scope.id).some((x) => x.kind === 'live' && x.files.some((y) => y.path === 'Web/D.cs' && R(y.copy) === 'D mine\r\n')), JSON.stringify(s.listSaved(scope.id)));
  assert((await live.pickLocal(scope.id, 'Web/D.cs')).restored);
  assert.strictEqual(R(f('D.cs')), 'D mine\r\n');
  assert(!s.listSaved(scope.id).some((x) => x.files.some((y) => y.path === 'Web/D.cs')), 'back on the working copy: the copy leaves the 보관본 list');
  assert.deepStrictEqual(live.taskState(T4.id).waiting, { 'Web/D.cs': 'local' });
  r = await live.sync(scope.id);
  assert.strictEqual(R(f('D.cs')), 'D mine\r\n', 'stays the user\'s');
  r = await live.pick(T4.id, 'Web/D.cs');
  assert.strictEqual(R(f('D.cs')), 'D four\r\n');
  await live.takeBack(T4.id);
  assert.strictEqual(R(f('D.cs')), 'D mine\r\n', 'the task left the file: the user\'s change is back');
  r = await live.putBack(T4.id);
  assert.deepStrictEqual(live.taskState(T4.id).waiting, { 'Web/D.cs': 'local' });
  assert.deepStrictEqual(live.board(scope.id).files.find((x) => x.rel === 'Web/D.cs').local, 'in');
  ok('a file the user changed locally stays the user\'s; picked for a task, the user\'s version is kept and comes back');

  // 6) 로컬 반영 (set aside, apply a commit, put back) pauses it and leaves it as it was
  r = await s.localApply(T3.id, { build: false, keep: ['Web/D.cs'] });
  assert(r.ok, JSON.stringify(r));
  assert((await live.sync(scope.id)).paused);
  await s.endTest(T3.id);
  assert.strictEqual(R(f('A.cs')), 'A three\r\n');
  r = await live.sync(scope.id);
  assert.strictEqual(r.changed, 0, JSON.stringify(r));
  ok('로컬 반영 pauses it and the working copy comes back as it was');

  // 7) the task in the way is removed: the switched-out one comes back
  await s.removeTask(T3.id, { force: true });
  r = await live.sync(scope.id);
  assert.strictEqual(R(f('A.cs')), 'A one v3\r\n');
  assert(r.live.some((x) => x.id === T1.id));
  ok('a removed task goes out and the task it held out comes back in');

  // 8) the user reverts every file of a live task in the working copy (TortoiseSVN): out until 로컬에 반영
  svn('revert', '--depth', 'infinity', f('A.cs'), f('Sub'));
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n');
  assert(fs.existsSync(f('Sub/New1.cs')), 'svn revert leaves the added file there, unversioned');
  assert.deepStrictEqual(live.offInWc(scope.id).map((x) => x.id), [T1.id]);
  r = await live.sync(scope.id, { tasks: [T1.id] });
  assert(r.changed, JSON.stringify(r));
  assert.strictEqual(live.taskState(T1.id).by, 'user', JSON.stringify(live.taskState(T1.id)));
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n', 'not put again behind the user\'s back');
  assert(!fs.existsSync(f('Sub')), 'what svn revert left of the added file is gone');
  assert.deepStrictEqual(st(), ['M D.cs']);
  W(tw(T1, 'A.cs'), 'A one v4\r\n');
  r = await live.sync(scope.id);
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n', 'stays out');
  r = await live.switchTo(T1.id);
  assert(r.ok, JSON.stringify(r));
  assert.strictEqual(R(f('A.cs')), 'A one v4\r\n');
  assert.strictEqual(R(f('Sub/New1.cs')), 'new one\r\n');
  assert.deepStrictEqual(st(), ['A Sub', 'A Sub/New1.cs', 'M A.cs', 'M D.cs']);
  ok('every file reverted by hand: the task is out, and 로컬에 반영 puts it in again');

  // 9) only some files reverted: those stay out, the rest follows the worktree; 로컬에 반영 puts them again
  svn('revert', f('A.cs'));
  r = await live.sync(scope.id, { tasks: [T1.id] });
  assert.deepStrictEqual([live.taskState(T1.id).state, live.taskState(T1.id).held], ['live', 1]);
  assert.deepStrictEqual(live._read(scope).tasks[T1.id].held, ['Web/A.cs']);
  W(tw(T1, 'A.cs'), 'A one v5\r\n');
  W(tw(T1, 'Sub/New1.cs'), 'new one v2\r\n');
  r = await live.sync(scope.id, { tasks: [T1.id] });
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n');
  assert.strictEqual(R(f('Sub/New1.cs')), 'new one v2\r\n');
  W(f('A.cs'), 'A mine\r\n'); // the user's own change of the reverted file: not a collision of the task
  r = await live.sync(scope.id);
  assert(r.live.some((x) => x.id === T1.id && x.held === 1) && !r.notify.length, JSON.stringify(r));
  svn('revert', f('A.cs'));
  r = await live.switchTo(T1.id);
  assert(r.ok && !live.taskState(T1.id).held, JSON.stringify(r));
  assert.strictEqual(R(f('A.cs')), 'A one v5\r\n');
  // the add of a file reverted (still there with the same content, unversioned): seen when every task is read
  svn('revert', f('Sub/New1.cs'));
  assert.deepStrictEqual(st(), ['? Sub/New1.cs', 'A Sub', 'M A.cs', 'M D.cs']);
  r = await live.sync(scope.id);
  assert.deepStrictEqual(live._read(scope).tasks[T1.id].held, ['Web/Sub/New1.cs']);
  assert(!fs.existsSync(f('Sub')), 'the unversioned copy and the folder made for it are gone');
  r = await live.switchTo(T1.id);
  assert.deepStrictEqual(st(), ['A Sub', 'A Sub/New1.cs', 'M A.cs', 'M D.cs']);
  // a deleted file brought back with svn revert, next to a hand edit of another file (that one is the user's)
  r = await live.switchTo(T2.id);
  assert(r.ok && !fs.existsSync(f('C.cs')), JSON.stringify(r));
  svn('revert', f('C.cs'));
  W(f('B.cs'), 'B by hand again\r\n');
  r = await live.sync(scope.id, { tasks: [T2.id] });
  assert.deepStrictEqual(live._read(scope).tasks[T2.id].held, ['Web/C.cs']);
  assert.strictEqual(R(f('C.cs')), 'C.cs base\r\n');
  r = await live.switchTo(T2.id);
  assert(!fs.existsSync(f('C.cs')) && !live.taskState(T2.id).held);
  assert.strictEqual(R(f('B.cs')), 'B by hand again\r\n', 'a hand edit is not overwritten by 로컬에 반영');
  // svn is asked when svn wrote (the reverts above) or a live file differs: once per task, then not again
  c = await countSvn(() => live.sync(scope.id));
  assert(c.svn.every((x) => x === 'status') && c.svn.length <= 2, JSON.stringify(c.svn));
  c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], 'after the reverts were seen: no svn process');
  // what the sync writes with svn itself (svn add of a new file) is no news for the other tasks
  W(tw(T1, 'Sub/New3.cs'), 'new three\r\n');
  c = await countSvn(() => live.sync(scope.id, { tasks: [T1.id] }));
  assert.deepStrictEqual(c.svn, ['status', 'status', 'add', 'changelist'], JSON.stringify(c.svn)); // in the way of a local change? versioned? then the add, and into the task's changelist
  c = await countSvn(() => live.sync(scope.id));
  assert.deepStrictEqual(c.svn, [], 'the sync\'s own svn add does not make svn be asked about every task again');
  fs.unlinkSync(tw(T1, 'Sub/New3.cs'));
  r = await live.sync(scope.id, { tasks: [T1.id] });
  // a revert of an added file alone (the file stays as it was, only svn knows): seen by the next sync of any kind
  svn('revert', f('Sub/New1.cs'));
  c = await countSvn(() => live.sync(scope.id, { tasks: [T1.id] }));
  assert.deepStrictEqual(live._read(scope).tasks[T1.id].held, ['Web/Sub/New1.cs'], JSON.stringify(c.svn));
  r = await live.switchTo(T1.id);
  assert(r.ok && !live.taskState(T1.id).held);
  ok('some files reverted by hand: held until 로컬에 반영, a hand edit stays the user\'s');

  // 10) one task alone: the others are out while it lasts
  r = await live.setSolo(T2.id);
  assert.deepStrictEqual([r.solo, r.live.map((x) => x.no), r.out.map((x) => [x.no, x.by])], [T2.id, [T2.no], [[T1.no, 'solo'], [T4.no, 'solo']]], JSON.stringify(r));
  assert.deepStrictEqual(st(), ['D C.cs', 'M B.cs', 'M D.cs']);
  W(tw(T1, 'A.cs'), 'A one v6\r\n');
  r = await live.sync(scope.id);
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n', 'the other tasks stay out');
  r = await live.setSolo(null, scope.id);
  assert.deepStrictEqual([r.solo, r.live.map((x) => x.no), r.out], [null, [T1.no, T2.no, T4.no], []], JSON.stringify(r));
  assert.strictEqual(R(f('A.cs')), 'A one v6\r\n');
  ok('one task alone on the working copy, and every task again');

  // 11) records of 0.5.27 and before (a colliding task out whole): the task waits for the file, the rest goes in
  {
    const T5 = await s.createTask(scope.id, { title: 'five' });
    W(tw(T5, 'A.cs'), 'A five\r\n');
    W(tw(T5, 'E.cs'), 'E five\r\n');
    const file = path.join(s.resolveScope(scope.id).home, 'live.json');
    const old = JSON.parse(R(file));
    old.out[T5.id] = { no: T5.no, with: [T1.id], files: ['Web/A.cs'], by: 'conflict', at: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(old));
    r = await live.sync(scope.id, { tasks: [T1.id] });
    assert.deepStrictEqual(r.live.find((x) => x.id === T5.id).wait, 1, JSON.stringify(r));
    assert.strictEqual(R(f('E.cs')), 'E five\r\n');
    assert.strictEqual(R(f('A.cs')), 'A one v6\r\n');
    assert.strictEqual(r.notify.length, 0, 'told before the upgrade');
    await s.removeTask(T5.id, { force: true });
    await live.sync(scope.id);
  }
  ok('an older record with a task kept out whole: the task goes in but for the contested file');

  // 12) clear: only the user's change is left
  await live.clear(scope.id);
  assert.deepStrictEqual(st(), ['M D.cs']);
  ok('clear takes every task out');

  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
