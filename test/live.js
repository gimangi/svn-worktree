'use strict';
require('./hide-windows');
/**
 * 자동 반영 (src/core/live.js): worktree changes go onto the SVN working copy for every task at once; a task that
 * collides with another live task (or a local change) stays out until the user switches to it.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\live.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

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
  for (const x of ['A.cs', 'B.cs', 'C.cs', 'D.cs']) W(f(x), `${x} base\r\n`);
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const live = createLive(s);
  const st = () => svn('status', path.join(wc, 'trunk')).split(/\r?\n/).filter(Boolean).map((l) => `${l[0]} ${path.relative(web, l.slice(8)).replace(/\\/g, '/')}`).sort();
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
  await s.commitTask(T3.id, 'three');

  // 1) every task goes in; the one that collides stays out and is told once
  let r = await live.sync(scope.id);
  assert.deepStrictEqual(r.live.map((x) => x.no).sort(), [T1.no, T2.no], JSON.stringify(r));
  assert.deepStrictEqual(r.out.map((x) => [x.no, x.with, x.files]), [[T3.no, [T1.id], ['Web/A.cs']]]);
  assert.strictEqual(r.notify.length, 1);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert.strictEqual(R(f('Sub/New1.cs')), 'new one\r\n');
  assert.strictEqual(R(f('B.cs')), 'B two\r\n');
  assert(!fs.existsSync(f('C.cs')));
  assert.deepStrictEqual(st(), ['A Sub', 'A Sub/New1.cs', 'D C.cs', 'M A.cs', 'M B.cs']);
  assert.deepStrictEqual((await s.scopeChanges(scope.id)).changes, [], 'not offered as left-over local changes');
  ok('tasks that do not collide are all on the working copy, uncommitted edits too');

  r = await live.sync(scope.id);
  assert.strictEqual(r.notify.length, 0, 'told once');
  assert.strictEqual(r.changed, 0);
  ok('a sync with nothing new changes nothing and tells nothing again');

  // 2) the agent goes on in the worktree
  W(tw(T1, 'A.cs'), 'A one v2\r\n');
  W(tw(T1, 'Sub/Deep/New2.cs'), 'new two\r\n');
  r = await live.sync(scope.id, { tasks: [T1.id] });
  assert.strictEqual(R(f('A.cs')), 'A one v2\r\n');
  assert.strictEqual(R(f('Sub/Deep/New2.cs')), 'new two\r\n');
  fs.unlinkSync(tw(T1, 'Sub/Deep/New2.cs'));
  r = await live.sync(scope.id, { tasks: [T1.id] });
  assert(!fs.existsSync(f('Sub/Deep')), 'the folder it made goes with its last file');
  assert.deepStrictEqual(st(), ['A Sub', 'A Sub/New1.cs', 'D C.cs', 'M A.cs', 'M B.cs']);
  ok('edits, new and removed files follow at once');

  // 3) switch to the colliding task: the one in the way goes out
  r = await live.switchTo(T3.id);
  assert(r.ok, JSON.stringify(r));
  assert.strictEqual(R(f('A.cs')), 'A three\r\n');
  assert(!fs.existsSync(f('Sub')), 'T1 out: its new folder is gone');
  assert.deepStrictEqual(r.out.map((x) => [x.no, x.by]), [[T1.no, 'switched']]);
  assert.deepStrictEqual(st(), ['D C.cs', 'M A.cs', 'M B.cs']);
  W(tw(T1, 'A.cs'), 'A one v3\r\n');
  r = await live.sync(scope.id);
  assert.strictEqual(R(f('A.cs')), 'A three\r\n', 'T1 stays out while T3 is in');
  assert.strictEqual(r.notify.length, 0, 'switched out: no notice');
  ok('switching takes out only the task in the way');

  // 4) a live file the user edits in the working copy is theirs: not overwritten, saved when taken out
  W(f('B.cs'), 'B by hand\r\n');
  W(tw(T2, 'B.cs'), 'B two v2\r\n');
  r = await live.sync(scope.id, { tasks: [T2.id] });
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
  const o4 = r.out.find((x) => x.id === T4.id);
  assert.deepStrictEqual(o4.with, ['local']);
  assert.strictEqual(R(f('D.cs')), 'D mine\r\n');
  assert(r.notify.some((x) => x.task === T4.id && x.with[0].local));
  r = await live.switchTo(T4.id);
  assert(!r.ok && r.blockedBy.with[0] === 'local');
  assert.strictEqual(R(f('A.cs')), 'A three\r\n', 'nothing taken out for a switch that cannot happen');
  ok('a task that collides with a local change stays out, also on a switch');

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

  // 8) clear: only the user's change is left
  await live.clear(scope.id);
  assert.deepStrictEqual(st(), ['M D.cs']);
  ok('clear takes every task out');

  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
