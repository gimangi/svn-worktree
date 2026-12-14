'use strict';
require('./hide-windows');
/**
 * What a sync of 자동 반영 costs (src/core/live.js, src/core/liveRead.js): it runs after every edit of an agent, when
 * the task list changes and when the window gets focus, so with nothing new it must start no git and no svn process,
 * and every change must still reach the working copy.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\live-cost.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');

// the processes the service starts (proc.js takes spawn from child_process when it loads)
const started = [];
const realSpawn = cp.spawn;
cp.spawn = function (cmd, args, opts) {
  const a = args || [];
  let sub = '';
  for (let i = 0; i < a.length; i++) { if (a[i] === '-c') { i++; continue; } if (!a[i].startsWith('-')) { sub = a[i]; break; } }
  started.push(`${path.basename(cmd).replace(/\.exe$/i, '')} ${sub}`);
  return realSpawn.call(this, cmd, args, opts);
};

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-livecost-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const { createLive } = require('../src/core/live');
const reads = require('../src/core/liveRead');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);

async function main() {
  const t = await env.detect(true);
  const SVN = t.svn.path;
  const svn = (...a) => cp.execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  cp.execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const web = path.join(wc, 'trunk', 'Web');
  const f = (rel) => path.join(web, rel);
  for (const x of ['A.cs', 'B.cs', 'C.cs']) W(f(x), `${x} base\r\n`);
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const live = createLive(s);
  const tw = (T, rel) => path.join(T.workPath, 'Web', rel);
  const run = async (fn) => {
    started.length = 0;
    const r = await fn();
    return { r, git: started.filter((x) => x.startsWith('git ')).map((x) => x.slice(4)), svn: started.filter((x) => x.startsWith('svn ')).map((x) => x.slice(4)) };
  };

  const T1 = await s.createTask(scope.id, { title: 'one' });
  W(tw(T1, 'A.cs'), 'A one\r\n');
  W(tw(T1, 'New1.cs'), 'new one\r\n');
  const T2 = await s.createTask(scope.id, { title: 'two' });
  W(tw(T2, 'B.cs'), 'B two\r\n');
  const T3 = await s.createTask(scope.id, { title: 'three' });
  W(tw(T3, 'C.cs'), 'C three\r\n');

  // 1) a process that does not watch the worktrees (the MCP server): git every time, but the base commit only once
  let c = await run(() => live.sync(scope.id));
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert.strictEqual(c.git.filter((x) => x === 'merge-base').length, 3, JSON.stringify(c.git));
  c = await run(() => live.sync(scope.id));
  assert.deepStrictEqual(c.git.sort(), ['diff', 'diff', 'diff', 'ls-files', 'ls-files', 'ls-files'], 'not watching: the worktrees are read again, the base is not');
  W(tw(T2, 'B.cs'), 'B two v2\r\n');
  await live.sync(scope.id);
  assert.strictEqual(R(f('B.cs')), 'B two v2\r\n', 'not watching: an edit is seen without being told');
  ok('without a watcher every sync reads the worktrees (2 git a task), the base commit is asked once');

  // 2) the window watches them: nothing new, no process at all
  for (const T of [T1, T2, T3]) reads.watched(T.id, true);
  await live.sync(scope.id); // the first read after the watch began
  c = await run(() => live.sync(scope.id));
  assert.deepStrictEqual([c.git, c.svn], [[], []], 'every task, nothing new');
  c = await run(() => live.sync(scope.id, { tasks: [T1.id] }));
  assert.deepStrictEqual([c.git, c.svn], [[], []], 'one task, nothing new');
  ok('watched worktrees, nothing new: a sync starts no git and no svn');

  // 3) an edit the watcher tells about: that task alone is read again
  W(tw(T1, 'A.cs'), 'A one v2\r\n');
  W(tw(T1, 'New2.cs'), 'new two\r\n');
  reads.touched(T1.id);
  c = await run(() => live.sync(scope.id));
  assert.deepStrictEqual(c.git.sort(), ['diff', 'ls-files'], JSON.stringify(c.git));
  assert.strictEqual(R(f('A.cs')), 'A one v2\r\n');
  assert.strictEqual(R(f('New2.cs')), 'new two\r\n');
  c = await run(() => live.sync(scope.id));
  assert.deepStrictEqual(c.git, [], 'read once');
  ok('an edit in one worktree: 2 git for that task, none for the others, none the next time');

  // 4) a commit in the worktree (index and branch change, no file does): read again, the base asked again
  await s.commitTask(T1.id, 'one');
  c = await run(() => live.sync(scope.id));
  assert(c.git.includes('merge-base') && c.git.includes('diff'), JSON.stringify(c.git));
  assert.strictEqual(c.r.changed, 0, 'a commit changes nothing on the working copy');
  c = await run(() => live.sync(scope.id));
  assert.deepStrictEqual(c.git, []);
  ok('a commit in the worktree is seen by the index and the branch ref, without the watcher');

  // 5) the task list changes (a task removed): the others are not read again
  await s.removeTask(T3.id, { force: true });
  c = await run(() => live.sync(scope.id));
  assert.strictEqual(R(f('C.cs')), 'C.cs base\r\n');
  assert.deepStrictEqual(c.git, [], JSON.stringify(c.git));
  ok('a task removed: its files leave the working copy, the other worktrees are not read again');

  // 6) the watch ends (window closed, watcher error): git is asked every time again
  reads.watched(T2.id, false);
  W(tw(T2, 'B.cs'), 'B two v3\r\n');
  c = await run(() => live.sync(scope.id));
  assert.deepStrictEqual(c.git.sort(), ['diff', 'ls-files']);
  assert.strictEqual(R(f('B.cs')), 'B two v3\r\n');
  ok('a worktree that is not watched any more is read with every sync');

  console.log(`# all ${n} passed`);
  try { cp.execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
