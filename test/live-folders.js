'use strict';
require('./hide-windows');
/**
 * 자동 반영 (src/core/live.js) and folders: a folder made for a task's new file goes with the last file in it,
 * whichever task that file was of; a folder of the user's that svn add versioned along is not versioned any more once
 * no task has a file in it. Nothing is left as an added (A) folder in the commit dialog.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\live-folders.js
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

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-livedir-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const { createLive } = require('../src/core/live');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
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
  W(f('A.cs'), 'A base\r\n');
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const live = createLive(s);
  const st = () => svn('status', path.join(wc, 'trunk')).split(/\r?\n/).filter((l) => l && !l.startsWith('---')).map((l) => `${l[0]} ${path.relative(web, l.slice(8)).replace(/\\/g, '/')}`).sort();
  const tw = (T, rel) => path.join(T.workPath, 'Web', rel);
  const rec = () => live._read(s.resolveScope(scope.id));
  const two = async () => {
    const T1 = await s.createTask(scope.id, { title: 'one' });
    W(tw(T1, 'Shared/X.cs'), 'x\r\n');
    const T2 = await s.createTask(scope.id, { title: 'two' });
    W(tw(T2, 'Shared/Deep/Y.cs'), 'y\r\n');
    await live.sync(scope.id, { tasks: [T1.id] }); // T1 makes the folder
    await live.sync(scope.id, { tasks: [T2.id] });
    assert.deepStrictEqual(st(), ['A Shared', 'A Shared/Deep', 'A Shared/Deep/Y.cs', 'A Shared/X.cs']);
    return [T1, T2];
  };
  const done = async (...tasks) => { for (const T of tasks) await s.removeTask(T.id, { force: true }); await live.sync(scope.id); assert.deepStrictEqual(st(), []); };

  // 1) two tasks add files into the same new folder, and the task that made it goes first
  {
    const [T1, T2] = await two();
    await live.takeBack(T1.id);
    assert.deepStrictEqual(st(), ['A Shared', 'A Shared/Deep', 'A Shared/Deep/Y.cs'], 'the folder stays for the other task');
    assert.deepStrictEqual((await s.scopeChanges(scope.id)).changes, [], 'still 자동 반영\'s, not a left-over local change');
    await live.takeBack(T2.id);
    assert.deepStrictEqual(st(), [], 'no added folder left');
    assert(!fs.existsSync(f('Shared')));
    assert.deepStrictEqual([rec().dirs, rec().adds], [[], []]);
    await done(T1, T2);
  }
  ok('a folder two tasks add files into goes with the last file, when the task that made it went first');

  // 2) the same with the tasks removed, and with the last file removed in the worktree
  {
    const [T1, T2] = await two();
    await s.removeTask(T1.id, { force: true });
    await live.sync(scope.id, { tasks: [] });
    assert.deepStrictEqual(st(), ['A Shared', 'A Shared/Deep', 'A Shared/Deep/Y.cs']);
    fs.rmSync(tw(T2, 'Shared'), { recursive: true, force: true });
    W(tw(T2, 'A.cs'), 'A two\r\n');
    await live.sync(scope.id, { tasks: [T2.id] });
    assert.deepStrictEqual(st(), ['M A.cs'], 'the folder went with the file the task no longer adds');
    await done(T2);
  }
  ok('the same when the task was removed, and when the last file leaves a task that stays');

  // 3) the task that made the folder stays, without a file in it; the folder goes with the other task's file
  {
    const [T1, T2] = await two();
    fs.rmSync(tw(T1, 'Shared'), { recursive: true, force: true });
    W(tw(T1, 'A.cs'), 'A one\r\n');
    await live.sync(scope.id, { tasks: [T1.id] });
    assert.deepStrictEqual(st(), ['A Shared', 'A Shared/Deep', 'A Shared/Deep/Y.cs', 'M A.cs']);
    await live.takeBack(T2.id);
    assert.deepStrictEqual(st(), ['M A.cs']);
    await done(T1, T2);
  }
  ok('and when the task that made it stays without a file in it');

  // 4) every task out at once
  {
    const [T1, T2] = await two();
    await live.clear(scope.id);
    assert.deepStrictEqual(st(), []);
    assert(!fs.existsSync(f('Shared')));
    await done(T1, T2);
  }
  ok('clear leaves no folder');

  // 5) the user's own folder, not versioned: svn add versions it along with the task's file, and it is the user's again after
  {
    W(f('Mine/note.txt'), 'mine\r\n');
    fs.mkdirSync(f('Mine/In'));
    const T = await s.createTask(scope.id, { title: 'in mine' });
    W(tw(T, 'Mine/In/T.cs'), 't\r\n');
    W(tw(T, 'Mine/In/New/U.cs'), 'u\r\n');
    await live.sync(scope.id, { tasks: [T.id] });
    assert.deepStrictEqual(st(), ['? Mine/note.txt', 'A Mine', 'A Mine/In', 'A Mine/In/New', 'A Mine/In/New/U.cs', 'A Mine/In/T.cs']);
    assert.deepStrictEqual([rec().tasks[T.id].dirs, rec().tasks[T.id].adds.sort()], [['Web/Mine/In/New'], ['Web/Mine', 'Web/Mine/In']]);
    const c = await countSvn(() => live.sync(scope.id, { tasks: [T.id] }));
    assert.deepStrictEqual(c.svn, [], 'nothing new: no svn process');
    await live.takeBack(T.id);
    assert.deepStrictEqual(st(), ['? Mine'], 'not versioned again');
    assert.strictEqual(fs.readFileSync(f('Mine/note.txt'), 'utf8'), 'mine\r\n');
    assert(fs.existsSync(f('Mine/In')) && !fs.existsSync(f('Mine/In/New')), 'the user\'s folders stay, the one made for the task goes');
    assert.deepStrictEqual([rec().dirs, rec().adds], [[], []]);

    // put in again, and the user adds a file of their own in the folder: the folder is the user's change now
    await live.putBack(T.id);
    assert.deepStrictEqual(st(), ['? Mine/note.txt', 'A Mine', 'A Mine/In', 'A Mine/In/New', 'A Mine/In/New/U.cs', 'A Mine/In/T.cs']);
    svn('add', f('Mine/note.txt'));
    await s.removeTask(T.id, { force: true });
    await live.sync(scope.id);
    assert.deepStrictEqual(st(), ['? Mine/In', 'A Mine', 'A Mine/note.txt'], 'the folder the user added a file in stays added; the one below it is not versioned again');
    assert.deepStrictEqual([rec().dirs, rec().adds], [[], []], 'and is not looked at again');
    svn('revert', '-R', f('Mine'));
    fs.rmSync(f('Mine'), { recursive: true, force: true });
    assert.deepStrictEqual(st(), []);
  }
  ok('a folder of the user\'s that a task\'s new file versioned is not versioned any more when the task goes');

  // 6) a folder made for a task that the user committed by hand meanwhile is in the repository: left alone
  {
    const T = await s.createTask(scope.id, { title: 'committed by hand' });
    W(tw(T, 'Kept/K.cs'), 'k\r\n');
    await live.sync(scope.id, { tasks: [T.id] });
    svn('commit', '-m', 'by hand', '--depth', 'empty', f('Kept'));
    await live.takeBack(T.id);
    assert.deepStrictEqual(st(), []);
    assert(fs.existsSync(f('Kept')), 'a folder in the repository is not removed');
    assert.deepStrictEqual([rec().dirs, rec().adds], [[], []]);
    await done(T);
  }
  ok('a folder committed by hand meanwhile stays');

  // 7) a record of 0.5.30 and before (no adds, folders known to the task that made them only)
  {
    const [T1, T2] = await two();
    const file = path.join(s.resolveScope(scope.id).home, 'live.json');
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete old.dirs; delete old.adds;
    assert.deepStrictEqual([old.tasks[T1.id].dirs, old.tasks[T2.id].dirs], [['Web/Shared'], ['Web/Shared/Deep']]);
    fs.writeFileSync(file, JSON.stringify(old));
    await live.takeBack(T1.id);
    await live.takeBack(T2.id);
    assert.deepStrictEqual(st(), []);
    await done(T1, T2);
  }
  ok('with a record written before this version');

  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
