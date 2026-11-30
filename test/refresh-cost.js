'use strict';
require('./hide-windows');
/**
 * What a refresh of the review (작업 화면) / tree costs: with nothing changed it must not start a single git process,
 * and every change must still show up (new commit, moved SVN base, packed refs, uncommitted files, rename, landing).
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\refresh-cost.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');

// count the processes the service starts (proc.js takes spawn from child_process when it loads)
const started = [];
const realSpawn = cp.spawn;
cp.spawn = function (cmd, args, opts) {
  const a = args || [];
  let sub = '';
  for (let i = 0; i < a.length; i++) { if (a[i] === '-c') { i++; continue; } if (!a[i].startsWith('-')) { sub = a[i]; break; } }
  started.push(`${path.basename(cmd).replace(/\.exe$/i, '')} ${sub}`);
  return realSpawn.call(this, cmd, args, opts);
};

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-refresh-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const env = require('../src/core/env');

let step = 0;
function ok(msg) { console.log(`  ok ${++step} - ${msg}`); }
const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const t = await env.detect(true);
  assert(t.git && t.svn, 'git/svn required');
  const SVN = t.svn.path;
  const svn = (...args) => cp.execFileSync(SVN, ['--non-interactive', ...args], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  cp.execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const url = 'file:///' + repo.replace(/\\/g, '/');
  const wc = path.join(ROOT, 'wc');
  svn('checkout', url, wc);
  const app = path.join(wc, 'app');
  W(path.join(app, 'a.txt'), 'one\r\n');
  W(path.join(app, 'b.txt'), 'one\r\n');
  svn('add', app);
  svn('commit', '-m', 'initial', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(app)).scope;
  const T = await s.createTask(scope.id, { title: 'first task' });
  fs.appendFileSync(path.join(T.workPath, 'a.txt'), 'two\r\n');
  await s.commitTask(T.id, 'change a');

  // what one refresh of the review reads (src/ext/review.js _update); the tree reads taskInfo the same way
  const view = async (opts = {}) => {
    started.length = 0;
    const info = await s.taskInfo(T.id, Object.assign({ checkSvn: false, wtMaxAgeMs: 60000 }, opts));
    const message = await s.getCommitMessage(T.id);
    s.listReviews(T.id); s.listArtifacts(T.id); s.getSession(T.id);
    return { info, message, spawned: started.slice() };
  };

  const a = await view();
  assert(a.spawned.length > 0, 'the first read asks git');
  assert.strictEqual(a.info.commits.length, 1);
  assert.deepStrictEqual(a.info.files.map((f) => `${f.status} ${f.path} +${f.add} -${f.del}`), ['M a.txt +1 -0']);
  assert.strictEqual(a.info.worktree.head, T.branch);
  assert.strictEqual(a.info.worktree.dirty.length, 0);
  assert(a.info.baseIsLatest);
  for (let i = 0; i < 3; i++) {
    const b = await view();
    assert.deepStrictEqual(b.spawned, [], `nothing changed: no process (${b.spawned.join(', ')})`);
    assert.deepStrictEqual(b.info, a.info);
    assert.strictEqual(b.message, a.message);
  }
  ok(`nothing changed: a refresh starts no git process (the first read started ${a.spawned.length})`);

  // callers may change what they get without spoiling the next read
  a.info.files.length = 0; a.info.commits.length = 0; a.info.worktree.dirty.push({ code: '??', path: 'x' });
  const a2 = await view();
  assert(a2.info.files.length === 1 && a2.info.commits.length === 1 && a2.info.worktree.dirty.length === 0);
  ok('each read returns its own copy');

  // a new git commit (the agent's) shows up without anyone telling the service
  fs.appendFileSync(path.join(T.workPath, 'b.txt'), 'two\r\n');
  await s.commitTask(T.id, 'change b');
  const c = await view();
  assert.strictEqual(c.info.commits.length, 2);
  assert.strictEqual(c.info.commits[0].subject, 'change b');
  assert.deepStrictEqual(c.info.files.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
  assert(/- change a\n- change b/.test(c.message), c.message);
  assert.notStrictEqual(c.info.tip, a.info.tip);
  assert.deepStrictEqual((await view()).spawned, []);
  ok('new commit: commits, files and the suggested message follow; the read after it is free again');

  // an uncommitted edit changes no git file: seen at once by an exact read and after worktreeTouched (what the
  // extension calls on save / create / delete / window focus), and by itself once the cached status is too old
  W(path.join(T.workPath, 'new.txt'), 'x\r\n');
  const d0 = await view();
  assert.deepStrictEqual(d0.spawned, []);
  assert.strictEqual(d0.info.worktree.dirty.length, 0);
  const old = await view({ wtMaxAgeMs: 1 });
  assert.deepStrictEqual(old.spawned, ['git status']);
  assert.deepStrictEqual(old.info.worktree.dirty, [{ code: '??', path: 'new.txt' }]);
  fs.appendFileSync(path.join(T.workPath, 'a.txt'), 'three\r\n');
  assert.strictEqual((await view()).info.worktree.dirty.length, 1);
  s.worktreeTouched(T.id);
  const d1 = await view();
  assert.deepStrictEqual(d1.spawned, ['git status']);
  assert.deepStrictEqual(d1.info.worktree.dirty.map((x) => x.path).sort(), ['a.txt', 'new.txt']);
  fs.rmSync(path.join(T.workPath, 'new.txt'));
  const exact = await s.taskInfo(T.id, { checkSvn: false });
  assert.deepStrictEqual(exact.worktree.dirty.map((x) => x.path), ['a.txt']);
  assert.deepStrictEqual((await view()).info.worktree.dirty.map((x) => x.path), ['a.txt'], 'an exact read renews what the cheap ones see');
  await s.commitTask(T.id, 'change a again');
  const d2 = await view();
  assert.strictEqual(d2.info.worktree.dirty.length, 0, 'a commit changes the index: status is read again');
  assert.strictEqual(d2.info.commits.length, 3);
  ok('uncommitted files: one git status when told (worktreeTouched), when too old, or after a commit; exact reads always');

  // refs packed by git (gc): the branch file is gone, packed-refs has it
  const git = (...args) => cp.execFileSync(t.git.path, [`--git-dir=${scope.gitDir}`, ...args], { encoding: 'utf8', windowsHide: true });
  git('pack-refs', '--all');
  assert(!fs.existsSync(path.join(scope.gitDir, 'refs', 'heads', ...T.branch.split('/'))), 'branch ref is packed');
  const p0 = await view();
  assert.strictEqual(p0.info.commits.length, 3);
  assert.deepStrictEqual((await view()).spawned, []);
  fs.appendFileSync(path.join(T.workPath, 'b.txt'), 'three\r\n');
  await s.commitTask(T.id, 'after pack');
  assert.strictEqual((await view()).info.commits.length, 4);
  ok('packed refs: still free when unchanged, still follows a commit');

  // the SVN base moves (someone else commits, the scope is read again)
  const other = path.join(ROOT, 'other');
  svn('checkout', url, other);
  W(path.join(other, 'app', 'd.txt'), 'theirs\r\n');
  svn('add', path.join(other, 'app', 'd.txt'));
  svn('commit', '-m', 'theirs', other);
  await s.refreshScope(scope.id, { svnUpdate: true });
  const m = await view();
  assert(!m.info.baseIsLatest && m.info.svnBaseCommitsBehind === 1, JSON.stringify([m.info.baseIsLatest, m.info.svnBaseCommitsBehind]));
  assert.deepStrictEqual((await view()).spawned, []);
  ok('SVN base moved: "behind" follows');

  // task record changes (rename) reach the message without git
  s.renameTask(T.id, 'renamed task');
  const r = await view();
  assert.deepStrictEqual(r.spawned, []);
  assert(r.message.startsWith('renamed task\n') && r.info.task.title === 'renamed task', r.message);
  ok('rename: title and suggested message follow, no git process');

  // a second task and an archived one keep their own data
  const U = await s.createTask(scope.id, { title: 'second task' });
  W(path.join(U.workPath, 'c.txt'), 'c\r\n');
  await s.commitTask(U.id, 'add c');
  const u1 = await s.taskInfo(U.id, { checkSvn: false, wtMaxAgeMs: 60000 });
  assert.deepStrictEqual(u1.files.map((f) => f.path), ['c.txt']);
  assert.strictEqual((await view()).info.files.length, 2);
  await s.removeTask(U.id);
  started.length = 0;
  const ar1 = await s.taskInfo(U.id, { checkSvn: false, wtMaxAgeMs: 60000 });
  assert(ar1.archived && ar1.history && ar1.commits.length === 1 && ar1.files[0].path === 'c.txt', JSON.stringify(ar1));
  started.length = 0;
  const ar2 = await s.taskInfo(U.id, { checkSvn: false, wtMaxAgeMs: 60000 });
  assert.deepStrictEqual(started, []);
  assert.deepStrictEqual(ar2, ar1);
  ok('another task and an archived task: own data, archived history free on the second read');

  // rebase onto the new base, then land: a landed task writes its commit files only when they change
  const sync = await s.syncTask(T.id, {});
  assert(!sync.conflicts || !sync.conflicts.length, JSON.stringify(sync));
  const afterSync = await view();
  assert(afterSync.info.baseIsLatest && afterSync.info.commits.length === 4, JSON.stringify([afterSync.info.baseIsLatest, afterSync.info.commits.length]));
  assert((await s.landTask(T.id)).ok);
  const l1 = await view();
  assert.strictEqual(l1.info.task.status, 'landed');
  assert(l1.info.commit && l1.info.commit.files.length === 2);
  const msgFile = l1.info.commit.messageFile;
  const before = fs.statSync(msgFile).mtimeMs;
  await sleep(30);
  const l2 = await view();
  assert.deepStrictEqual(l2.spawned, [], l2.spawned.join(', '));
  assert.strictEqual(fs.statSync(msgFile).mtimeMs, before, 'commit message file not rewritten');
  assert.strictEqual(fs.readFileSync(msgFile, 'utf8'), l2.message);
  await s.saveCommitMessage(T.id, 'my message\n');
  const l3 = await view();
  assert.strictEqual(l3.message, 'my message\n');
  assert.strictEqual(fs.readFileSync(msgFile, 'utf8'), 'my message\n');
  ok('landed task: free when unchanged, commit message file written only when it changes');

  console.log(`# ${step} ok`);
}

main().then(() => {
  try { cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, windowsHide: true }); } catch (_) { /* leave it */ }
  process.exit(0);
}, (e) => { console.error(e); process.exit(1); });
