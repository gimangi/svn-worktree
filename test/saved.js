'use strict';
require('./hide-windows');
/**
 * 보관본 (service.listSaved / restoreSaved / deleteSaved): what svnwt took off the working copy, listed and put back.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\saved.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-saved-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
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
  const url = 'file:///' + repo.replace(/\\/g, '/');
  const wc = path.join(ROOT, 'wc');
  svn('checkout', url, wc);
  const app = path.join(wc, 'trunk', 'Web');
  W(path.join(app, 'Home.cshtml'), 'home\r\n');
  W(path.join(app, 'Web.config'), '<configuration/>\r\n');
  W(path.join(app, 'Site.css'), 'a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\n');
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const T = await s.createTask(scope.id, { title: 'home' });
  W(path.join(T.workPath, 'Web', 'Home.cshtml'), 'home (task)\r\n');
  await s.commitTask(T.id, 'home');
  assert.strictEqual(s.savedCount(scope.id), 0);

  // 1) a set-aside edit that cannot go back: SVN changed the same line while the task was applied
  W(path.join(app, 'Web.config'), '<configuration debug="true"/>\r\n');
  const r = await s.localApply(T.id, { build: false });
  assert(r.ok, JSON.stringify(r));
  assert.strictEqual(s.savedCount(scope.id), 0, 'the stash of the 로컬 반영 in progress is not a 보관본');
  const copies = fs.readdirSync(r.stash).filter((x) => /Web\.config$/.test(x));
  assert(copies.length >= 1, `copies carry the file name: ${fs.readdirSync(r.stash)}`);
  const wc2 = path.join(ROOT, 'wc2');
  svn('checkout', url, wc2);
  W(path.join(wc2, 'trunk', 'Web', 'Web.config'), '<configuration mode="new"/>\r\n');
  svn('commit', '-m', 'config from someone else', wc2);
  svn('update', wc);
  const e = await s.endTest(T.id);
  assert.deepStrictEqual(e.kept.map((k) => k.path), ['Web/Web.config'], JSON.stringify(e));
  let sets = s.listSaved(scope.id);
  assert.strictEqual(sets.length, 1);
  assert.strictEqual(sets[0].kind, 'test');
  assert.strictEqual(sets[0].task.no, T.no);
  assert.deepStrictEqual(sets[0].files.map((f) => f.path), ['Web/Web.config']);
  assert.strictEqual(R(sets[0].files[0].copy), '<configuration debug="true"/>\r\n');
  assert.strictEqual(s.savedCount(scope.id), 1);
  ok('로컬 반영: the edit that could not go back is listed with its task and file');

  let x = await s.restoreSaved(scope.id, sets[0].id);
  assert.deepStrictEqual(x.conflicts, ['Web/Web.config']);
  assert.strictEqual(R(path.join(app, 'Web.config')), '<configuration mode="new"/>\r\n', 'not overwritten without force');
  assert.strictEqual(s.listSaved(scope.id).length, 1);
  x = await s.restoreSaved(scope.id, sets[0].id, ['Web/Web.config'], { force: true });
  assert.deepStrictEqual(x.restored, ['Web/Web.config']);
  assert.strictEqual(R(path.join(app, 'Web.config')), '<configuration debug="true"/>\r\n');
  sets = s.listSaved(scope.id);
  assert.strictEqual(sets.length, 1, 'the restored set is gone, the overwritten content is a new one');
  assert.strictEqual(sets[0].kind, 'replaced');
  assert.strictEqual(R(sets[0].files[0].copy), '<configuration mode="new"/>\r\n');
  assert(!fs.existsSync(r.stash), 'emptied set folder removed');
  ok('다시 꺼내기: a conflict is reported, then overwritten with the current content kept as a new 보관본');
  s.deleteSaved(scope.id, sets[0].id);
  assert.strictEqual(s.savedCount(scope.id), 0);
  svn('revert', path.join(app, 'Web.config'));
  ok('보관본 지우기');

  // 2) changelist 만들기 overwrote a local edit of the same line: kept while the task is there, back after
  const T2 = await s.createTask(scope.id, { title: 'css' });
  W(path.join(T2.workPath, 'Web', 'Site.css'), 'a (task)\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\n');
  await s.commitTask(T2.id, 'css');
  W(path.join(app, 'Site.css'), 'a (mine)\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\n');
  const land = await s.landTask(T2.id, { overwrite: true });
  assert(land.ok && land.backupDir, JSON.stringify(land));
  assert.strictEqual(R(path.join(app, 'Site.css')), 'a (task)\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\n');
  sets = s.listSaved(scope.id);
  assert.strictEqual(sets.length, 1);
  assert.strictEqual(sets[0].kind, 'overwrite');
  assert.strictEqual(sets[0].task.no, T2.no);
  x = await s.restoreSaved(scope.id, sets[0].id);
  assert.deepStrictEqual(x.conflicts, ['Web/Site.css'], JSON.stringify(x));
  await s.unlandTask(T2.id);
  x = await s.restoreSaved(scope.id, sets[0].id);
  assert.deepStrictEqual(x.restored, ['Web/Site.css'], JSON.stringify(x));
  assert.strictEqual(R(path.join(app, 'Site.css')), 'a (mine)\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\n');
  assert.strictEqual(s.savedCount(scope.id), 0);
  ok('changelist 만들기: the overwritten edit is listed, refused while the task holds the line, back after');

  // 3) 변경 버리기: a modified and a new file come back, svn add included for an added one; an edit made since merges
  W(path.join(app, 'Home.cshtml'), 'home (mine)\r\n');
  W(path.join(app, 'New.cshtml'), 'new\r\n');
  svn('add', path.join(app, 'New.cshtml'));
  W(path.join(app, 'notes.txt'), 'notes\r\n');
  const d = await s.discardScopeChanges(scope.id, ['Web/Home.cshtml', 'Web/New.cshtml', 'Web/notes.txt', 'Web/Site.css']);
  assert.strictEqual(d.discarded.length, 4, JSON.stringify(d));
  assert.strictEqual(R(path.join(app, 'Home.cshtml')), 'home\r\n');
  W(path.join(app, 'Site.css'), 'a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng (later)\r\n');
  sets = s.listSaved(scope.id);
  assert.strictEqual(sets[0].kind, 'discard');
  assert.deepStrictEqual(sets[0].files.map((f) => f.path).sort(), ['Web/Home.cshtml', 'Web/New.cshtml', 'Web/Site.css', 'Web/notes.txt']);
  x = await s.restoreSaved(scope.id, sets[0].id, ['Web/Home.cshtml', 'Web/New.cshtml', 'Web/Site.css']);
  assert.strictEqual(x.restored.length, 3, JSON.stringify(x));
  assert.strictEqual(R(path.join(app, 'Home.cshtml')), 'home (mine)\r\n');
  assert.strictEqual(R(path.join(app, 'Site.css')), 'a (mine)\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng (later)\r\n', 'merged with the edit made since');
  assert(/^A\s+.*New\.cshtml/m.test(svn('status', app)), 'added again');
  sets = s.listSaved(scope.id);
  assert.deepStrictEqual(sets[0].files.map((f) => f.path), ['Web/notes.txt'], 'what was not picked stays');
  x = await s.restoreSaved(scope.id, sets[0].id);
  assert.strictEqual(R(path.join(app, 'notes.txt')), 'notes\r\n');
  assert.strictEqual(s.savedCount(scope.id), 0);
  ok('변경 버리기: picked files back (svn add for an added one), the rest stays until taken');
  x = await s.restoreSaved(scope.id, 'discarded/none').catch((er) => er);
  assert(/보관본이 없습니다/.test(x.message));

  svn('revert', path.join(app, 'Home.cshtml'));

  // 4) a set an older version kept (numbered copies, no manifest): listed, the folder shown, deletable
  const old = path.join(scope.home, 'stash', `2026-11-01T01-02-03-456Z-${T.id}`);
  W(path.join(old, '0'), 'x');
  W(path.join(old, 'edited-during-test', 'Web', 'Home.cshtml'), 'home (edited)\r\n');
  sets = s.listSaved(scope.id);
  assert.strictEqual(sets.length, 1);
  assert(sets[0].legacy);
  assert.strictEqual(sets[0].at, '2026-11-01T01:02:03.456Z');
  assert.strictEqual(sets[0].task.no, T.no);
  assert.deepStrictEqual(sets[0].files.map((f) => f.path), ['Web/Home.cshtml']);
  x = await s.restoreSaved(scope.id, sets[0].id);
  assert.strictEqual(R(path.join(app, 'Home.cshtml')), 'home (edited)\r\n');
  assert(fs.existsSync(path.join(old, '0')), 'the unnamed copies of an old set stay');
  assert.strictEqual(s.listSaved(scope.id)[0].files.length, 0);
  s.deleteSaved(scope.id, sets[0].id);
  assert(!fs.existsSync(old));
  ok('a set kept by an older version: listed, named files restorable, folder deletable');

  console.log(`\n${n} passed`);
}

main().then(() => {
  try { execFileSync('powershell', ['-NoProfile', '-Command', `Remove-Item -Recurse -Force '${ROOT}'`], { windowsHide: true }); } catch (_) { /* temp */ }
}, (e) => { console.error(e); process.exit(1); });
