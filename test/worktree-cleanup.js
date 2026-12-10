'use strict';
require('./hide-windows');
/**
 * Worktree folders must not stay behind, and nothing of svnwt may show up in the SVN changes.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\worktree-cleanup.js
 *
 *  - scope data goes to the storage folder (<app home>/scopes), also for a working copy nested in another one
 *  - a worktree folder in use when its task is archived is deleted later (sweepWorktrees), also one an older
 *    version left behind (fresh Service, no step by hand)
 *  - read-only files go; junctions are removed as links (what they point to stays)
 *  - a task whose creation fails or stops half way leaves nothing
 *  - scope data an older version put next to / inside a working copy is moved (rename, or copy when in use)
 *  - a folder still in use: who has it (process, VS Code window), cancel, or retry once it is closed; copy progress
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-clean-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const { Git } = require('../src/core/git');
const store = require('../src/core/store');
const inUse = require('../src/core/inUse');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);
const inside = (child, parent) => path.resolve(child).toLowerCase().startsWith(path.resolve(parent).toLowerCase() + path.sep);

/** A process whose current directory is `dir`: Windows then refuses to delete or rename the folder. */
function hold(dir) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)'], { cwd: dir, windowsHide: true, stdio: 'ignore', env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }) });
  return { pid: child.pid, release: () => new Promise((r) => { child.once('exit', () => setTimeout(r, 300)); child.kill(); }) };
}

