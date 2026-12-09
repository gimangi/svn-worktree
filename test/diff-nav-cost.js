'use strict';
require('./hide-windows');
/**
 * What Alt+↓ / Alt+↑ in a task diff costs (service.changeLines, the change lines the keys jump between): the next
 * press on the same file must not start a git process, and every change must still show up (an edit of the file,
 * a new commit, a rename, an archived task).
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\diff-nav-cost.js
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

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-navcost-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const env = require('../src/core/env');

let step = 0;
function ok(msg) { console.log(`  ok ${++step} - ${msg}`); }
const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const lines = (n, f = (i) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\r\n') + '\r\n';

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
  W(path.join(app, 'a.txt'), lines(60));
  W(path.join(app, 'old.txt'), lines(40, (i) => `old ${i}`));
  svn('add', app);
  svn('commit', '-m', 'initial', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(app)).scope;
  const T = await s.createTask(scope.id, { title: 'nav task' });
  const A = path.join(T.workPath, 'a.txt');
  W(A, lines(60, (i) => (i === 10 || i === 30 ? `changed ${i}` : `line ${i}`)));
  await s.commitTask(T.id, 'change a');

  const press = async (file, from) => {
    started.length = 0;
    const at = Date.now();
    const v = await s.changeLines(T.id, file, from);
    return { v, ms: Date.now() - at, spawned: started.slice() };
  };
  const first = await press('a.txt');
  assert.deepStrictEqual(first.v.map((h) => h.new), [10, 30], JSON.stringify(first.v));
  const again = await press('a.txt');
  console.log(`  # first press ${first.ms} ms (${first.spawned.join(', ')}), next ${again.ms} ms (${again.spawned.join(', ') || 'no process'})`);
  assert.deepStrictEqual(again.spawned, [], again.spawned.join(', '));
  assert.deepStrictEqual(again.v, first.v);
  again.v[0].new = 999; // a caller changing the list must not change the next answer
  assert.strictEqual((await press('a.txt')).v[0].new, 10);
  ok('the next press on the same file starts no git process');

  // an edit of the worktree file (the agent writes, or the user in the edit mode saves)
  W(A, lines(60, (i) => (i === 10 || i === 30 || i === 50 ? `changed ${i}` : `line ${i}`)));
  const edited = await press('a.txt');
  assert.deepStrictEqual(edited.v.map((h) => h.new), [10, 30, 50], JSON.stringify(edited.v));
  assert(edited.spawned.length <= 1, edited.spawned.join(', '));
  ok(`an edit of the file shows up at once (${edited.spawned.join(', ')})`);

  // a commit moves the branch: still the same lines, asked again
  await s.commitTask(T.id, 'third change');
  const committed = await press('a.txt');
  assert.deepStrictEqual(committed.v.map((h) => h.new), [10, 30, 50]);
  assert(committed.spawned.length > 0);
  assert.deepStrictEqual((await press('a.txt')).spawned, []);
  ok('a new commit: read again once, then free');

  // a rename (the diff of the new name against the old one)
  fs.renameSync(path.join(T.workPath, 'old.txt'), path.join(T.workPath, 'new.txt'));
  W(path.join(T.workPath, 'new.txt'), lines(40, (i) => (i === 20 ? 'renamed 20' : `old ${i}`)));
  await s.commitTask(T.id, 'rename');
  const ren = (await s.taskInfo(T.id, { checkSvn: false })).files.find((f) => f.path === 'new.txt');
  assert(ren && ren.from === 'old.txt', JSON.stringify(ren));
  const r1 = await press('new.txt', 'old.txt');
  assert.deepStrictEqual(r1.v.map((h) => [h.old, h.new]), [[20, 20]], JSON.stringify(r1.v));
  assert.deepStrictEqual((await press('new.txt', 'old.txt')).spawned, []);
  ok('a renamed file: its change, free on the next press');

  // an archived task: the kept tip, no worktree
  await s.removeTask(T.id);
  const ar = await press('a.txt');
  assert.deepStrictEqual(ar.v.map((h) => h.new), [10, 30, 50], JSON.stringify(ar.v));
  assert.deepStrictEqual((await press('a.txt')).spawned, []);
  ok('archived task: the kept commits, free on the next press');

  console.log(`# ${step} ok`);
}

main().then(() => {
  try { cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, windowsHide: true }); } catch (_) { /* leave it */ }
  process.exit(0);
}, (e) => { console.error(e); process.exit(1); });
