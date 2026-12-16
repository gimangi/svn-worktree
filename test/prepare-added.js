'use strict';
require('./hide-windows');
/**
 * 커밋 준비 and the files a task adds: each has to be svn-added (A) and in the task's changelist, or the TortoiseSVN
 * commit dialog does not list it and the commit goes without the new file.
 *  - 커밋 준비 갱신 while the same new file was set aside when 커밋 준비 began (자동 반영 had put it there, or the user):
 *    the file stayed there unversioned and was never added again
 *  - a new file that is in the working copy already, unversioned, with the task's content
 *  - '@' in a path (logo@2x.png): svn read it as a peg revision and the whole command stopped
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\prepare-added.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-prepadd-'));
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
  for (const x of ['A.cs', 'B.cs', 'C.cs', 'D.cs']) W(f(x), `${x} base\r\n`);
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const live = createLive(s);
  const tw = (T, rel) => path.join(T.workPath, 'Web', rel);
  /** "A  New.cs [changelist]" per changed item, sorted (folders have no changelist) */
  const st = async () => (await (await s.svn()).status(scope.svnPath))
    .map((e) => `${e.item} ${path.relative(web, e.path).replace(/\\/g, '/')}${e.changelist ? ` [${e.changelist}]` : ''}`).sort();
  const gone = async (T) => { await s.removeTask(T.id, { force: true }); await live.sync(scope.id); };

  // 1) 자동 반영 has the task's new files in the working copy (A); 커밋 준비 sets them aside and puts the task
  {
    const T = await s.createTask(scope.id, { title: 'live refresh' });
    W(tw(T, 'Q1.cs'), 'q1\r\n'); W(tw(T, 'QD/Q2.cs'), 'q2\r\n'); W(tw(T, 'C.cs'), 'C one\r\n');
    await s.commitTask(T.id, 'one');
    await live.sync(scope.id);
    const before = await st();
    const cl = s.resolveTask(T.id).task.changelist;
    // (자동 반영 has its files in the task's changelist too, since 0.5.32)
    const prepared = [`added Q1.cs [${cl}]`, 'added QD', `added QD/Q2.cs [${cl}]`, `modified C.cs [${cl}]`];
    assert.deepStrictEqual(before, prepared);
    assert((await s.stashCommit(T.id)).ok);
    assert.deepStrictEqual(await st(), prepared);
    // the agent goes on: another file changes
    W(tw(T, 'C.cs'), 'C two\r\n');
    let r = await s.refreshStashCommit(T.id);
    assert(r.ok, JSON.stringify(r));
    assert.deepStrictEqual(await st(), prepared, 'the new files are still added and in the changelist');
    ok('자동 반영 → 커밋 준비 → 커밋 준비 갱신: the new files stay added (A) in the changelist');
    // … and one of the new files itself
    W(tw(T, 'Q1.cs'), 'q1 v2\r\n');
    r = await s.refreshStashCommit(T.id);
    assert(r.ok, JSON.stringify(r));
    assert.deepStrictEqual(await st(), prepared);
    assert.strictEqual(fs.readFileSync(f('Q1.cs'), 'utf8'), 'q1 v2\r\n');
    ok('… also when the new commit changes the new file (was "양쪽에서 새로 추가됨": 커밋 준비 undone)');
    const c = await s.endCommit(T.id);
    assert(!c.committed && !c.errors.length && !c.kept.length, JSON.stringify(c));
    await live.sync(scope.id);
    assert.deepStrictEqual(await st(), before);
    await gone(T);
    assert.deepStrictEqual(await st(), []);
    ok('커밋 준비 취소: the working copy is as 자동 반영 had it');
  }

  // 2) no 자동 반영: the user had the same new file there, svn-added by hand
  {
    W(f('H1.cs'), 'h1\r\n'); svn('add', f('H1.cs'));
    const T = await s.createTask(scope.id, { title: 'own add' });
    W(tw(T, 'H1.cs'), 'h1\r\n'); W(tw(T, 'D.cs'), 'D one\r\n');
    await s.commitTask(T.id, 'one');
    const cl = s.resolveTask(T.id).task.changelist;
    assert((await s.stashCommit(T.id)).ok);
    W(tw(T, 'D.cs'), 'D two\r\n');
    const r = await s.refreshStashCommit(T.id);
    assert(r.ok, JSON.stringify(r));
    assert.deepStrictEqual(await st(), [`added H1.cs [${cl}]`, `modified D.cs [${cl}]`]);
    const c = await s.endCommit(T.id);
    assert(!c.committed && !c.errors.length && !c.kept.length, JSON.stringify(c));
    assert.deepStrictEqual(await st(), ['added H1.cs'], 'the user\'s own add is back');
    await gone(T);
    svn('revert', f('H1.cs')); fs.unlinkSync(f('H1.cs'));
    ok('a new file the user had svn-added too: still added after 커밋 준비 갱신, the user\'s back after 취소');
  }

  // 3) the task's new file is in the working copy already, unversioned, same content: nothing to write, but svn add
  {
    W(f('Same.cs'), 'same\r\n');
    const T = await s.createTask(scope.id, { title: 'same file there' });
    W(tw(T, 'Same.cs'), 'same\r\n'); W(tw(T, 'A.cs'), 'A one\r\n');
    await s.commitTask(T.id, 'one');
    const cl = s.resolveTask(T.id).task.changelist;
    const r = await s.landTask(T.id);
    assert(r.ok, JSON.stringify(r));
    assert.deepStrictEqual(await st(), [`added Same.cs [${cl}]`, `modified A.cs [${cl}]`]);
    await s.unlandTask(T.id);
    await gone(T);
    assert.deepStrictEqual((await st()).filter((x) => !/^unversioned/.test(x)), []);
    try { fs.unlinkSync(f('Same.cs')); } catch (_) { /* gone with the task */ }
    ok('changelist: a new file already there unversioned with the same content is svn-added');
  }

  // 4) '@' in a path
  {
    const T = await s.createTask(scope.id, { title: 'at sign' });
    W(tw(T, 'img/logo@2x.png'), 'png\r\n'); W(tw(T, 'P.cs'), 'p\r\n'); W(tw(T, 'A.cs'), 'A at\r\n');
    await s.commitTask(T.id, 'one');
    const cl = s.resolveTask(T.id).task.changelist;
    const prepared = [`added P.cs [${cl}]`, 'added img', `added img/logo@2x.png [${cl}]`, `modified A.cs [${cl}]`];
    let r = await s.stashCommit(T.id);
    assert(r.ok, JSON.stringify(r));
    assert.deepStrictEqual(await st(), prepared);
    assert(!(await s.commitDone(T.id)));
    let c = await s.endCommit(T.id);
    assert(!c.committed && !c.errors.length && !c.kept.length, JSON.stringify(c));
    assert.deepStrictEqual(await st(), []);
    ok('커밋 준비 of a task that adds logo@2x.png (was: svn add failed for every new file of the task)');

    await live.sync(scope.id);
    const liveSt = prepared; // in the task's changelist as well, since 0.5.32
    assert.deepStrictEqual(await st(), liveSt, '자동 반영 adds them (was: left unversioned, no word)');
    r = await s.stashCommit(T.id);
    assert(r.ok, JSON.stringify(r));
    assert.deepStrictEqual(await st(), prepared);
    c = await s.endCommit(T.id);
    assert(!c.committed && !c.errors.length && !c.kept.length, JSON.stringify(c));
    await live.sync(scope.id);
    assert.deepStrictEqual(await st(), liveSt);
    await gone(T);
    assert.deepStrictEqual(await st(), [], 'taken out again (was: every file of the task stayed)');
    ok('자동 반영 with logo@2x.png: added, set aside by 커밋 준비, back, and out with the task');
  }

  // 5) a change of the user's own with '@' in the working copy while another task is prepared
  {
    W(f('user@home.cs'), 'user\r\n'); svn('add', f('user@home.cs') + '@');
    W(f('B.cs'), 'B user\r\n');
    const before = await st();
    assert.deepStrictEqual(before, ['added user@home.cs', 'modified B.cs']);
    const T = await s.createTask(scope.id, { title: 'other' });
    W(tw(T, 'N.cs'), 'n\r\n');
    await s.commitTask(T.id, 'one');
    const cl = s.resolveTask(T.id).task.changelist;
    assert((await s.stashCommit(T.id)).ok);
    assert.deepStrictEqual(await st(), [`added N.cs [${cl}]`], 'only the task (was: nothing of the user\'s was set aside)');
    const c = await s.endCommit(T.id);
    assert(!c.committed && !c.errors.length && !c.kept.length, JSON.stringify(c));
    assert.deepStrictEqual(await st(), before);
    assert.strictEqual(fs.readFileSync(f('user@home.cs'), 'utf8'), 'user\r\n');
    ok('the user\'s own change with @ in its name is set aside and comes back');
  }

  console.log(`\n${n} checks passed`);
}

main().then(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) { /* read-only .svn / git files */ } }, (e) => { console.error(e.stack || e); console.error('kept:', ROOT); process.exit(1); });