async function main() {
  const t = await env.detect(true);
  assert(t.git && t.svn, 'git/svn required');
  const SVN = t.svn.path;
  const svn = (...a) => execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const git = (gitDir, ...a) => execFileSync(t.git.path, ['--git-dir=' + gitDir, ...a], { encoding: 'utf8', windowsHide: true });
  const gitIn = (cwd, ...a) => execFileSync(t.git.path, a, { cwd, encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const url = 'file:///' + repo.replace(/\\/g, '/');
  // outer working copy of the whole repository, and the trunk checked out again inside it (a nested working copy:
  // the same picture as an svn:externals folder)
  const outer = path.join(ROOT, 'outer');
  svn('checkout', url, outer);
  W(path.join(outer, 'trunk', 'common', 'util.h'), 'int util();\r\n');
  W(path.join(outer, 'trunk', 'app', 'main.cpp'), 'int main() { return 0; }\r\n');
  W(path.join(outer, 'trunk', 'app', 'readme.txt'), 'hello\r\n');
  svn('add', path.join(outer, 'trunk'));
  svn('commit', '-m', 'init', outer);
  svn('update', outer);
  const inner = path.join(outer, 'inner');
  svn('checkout', url + '/trunk', inner);
  const svnwtInStatus = (wc) => svn('status', wc).split(/\r?\n/).filter((l) => /\.svnwt/i.test(l));

  // ---------------------------------------------------------------- where scope data goes
  let s = new Service();
  const scope = (await s.initScope(inner, { name: 'inner' })).scope;
  assert(inside(scope.home, path.join(ROOT, 'home', 'scopes')), scope.home);
  assert(!fs.existsSync(path.join(outer, 'inner.svnwt')), 'nothing next to the working copy');
  assert.deepStrictEqual(svnwtInStatus(outer), []);
  ok('scope data of a nested working copy is in <app home>/scopes, the outer working copy shows nothing');

  await assert.rejects(() => s.setStorageRoot(path.join(outer, 'store')), /working copy 밖/);
  await assert.rejects(() => s.setStorageRoot('relative\\dir'), /전체 경로/);
  await assert.rejects(() => s.initScope(path.join(inner, 'app'), { name: 'x', home: path.join(outer, 'x.svnwt') }), /working copy 밖/);
  const custom = path.join(ROOT, 'store');
  assert.strictEqual((await s.setStorageRoot(custom)).changed, true);
  const app = (await s.initScope(path.join(inner, 'app'), { name: 'app' })).scope;
  assert(inside(app.home, custom), app.home);
  assert.strictEqual((await s.setStorageRoot('')).changed, true);
  assert.deepStrictEqual(s.misplacedScopes().map((x) => x.id), ['app'], 'kept under the previous storage folder');
  await s.removeScope('app');
  ok('storage folder: a working copy is refused, another folder is used for new scopes');

  // ---------------------------------------------------------------- a folder in use when the task is archived
  const A = await s.createTask(scope.id, { title: 'in use' });
  W(path.join(A.workPath, 'sub', 'note.txt'), 'not committed\r\n');
  let h = hold(path.join(A.workPath, 'sub'));
  await sleep(500);
  const rmA = await s.removeTask(A.id, { force: true });
  assert.strictEqual(rmA.archived, true);
  assert.strictEqual(rmA.worktreeLeft, A.worktree, JSON.stringify(rmA));
  assert(rmA.warnings.some((w) => /자동으로 지웁니다/.test(w)), rmA.warnings.join('|'));
  assert(fs.existsSync(path.join(A.workPath, 'sub')), 'the folder in use is still there');
  assert(!fs.existsSync(path.join(A.workPath, '.git')), 'no longer a git worktree');
  assert(!fs.existsSync(path.join(A.workPath, 'main.cpp')), 'everything not in use is gone');
  assert(!/in-use/.test(git(scope.gitDir, 'worktree', 'list')), 'registration removed');
  assert.strictEqual(git(scope.gitDir, 'branch', '--list', A.branch).trim(), '', 'branch removed');
  const infoA = await s.taskInfo(A.id);
  assert(infoA.archived && infoA.files.some((f) => f.path === 'sub/note.txt'), 'the uncommitted file is in the archive');
  assert(s.resolveTask(A.id).task.cleanup, 'marked for later');
  let sw = await s.sweepWorktrees();
  assert.deepStrictEqual(sw.removed, []);
  assert.strictEqual(sw.left.length, 1, JSON.stringify(sw));
  await h.release();
  sw = await s.sweepWorktrees();
  assert.deepStrictEqual(sw.removed.map((x) => x.task), [A.id], JSON.stringify(sw));
  assert(!fs.existsSync(A.worktree));
  assert(!s.resolveTask(A.id).task.cleanup);
  assert.deepStrictEqual(await s.sweepWorktrees(), { removed: [], left: [] });
  ok('archived while in use: archived at once, the folder is deleted when nothing uses it any more');

  // ---------------------------------------------------------------- read-only files, junctions
  const B = await s.createTask(scope.id, { title: 'read only and links' });
  const ro = path.join(B.workPath, 'bin', 'lib.dll');
  W(ro, 'MZ');
  fs.chmodSync(ro, 0o444);
  const precious = path.join(ROOT, 'precious');
  W(path.join(precious, 'keep.txt'), 'must stay\r\n');
  fs.symlinkSync(precious, path.join(B.workPath, 'linked'), 'junction');
  const rmB = await s.removeTask(B.id, { force: true });
  assert.strictEqual(rmB.worktreeLeft, null, JSON.stringify(rmB));
  assert(!fs.existsSync(B.worktree));
  assert.strictEqual(fs.readFileSync(path.join(precious, 'keep.txt'), 'utf8'), 'must stay\r\n', 'a junction is removed, not followed');
  ok('read-only files are deleted, a junction is removed without touching what it points to');

  // ---------------------------------------------------------------- left behind by an older version
  const C = await s.createTask(scope.id, { title: 'left by old version' });
  W(path.join(C.workPath, 'app', 'new.txt'), 'x\r\n');
  await s.commitTask(C.id, 'c');
  {
    // what 0.5.14 and earlier left when the folder could not be deleted: archived, folder + registration + branch there
    const f = path.join(scope.home, 'tasks', C.id + '.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const tip = git(scope.gitDir, 'rev-parse', 'refs/heads/' + C.branch).trim();
    git(scope.gitDir, 'update-ref', `refs/svnwt/archive/${C.id}`, tip);
    Object.assign(j, { status: 'archived', archivedAt: new Date().toISOString(), archive: { ref: `refs/svnwt/archive/${C.id}`, tip, base: j.baseCommit, commits: 1, files: 1 } });
    fs.writeFileSync(f, JSON.stringify(j, null, 2));
  }
  s = new Service(); // the new version starts
  sw = await s.sweepWorktrees();
  assert.deepStrictEqual(sw.removed.map((x) => x.task), [C.id], JSON.stringify(sw));
  assert(!fs.existsSync(C.worktree));
  assert(!/left-by-old/.test(git(scope.gitDir, 'worktree', 'list')));
  assert.strictEqual(git(scope.gitDir, 'branch', '--list', C.branch).trim(), '');
  assert((await s.taskInfo(C.id)).files.some((f) => f.path === 'app/new.txt'), 'history still there');
  ok('upgrade: a folder an older version left behind goes at the first sweep');

  // ---------------------------------------------------------------- creation that fails / stops half way
  const before = fs.readdirSync(scope.worktreeRoot);
  const raw = Git.prototype.raw;
  Git.prototype.raw = function (args, opts) { return args[0] === 'reset' ? Promise.resolve({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('disk full') }) : raw.call(this, args, opts); };
  await assert.rejects(() => s.createTask(scope.id, { title: 'fails' }), /체크아웃 실패/);
  Git.prototype.raw = raw;
  assert.deepStrictEqual(fs.readdirSync(scope.worktreeRoot), before, 'no folder left');
  assert(!/fails/.test(git(scope.gitDir, 'branch', '--list')) && !/fails/.test(git(scope.gitDir, 'worktree', 'list')));
  assert(!fs.readdirSync(path.join(scope.home, 'tasks')).some((x) => x.endsWith('.creating')));
  // VS Code closed during the checkout: folder + note of a process that is gone
  const dead = path.join(scope.worktreeRoot, '900-dead');
  W(path.join(dead, 'half.txt'), 'x');
  W(path.join(scope.home, 'tasks', '900-dead.creating'), JSON.stringify({ pid: 999999, host: os.hostname(), branch: 'task/900-dead', worktree: dead }));
  // one being made right now, and a folder svnwt knows nothing about
  const making = path.join(scope.worktreeRoot, '901-making');
  W(path.join(making, 'half.txt'), 'x');
  W(path.join(scope.home, 'tasks', '901-making.creating'), JSON.stringify({ pid: process.pid, host: os.hostname(), branch: 'task/901-making', worktree: making }));
  const unknown = path.join(scope.worktreeRoot, 'my-own-folder');
  W(path.join(unknown, 'mine.txt'), 'x');
  sw = await s.sweepWorktrees();
  assert(!fs.existsSync(dead) && !fs.existsSync(path.join(scope.home, 'tasks', '900-dead.creating')), JSON.stringify(sw));
  assert(fs.existsSync(path.join(making, 'half.txt')), 'a task being created is left alone');
  assert(fs.existsSync(path.join(unknown, 'mine.txt')), 'a folder no task names is left alone');
  fs.rmSync(path.join(scope.home, 'tasks', '901-making.creating'));
  ok('a failed or interrupted task creation leaves no folder, branch or registration');

  // ---------------------------------------------------------------- data an older version put inside a working copy
  // 0.5.14 and earlier: <working copy>.svnwt/<id> next to the working copy root = inside the outer working copy
  const legacyHome = path.join(outer, 'inner.svnwt', 'legacy');
  const exists = fs.existsSync;
  fs.existsSync = (p) => (String(p).toLowerCase() === path.join(outer, '.svn').toLowerCase() ? false : exists(p)); // the old version did not look
  s._pickHome = () => legacyHome;
  const L = (await s.initScope(path.join(inner, 'common'), { name: 'legacy' })).scope;
  fs.existsSync = exists;
  delete s._pickHome;
  assert.strictEqual(L.home, legacyHome);
  const T1 = await s.createTask(L.id, { title: 'moves along' });
  W(path.join(T1.workPath, 'committed.txt'), 'committed\r\n');
  await s.commitTask(T1.id, 'one');
  W(path.join(T1.workPath, 'dirty.txt'), 'not committed\r\n');
  const T2 = await s.createTask(L.id, { title: 'archived before' });
  W(path.join(T2.workPath, 'old.txt'), 'old\r\n');
  await s.removeTask(T2.id, { force: true });
  assert(svnwtInStatus(outer).length > 0, 'the symptom: the outer working copy lists inner.svnwt');
  // another scope's "local changes" must not offer svnwt's own folder (discarding it would delete the repository)
  const O = (await s.initScope(outer, { name: 'outer' })).scope;
  const changes = (await s.scopeChanges(O.id)).changes.map((c) => c.path);
  assert(!changes.some((p) => /\.svnwt/i.test(p)), changes.join(', '));
  await s.removeScope(O.id);

  s = new Service(); // the new version starts
  const mis = s.misplacedScopes();
  assert.deepStrictEqual(mis.map((x) => x.id), ['legacy']);
  assert.strictEqual(mis[0].insideWc.toLowerCase(), outer.toLowerCase());
  assert.strictEqual(mis[0].blocked, null);
  // something still has the old worktree open (another window, a terminal): copied instead of renamed
  h = hold(T1.workPath);
  await sleep(500);
  const mv = await s.relocateScope('legacy');
  assert.strictEqual(mv.moved, true);
  assert.strictEqual(mv.how, 'copy', JSON.stringify(mv));
  assert(inside(mv.home, path.join(ROOT, 'home', 'scopes')), mv.home);
  assert.strictEqual(mv.oldLeft, true);
  const L2 = s.resolveScope('legacy');
  assert.strictEqual(L2.home, mv.home);
  const t1 = s.resolveTask(T1.id).task;
  assert(inside(t1.workPath, mv.home), t1.workPath);
  assert.deepStrictEqual(mv.worktrees, [{ task: T1.id, from: T1.workPath, to: t1.workPath }]);
  let info = await s.taskInfo(T1.id);
  assert.deepStrictEqual(info.files.map((f) => f.path), ['committed.txt']);
  assert.deepStrictEqual(info.worktree.dirty.map((d) => d.path), ['dirty.txt'], 'uncommitted file came along');
  assert.strictEqual(info.worktree.head, T1.branch);
  assert(gitIn(t1.workPath, 'status', '--porcelain').includes('dirty.txt'), 'plain git works in the moved worktree');
  assert((await s.commitTask(T1.id, 'two')).committed);
  assert((await s.taskInfo(T2.id)).files.some((f) => f.path === 'old.txt'), 'archived history came along');
  const T3 = await s.createTask('legacy', { title: 'after the move' });
  assert(inside(T3.workPath, mv.home));
  assert.deepStrictEqual(s.misplacedScopes(), []);
  await h.release();
  sw = await s.sweepWorktrees();
  assert(!fs.existsSync(legacyHome) && !fs.existsSync(path.join(outer, 'inner.svnwt')), JSON.stringify(sw));
  assert.deepStrictEqual(svnwtInStatus(outer), [], 'gone from the SVN changes');
  assert(!store.loadRegistry().trash);
  ok('upgrade: scope data inside a working copy is moved (copied while in use), the old folder goes afterwards');

  // ---------------------------------------------------------------- next to the working copy, with linked folders
  const wc2 = path.join(ROOT, 'wc2');
  svn('checkout', url, wc2);
  const sibling = path.join(ROOT, 'wc2.svnwt', 'app2');
  s._pickHome = () => sibling;
  const P = (await s.initScope(path.join(wc2, 'trunk', 'app'), { name: 'app2', linkOutside: true })).scope;
  delete s._pickHome;
  const U = await s.createTask(P.id, { title: 'linked' });
  assert(fs.existsSync(path.join(U.worktree, 'trunk', 'common', 'util.h')), 'sibling folder linked into the worktree');
  W(path.join(U.workPath, 'more.txt'), 'm\r\n');
  await s.commitTask(U.id, 'more');
  s = new Service();
  assert.deepStrictEqual(s.misplacedScopes().map((x) => [x.id, x.insideWc]), [['app2', null]]);
  const mv2 = await s.relocateScope('app2');
  assert.strictEqual(mv2.how, 'rename', JSON.stringify(mv2));
  assert(!fs.existsSync(path.join(ROOT, 'wc2.svnwt')), 'the folder next to the working copy is gone');
  const u = s.resolveTask(U.id).task;
  assert(inside(u.workPath, mv2.home));
  assert(fs.existsSync(path.join(u.worktree, 'trunk', 'common', 'util.h')), 'link still works');
  assert.deepStrictEqual((await s.taskInfo(U.id)).files.map((f) => f.path), ['more.txt']);
  W(path.join(u.workPath, 'again.txt'), 'a\r\n');
  assert((await s.commitTask(U.id, 'again')).committed);
  const rmU = await s.removeTask(U.id, { force: true });
  assert.strictEqual(rmU.worktreeLeft, null, JSON.stringify(rmU));
  assert(fs.existsSync(path.join(wc2, 'trunk', 'common', 'util.h')), 'the working copy behind the link is untouched');
  ok('upgrade: scope data next to the working copy is renamed into the storage folder, links keep working');

  // ---------------------------------------------------------------- copy with links: made again, never followed
  const sibling3 = path.join(ROOT, 'wc2.svnwt', 'app3');
  await s.removeScope('app2');
  s._pickHome = () => sibling3;
  const Q = (await s.initScope(path.join(wc2, 'trunk', 'app'), { name: 'app3', linkOutside: true })).scope;
  delete s._pickHome;
  const V = await s.createTask(Q.id, { title: 'linked copy' });
  h = hold(V.workPath);
  await sleep(500);
  const steps3 = [];
  const mv3 = await new Service().relocateScope('app3', { onStep: (m) => steps3.push(m) });
  assert.strictEqual(mv3.how, 'copy');
  assert(steps3.some((m) => /^복사 중 \d+ KB \/ \d+ (KB|MB) \(\d+%\)$/.test(m)), steps3.join(' | '));
  s = new Service();
  const v = s.resolveTask(V.id).task;
  assert(fs.lstatSync(path.join(v.worktree, 'trunk', 'common')).isSymbolicLink(), 'the link was made again in the copy');
  assert(fs.existsSync(path.join(v.worktree, 'trunk', 'common', 'util.h')));
  await h.release();
  await s.sweepWorktrees();
  assert(!fs.existsSync(path.join(ROOT, 'wc2.svnwt')));
  assert(fs.existsSync(path.join(wc2, 'trunk', 'common', 'util.h')), 'deleting the old folder did not follow its links');
  assert.strictEqual(svn('status', wc2).trim(), '', 'working copy unchanged');
  ok('copy of a scope with linked folders: links are made again, the working copy behind them is untouched');

  // ---------------------------------------------------------------- in use: who has it, cancel, retry once closed
  const sibling5 = path.join(ROOT, 'wc2.svnwt', 'app5');
  await s.removeScope('app3', { force: true });
  s._pickHome = () => sibling5;
  const Z = (await s.initScope(path.join(wc2, 'trunk', 'app'), { name: 'app5' })).scope;
  delete s._pickHome;
  const Zt = await s.createTask(Z.id, { title: 'held' });
  h = hold(Zt.workPath);
  await sleep(500);
  // a VS Code window with the worktree open answers the "releasing" event (src/ext/extension.js onReleasing)
  const evFile = store.eventsFile();
  const win = fs.watch(path.dirname(evFile), () => {
    const e = store.readJson(evFile, null);
    if (e && e.detail && e.detail.releasing) inUse.writeReply(e.detail.releasing, { folders: [Zt.workPath], terminals: [{ name: 'pwsh', pid: h.pid }] });
  });
  const asked = [];
  await assert.rejects(new Service().relocateScope('app5', { onRenameBlocked: async (b) => { asked.push(b); return undefined; } }), (e) => e.cancelled === true);
  assert.strictEqual(asked.length, 1);
  assert.deepStrictEqual(asked[0].holders.windows.map((w) => w.folders), [[Zt.workPath]], JSON.stringify(asked[0]));
  assert(!asked[0].holders.processes.some((p) => p.pid === h.pid), 'a VS Code terminal is not listed twice');
  s = new Service();
  assert.strictEqual(s.resolveScope('app5').home, sibling5, 'cancelled: the scope stays where it was');
  assert(!fs.existsSync(path.join(process.env.SVNWT_HOME, 'relocate-app5.json')));
  win.close();
  fs.rmSync(path.join(process.env.SVNWT_HOME, 'releasing'), { recursive: true, force: true });
  const steps5 = [];
  let asked5 = null;
  const mv5 = await new Service().relocateScope('app5', {
    onStep: (m) => steps5.push(m),
    onRenameBlocked: async (b) => { asked5 = b; await h.release(); return 'retry'; },
  });
  assert(asked5 && asked5.holders.processes.some((p) => p.pid === h.pid && p.how === 'cwd'), JSON.stringify(asked5));
  assert.strictEqual(mv5.how, 'rename', `closed, then tried again: renamed, not copied ${JSON.stringify(mv5)} ${steps5.join(' | ')}`);
  assert(!steps5.some((m) => /복사/.test(m)), steps5.join(' | '));
  assert.strictEqual(new Service().resolveTask(Zt.id).task.workPath.toLowerCase().startsWith(mv5.home.toLowerCase()), true);
  ok('folder in use: the process and the VS Code window holding it are named; cancel keeps it, retry renames it');

  // ---------------------------------------------------------------- VS Code closed in the middle of a move
  const sibling4 = path.join(ROOT, 'wc2.svnwt', 'app4');
  s = new Service();
  await s.removeScope('app5', { force: true });
  s._pickHome = () => sibling4;
  const X = (await s.initScope(path.join(wc2, 'trunk', 'common'), { name: 'app4' })).scope;
  delete s._pickHome;
  const Y = await s.createTask(X.id, { title: 'crash' });
  const to4 = path.join(s.storageRoot(), 'app4');
  fs.renameSync(sibling4, to4); // renamed, and then the process died
  W(path.join(process.env.SVNWT_HOME, 'relocate-app4.json'), JSON.stringify({ scope: 'app4', from: sibling4, to: to4, phase: 'moving', pid: 999999, host: os.hostname() }));
  s = new Service();
  assert.strictEqual(s.resolveScope('app4').home, to4);
  const y = s.resolveTask(Y.id).task;
  assert(inside(y.workPath, to4));
  assert.strictEqual((await s.taskInfo(Y.id)).worktree.head, Y.branch);
  assert(!fs.existsSync(path.join(process.env.SVNWT_HOME, 'relocate-app4.json')));
  ok('a move interrupted after the rename is finished at the next start');

  console.log(`\n${n} checks passed`);
}

main().then(() => {
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', `Remove-Item -Recurse -Force -LiteralPath '${ROOT}'`], { windowsHide: true, cwd: os.tmpdir() }); } catch (_) { /* leave it */ }
}, (e) => { console.error(e); console.error(`\nFAILED (files kept in ${ROOT})`); process.exit(1); });
