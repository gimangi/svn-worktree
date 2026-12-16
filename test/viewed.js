'use strict';
require('./hide-windows');
/**
 * 확인 / 보류 marks of a task's changed files (src/core/viewed.js, Git.rawStatus) against a real SVN + git setup.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\viewed.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-viewed-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const viewed = require('../src/core/viewed');
const { Service } = require('../src/core/service');
const env = require('../src/core/env');

let step = 0;
function ok(msg) { console.log(`  ok ${++step} - ${msg}`); }
const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');

async function main() {
  const t = await env.detect(true);
  assert(t.git && t.svn, 'git/svn required');
  const SVN = t.svn.path;
  const svn = (...args) => execFileSync(SVN, ['--non-interactive', ...args], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const url = 'file:///' + repo.replace(/\\/g, '/');
  const wc = path.join(ROOT, 'wc');
  svn('checkout', url, wc);
  const app = path.join(wc, 'app');
  W(path.join(app, 'a.cs'), 'class A {\r\n}\r\n');
  W(path.join(app, 'old.txt'), 'old name\r\n');
  W(path.join(app, 'other.js'), 'var x = 1;\r\n');
  W(path.join(app, 'm.cs'), ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', ''].join('\r\n'));
  svn('add', app);
  svn('commit', '-m', 'initial', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(app)).scope;
  const T = await s.createTask(scope.id, { title: 'marks' });
  W(path.join(T.workPath, 'a.cs'), 'class A {\r\n  int n;\r\n}\r\n');
  W(path.join(T.workPath, 'b.js'), 'function b() {}\r\n');
  fs.renameSync(path.join(T.workPath, 'old.txt'), path.join(T.workPath, 'new.txt'));
  await s.commitTask(T.id, 'first');

  // ---------------------------------------------------------------- blobs of both sides
  let info = await s.taskInfo(T.id, { checkSvn: false });
  const by = (p) => info.files.find((f) => f.path === p);
  assert.deepStrictEqual(info.files.map((f) => f.path).sort(), ['a.cs', 'b.js', 'new.txt'], JSON.stringify(info.files));
  for (const f of info.files) assert(/^[0-9a-f]{40}:[0-9a-f]{40}$/.test(f.blobs), JSON.stringify(f));
  assert(/^0{40}:/.test(by('b.js').blobs), 'added: no base blob');
  assert.strictEqual(by('new.txt').status, 'R');
  assert.strictEqual(by('new.txt').from, 'old.txt');
  assert(by('a.cs').add === 1 && by('a.cs').status === 'M', 'numstat still merged in');
  ok('rawStatus: changed files with both blob ids (added, renamed, modified); numstat unchanged');

  // ---------------------------------------------------------------- no marks yet (also: a task of an older version)
  let sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.deepStrictEqual(sum.n, { total: 3, ok: 0, hold: 0, changed: 0, todo: 3, low: 0, left: 3, pct: 0 });
  assert(!viewed.used(viewed.read(s, T.id)));
  assert.strictEqual(sum.last, null);
  ok('no file of marks: every file todo');

  // ---------------------------------------------------------------- 확인 / 보류
  viewed.mark(s, T.id, [by('a.cs'), by('b.js')], 'ok', info.tip);
  viewed.mark(s, T.id, [by('new.txt')], 'hold', info.tip, '이름 바꾼 이유 확인');
  assert(viewed.setLast(s, T.id, 'b.js') && !viewed.setLast(s, T.id, 'b.js'), 'setLast reports a change only once');
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.deepStrictEqual(sum.n, { total: 3, ok: 2, hold: 1, changed: 0, todo: 0, low: 0, left: 1, pct: 66 }, 'a.cs and b.js one line each, the renamed file counts as one');
  assert.strictEqual(sum.by['new.txt'].note, '이름 바꾼 이유 확인');
  assert(viewed.used(viewed.read(s, T.id)));
  assert.strictEqual(sum.last, 'b.js');
  assert.strictEqual(viewed.nextOpen(info.files, sum, 0), -1, 'only a hold left: nothing open');
  assert(fs.existsSync(path.join(scope.home, 'tasks', T.id + '.viewed.json')));
  ok('mark ok / hold with a note, last looked at; a hold does not count as open');

  // ---------------------------------------------------------------- counts for the task tree
  assert(viewed.remember(s, T.id, sum.n) && !viewed.remember(s, T.id, sum.n), 'written once while the counts stay');
  assert.deepStrictEqual(viewed.readOf(s.resolveScope(scope.id), T.id).sum, { ok: 2, hold: 1, changed: 0, total: 3, pct: 66 });
  const { taskRow, scopeWcState } = require('../src/ext/taskRow');
  const rowOf = () => taskRow(s, s.resolveScope(scope.id), s.resolveTask(T.id).task, s.listTasks({ scope: scope.id }), scopeWcState(s, scope.id));
  const row = rowOf();
  assert(row.description.includes('확인 66% · 보류 1') && !/\d\/\d/.test(row.description), row.description);
  // counts kept by 0.5.31 and older have no share: the share of the files, until the review counts again
  const vf0 = path.join(scope.home, 'tasks', T.id + '.viewed.json');
  const raw0 = JSON.parse(R(vf0));
  raw0.sum = { ok: 1, hold: 1, changed: 0, total: 3 };
  W(vf0, JSON.stringify(raw0));
  assert(rowOf().description.includes('확인 33% · 보류 1'), rowOf().description);
  assert(viewed.remember(s, T.id, sum.n), 'counted again: written with the share');
  ok('the share read kept for the task tree: ' + row.description);

  // ---------------------------------------------------------------- a new commit changes one file
  const tip1 = info.tip;
  W(path.join(T.workPath, 'b.js'), 'function b() { return 2; }\r\n');
  await s.commitTask(T.id, 'second');
  info = await s.taskInfo(T.id, { checkSvn: false });
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.strictEqual(sum.by['b.js'].state, 'changed');
  assert.strictEqual(sum.by['b.js'].since, tip1);
  assert.strictEqual(sum.by['a.cs'].state, 'ok', 'untouched file stays ok');
  assert.strictEqual(sum.by['new.txt'].state, 'hold');
  assert.deepStrictEqual([sum.n.ok, sum.n.changed, sum.n.left], [1, 1, 2]);
  const git = await s.git(s.resolveScope(scope.id));
  assert.strictEqual(String(await git.blob(sum.by['b.js'].since, 'b.js')), 'function b() {}\r\n', 'the content as it was when marked');
  const order = info.files.map((f) => f.path);
  assert.strictEqual(order[viewed.nextOpen(info.files, sum, order.indexOf('a.cs'))], 'b.js');
  ok('a commit to a marked file: 변경됨 with the tip of the mark; others keep their marks; nextOpen finds it');

  viewed.mark(s, T.id, [by('b.js')], 'ok', info.tip);
  assert.strictEqual(viewed.summary(info.files, viewed.read(s, T.id)).by['b.js'].state, 'ok');
  viewed.mark(s, T.id, [by('new.txt')], null);
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.strictEqual(sum.by['new.txt'].state, 'todo');
  assert.strictEqual(order[viewed.nextOpen(info.files, sum, order.indexOf('new.txt'))], 'new.txt', 'wraps around to itself');
  ok('marking again / dropping a mark');

  // ---------------------------------------------------------------- rebase onto a new SVN base
  W(path.join(app, 'other.js'), 'var x = 2;\r\n');
  svn('commit', '-m', 'someone else', wc);
  svn('update', wc);
  assert((await s.syncTask(T.id)).ok);
  info = await s.taskInfo(T.id, { checkSvn: false });
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert(info.baseIsLatest);
  assert(sum.by['a.cs'].state === 'ok' && sum.by['b.js'].state === 'ok', JSON.stringify(sum.by));
  ok('rebase onto an SVN change of another file: marks stay');

  W(path.join(app, 'a.cs'), 'class A { // svn side\r\n}\r\n');
  svn('commit', '-m', 'someone edits a.cs', wc);
  svn('update', wc);
  const sy = await s.syncTask(T.id);
  if (!sy.ok) { // conflict on a.cs: take both
    W(path.join(T.workPath, 'a.cs'), 'class A { // svn side\r\n  int n;\r\n}\r\n');
    assert((await s.syncTask(T.id, { cont: true })).ok);
  }
  info = await s.taskInfo(T.id, { checkSvn: false });
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.strictEqual(sum.by['a.cs'].state, 'changed', JSON.stringify(sum.by));
  assert.strictEqual(sum.by['b.js'].state, 'ok');
  assert(R(path.join(T.workPath, 'a.cs')).includes('svn side'));
  ok('SVN changed a marked file underneath: 변경됨');

  // ---------------------------------------------------------------- change blocks
  const M = (lines) => W(path.join(T.workPath, 'm.cs'), [...lines, ''].join('\r\n'));
  M(['l1', 'L2', 'l3', 'l4', 'l5', 'l6', 'l7', 'L8', 'l9']);
  await s.commitTask(T.id, 'blocks');
  info = await s.taskInfo(T.id, { checkSvn: false });
  let hunks = await s.changeLines(T.id, 'm.cs');
  assert.deepStrictEqual(hunks.map((h) => [h.old, h.oldLen, h.new, h.newLen]), [[2, 1, 2, 1], [8, 1, 8, 1]], JSON.stringify(hunks));
  assert(hunks.every((h) => /^[0-9a-f]{12}$/.test(h.id)) && hunks[0].id !== hunks[1].id, JSON.stringify(hunks));
  const [h2, h8] = hunks.map((h) => h.id);
  let fm = by('m.cs');
  let all = hunks.map((h) => h.id);
  assert.strictEqual(viewed.seeBlocks(s, T.id, fm, [h2], all), 1);
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.deepStrictEqual(sum.by['m.cs'].lines, { read: 2, total: 4 }, 'ids only (no line counts): the share of the blocks (1 of 2), of the file\'s 4 changed lines');
  assert.strictEqual(viewed.seeBlocks(s, T.id, fm, [h2, 'not-in-the-diff'], hunks), 1, 'only blocks the diff has');
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.deepStrictEqual(sum.by['m.cs'].blocks, { seen: 1, total: 2 });
  // the share read: by lines. m.cs 2 of its 4 lines (a block = its removed + added lines), b.js 확인됨 (1 line),
  // a.cs 변경됨 and new.txt not read (1 line each)
  assert.deepStrictEqual(sum.by['m.cs'].lines, { read: 2, total: 4 });
  assert.deepStrictEqual([sum.by['b.js'].lines, sum.by['a.cs'].lines, sum.by['new.txt'].lines], [{ read: 1, total: 1 }, { read: 0, total: 1 }, { read: 0, total: 1 }]);
  assert.strictEqual(sum.n.pct, 42, '3 of 7 lines');
  assert.strictEqual(sum.by['m.cs'].state, 'todo', 'reading a block does not mark the file');
  assert(viewed.autoMark(viewed.read(s, T.id), fm), 'a file not marked: reading every block may mark it');
  ok('change blocks: an id per block from its content, read blocks counted');

  // lines move above the first block, the second block changes: the first stays read, the second is new
  M(['top', 'l1', 'L2', 'l3', 'l4', 'l5', 'l6', 'l7', 'L8 again', 'l9']);
  await s.commitTask(T.id, 'blocks moved and changed');
  info = await s.taskInfo(T.id, { checkSvn: false });
  hunks = await s.changeLines(T.id, 'm.cs');
  fm = by('m.cs');
  all = hunks.map((h) => h.id);
  assert.strictEqual(hunks.length, 3, JSON.stringify(hunks));
  assert(all.includes(h2) && !all.includes(h8), 'same content, same id; changed content, another id');
  assert.deepStrictEqual(viewed.seenBlocks(viewed.read(s, T.id), fm, all), [h2], 'the block read before stays read');
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.strictEqual(sum.by['m.cs'].blocks, null, 'counts of another version of the file are not shown');
  assert.strictEqual(sum.by['m.cs'].lines.read, 0);
  // counted again for the file as it is now, without its diff: the block that stayed is read, the changed one is not
  assert.strictEqual(await viewed.recount(s, T.id, info.files), true);
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.deepStrictEqual([sum.by['m.cs'].blocks, sum.by['m.cs'].lines], [{ seen: 1, total: 3 }, { read: 2, total: 5 }], JSON.stringify(sum.by['m.cs']));
  assert.strictEqual(sum.n.pct, 37, '3 of 8 lines');
  assert.strictEqual(await viewed.recount(s, T.id, info.files), false, 'once per change');
  // a block weighs its lines: a block of 9 lines read, one of 1 line not
  viewed.seeBlocks(s, T.id, fm, ['big'], [{ id: 'big', oldLen: 3, newLen: 6 }, { id: 'small', oldLen: 0, newLen: 1 }]);
  assert.deepStrictEqual(viewed.summary(info.files, viewed.read(s, T.id)).by['m.cs'].lines, { read: 9, total: 10 });
  assert.strictEqual(viewed.seeBlocks(s, T.id, fm, all, hunks), 3);
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.deepStrictEqual(sum.by['m.cs'].blocks, { seen: 3, total: 3 });
  assert.deepStrictEqual(sum.by['m.cs'].lines, { read: 5, total: 5 });
  assert.strictEqual(sum.n.pct, 75, 'every block read, the file not marked yet: its lines count (6 of 8)');
  // blocks kept by 0.5.31 and older (no line counts) in a file that is the same: counted again too
  const vf1 = path.join(scope.home, 'tasks', T.id + '.viewed.json');
  const raw1 = JSON.parse(R(vf1));
  raw1.files['m.cs'].h = { k: fm.blobs, s: [h2], t: 3 };
  W(vf1, JSON.stringify(raw1));
  assert.deepStrictEqual(viewed.summary(info.files, viewed.read(s, T.id)).by['m.cs'].lines, { read: 2, total: 5 }, 'until then: by the share of the blocks (1 of 3, of 5 lines)');
  assert.strictEqual(await viewed.recount(s, T.id, info.files), true);
  assert.deepStrictEqual(viewed.read(s, T.id).files['m.cs'].h.l, [2, 5]);
  viewed.seeBlocks(s, T.id, fm, all, hunks);
  ok('a block read stays read when lines above move; a block whose lines changed is not read; the share read is by lines');

  // the mark set by reading every block, and when it is not set
  viewed.mark(s, T.id, [fm], 'ok', info.tip);
  assert(!viewed.autoMark(viewed.read(s, T.id), fm), 'marked already');
  viewed.mark(s, T.id, [fm], null);
  assert.deepStrictEqual(viewed.seenBlocks(viewed.read(s, T.id), fm, all), [], 'taking the 확인 off: its blocks are unread again');
  assert.deepStrictEqual(viewed.summary(info.files, viewed.read(s, T.id)).by['m.cs'].lines, { read: 0, total: 5 }, 'and none of its lines is read');
  assert(viewed.autoMark(viewed.read(s, T.id), fm), 'and reading them again marks the file');
  viewed.seeBlocks(s, T.id, fm, all, all);
  viewed.mark(s, T.id, [fm], 'hold', info.tip);
  assert(!viewed.autoMark(viewed.read(s, T.id), fm), 'a held file is not marked by reading');
  viewed.mark(s, T.id, [fm], null);
  assert(viewed.autoMark(viewed.read(s, T.id), fm), 'a hold lifted: reading marks it');
  assert.strictEqual(viewed.seenBlocks(viewed.read(s, T.id), fm, all).length, 3, 'lifting a file hold keeps its blocks read');
  viewed.mark(s, T.id, [fm], 'ok', 'old-tip');
  assert(viewed.autoMark(viewed.read(s, T.id), { ...fm, blobs: 'other' }), '변경됨: reading the rest marks it again');
  viewed.mark(s, T.id, [fm], null);
  // the same change twice in a file
  M(['l1', 'X', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'X', 'l8', 'l9']);
  const twice = (await s.changeLines(T.id, 'm.cs')).map((h) => h.id);
  assert(twice.length === 2 && twice[1] === twice[0] + '~2', JSON.stringify(twice));
  M(['top', 'l1', 'L2', 'l3', 'l4', 'l5', 'l6', 'l7', 'L8 again', 'l9']);
  viewed.mark(s, T.id, [by('b.js')], null);
  ok('reading every block marks the file, not a held one; taking 확인 off makes the blocks unread; equal blocks get their own ids');

  // ---------------------------------------------------------------- a block by hand: 확인 / 보류 / 확인 취소
  info = await s.taskInfo(T.id, { checkSvn: false });
  hunks = await s.changeLines(T.id, 'm.cs');
  fm = by('m.cs');
  all = hunks.map((h) => h.id);
  const [b1, b2, b3] = all;
  viewed.mark(s, T.id, [fm], null);
  viewed.seeBlocks(s, T.id, fm, all, all);
  viewed.mark(s, T.id, [fm], 'ok', info.tip);
  let r = viewed.setBlocks(s, T.id, fm, [b2], 'hold', all);
  assert.deepStrictEqual([r.seen.sort(), r.held], [[b1, b3].sort(), [b2]]);
  let data = viewed.read(s, T.id);
  sum = viewed.summary(info.files, data);
  assert.strictEqual(sum.by['m.cs'].state, 'hold', 'a held block: the file is 보류 (its 확인 is gone)');
  assert.strictEqual(sum.by['m.cs'].held, 1);
  assert(viewed.used(data) && !viewed.autoMark(data, fm), 'a file with a held block is not marked by reading');
  viewed.seeBlocks(s, T.id, fm, all, all);
  assert.deepStrictEqual(viewed.heldBlocks(viewed.read(s, T.id), fm, all), [b2], 'a held block is not read by being on screen');
  assert.deepStrictEqual(await viewed.heldLines(s, T.id, [fm]), { 'm.cs': String(hunks[1].new) }, 'lines of the held block');
  const got2 = await require('../src/mcp/tools').TOOLS.find((x) => x.name === 'svnwt_task_review_get').handler(s, { task: T.id });
  assert(got2.userReview.heldForAnotherLook.some((h) => h.file === 'm.cs' && h.lines === String(hunks[1].new)), JSON.stringify(got2.userReview));
  r = viewed.setBlocks(s, T.id, fm, [b2], 'ok', all);
  assert(r.held.length === 0 && r.seen.length === 3, '블록 확인 lifts its hold');
  data = viewed.read(s, T.id);
  assert.strictEqual(viewed.summary(info.files, data).by['m.cs'].state, 'todo');
  assert(viewed.autoMark(data, fm), 'every block read, none held: the diff marks the file');
  viewed.mark(s, T.id, [fm], 'ok', info.tip);
  r = viewed.setBlocks(s, T.id, fm, [b1, b3], null, all);
  assert.deepStrictEqual(r.seen, [b2], '블록 확인 취소: those blocks are unread');
  assert.strictEqual(viewed.summary(info.files, viewed.read(s, T.id)).by['m.cs'].state, 'todo', 'and the file is not 확인됨 any more');
  viewed.setBlocks(s, T.id, fm, [b1], 'hold', all);
  viewed.mark(s, T.id, [fm], null);
  assert.deepStrictEqual(viewed.heldBlocks(viewed.read(s, T.id), fm, all), [], 'lifting the file hold lifts its blocks');
  viewed.setBlocks(s, T.id, fm, [b3], 'hold', all);
  viewed.mark(s, T.id, [fm], 'ok', info.tip);
  assert.deepStrictEqual(viewed.heldBlocks(viewed.read(s, T.id), fm, all), [], '파일 확인 by hand lifts the holds of its blocks');
  // a mark taken off before 0.5.24 kept the blocks read (entry.x): the diff turns them unread
  const vf = path.join(scope.home, 'tasks', T.id + '.viewed.json');
  const raw = JSON.parse(R(vf));
  raw.files['m.cs'] = { x: fm.blobs, h: { k: fm.blobs, s: all, t: 3 } };
  W(vf, JSON.stringify(raw));
  data = viewed.read(s, T.id);
  assert(viewed.unmarkedBefore(data, fm) && !viewed.autoMark(data, fm));
  viewed.setBlocks(s, T.id, fm, all, null, all);
  data = viewed.read(s, T.id);
  assert(!viewed.unmarkedBefore(data, fm) && viewed.autoMark(data, fm) && !viewed.seenBlocks(data, fm, all).length);
  viewed.mark(s, T.id, [fm], null);
  viewed.seeBlocks(s, T.id, fm, all, all);
  data = viewed.read(s, T.id);
  let st = viewed.summary(info.files, data).by['m.cs'].state;
  assert.deepStrictEqual(viewed.openBlocks(data, fm, hunks, st).map((h) => h.id), [], 'every block read: nothing to look at');
  viewed.setBlocks(s, T.id, fm, [b1], null, all);
  viewed.setBlocks(s, T.id, fm, [b3], 'hold', all);
  data = viewed.read(s, T.id);
  st = viewed.summary(info.files, data).by['m.cs'].state;
  assert.deepStrictEqual(viewed.openBlocks(data, fm, hunks, st).map((h) => h.id), [b1, b3], 'Alt+Shift+↓ stops at the unread and the held blocks');
  assert.deepStrictEqual(viewed.openBlocks(data, fm, hunks, 'ok'), [], 'none in a file 확인됨');
  viewed.mark(s, T.id, [fm], null);
  viewed.setBlocks(s, T.id, fm, all, null, all);
  ok('blocks by hand: 보류 makes the file 보류 and is not read by being on screen, 확인 lifts it, 확인 취소 takes the file 확인 off; old unmarked entries; openBlocks');

  // ---------------------------------------------------------------- what a file's 확인 covers
  // by hand: every block the file has, written by the diff once; a block that comes later is not covered
  viewed.seeBlocks(s, T.id, fm, [b1], all);
  viewed.mark(s, T.id, [fm], 'ok', info.tip);
  data = viewed.read(s, T.id);
  assert(!viewed.covered(data, fm), 'a mark by hand: its blocks are not written yet');
  assert.deepStrictEqual(viewed.openBlocks(data, fm, hunks, 'ok'), [], 'so none of them is left to look at');
  viewed.seeBlocks(s, T.id, fm, all, all, { cover: true });
  data = viewed.read(s, T.id);
  assert(viewed.covered(data, fm) && viewed.seenBlocks(data, fm, all).length === 3, 'the diff wrote them');
  const later = hunks.concat([{ id: 'uncommitted', old: 9, new: 9, oldLen: 1, newLen: 1 }]);
  assert.deepStrictEqual(viewed.openBlocks(data, fm, later, 'ok').map((h) => h.id), ['uncommitted'], 'a block that came after the mark is left to look at');
  viewed.seeBlocks(s, T.id, fm, ['uncommitted'], later.map((h) => h.id));
  data = viewed.read(s, T.id);
  assert(viewed.covered(data, fm) && viewed.openBlocks(data, fm, later, 'ok').length === 0, 'read: none left, the mark still covers');
  viewed.setBlocks(s, T.id, fm, [b1], 'ok', all);
  assert(viewed.covered(viewed.read(s, T.id), fm), 'a block confirmed again keeps it');
  viewed.mark(s, T.id, [fm], 'ok', info.tip);
  assert(!viewed.covered(viewed.read(s, T.id), fm), 'a new mark by hand covers the file as it is then');
  // a mark that follows from the blocks (all read in the diff) has nothing to cover
  viewed.mark(s, T.id, [fm], null);
  viewed.seeBlocks(s, T.id, fm, all, all);
  viewed.mark(s, T.id, [fm], 'ok', info.tip, null, { blocks: true });
  data = viewed.read(s, T.id);
  assert(viewed.covered(data, fm) && viewed.openBlocks(data, fm, later, 'ok').length === 1);
  viewed.setBlocks(s, T.id, fm, [b2], null, all);
  data = viewed.read(s, T.id);
  assert(!viewed.covered(data, fm) && viewed.summary(info.files, data).by['m.cs'].state === 'todo', '블록 확인 취소 takes the mark and what it covered');
  // a mark from before this record (no entry.h.m): covered when the diff next shows the file, as before
  viewed.mark(s, T.id, [fm], 'ok', info.tip);
  const raw2 = JSON.parse(R(vf));
  raw2.files['m.cs'].h = { k: fm.blobs, s: [b1], t: 3 };
  W(vf, JSON.stringify(raw2));
  data = viewed.read(s, T.id);
  assert(!viewed.covered(data, fm) && viewed.openBlocks(data, fm, hunks, 'ok').length === 0);
  viewed.mark(s, T.id, [fm], null);
  viewed.setBlocks(s, T.id, fm, all, null, all);
  ok('a 확인 by hand covers the blocks of that moment, a later block (the agent\'s edit before its commit) is unread; a mark that follows from the blocks; old marks');

  // ---------------------------------------------------------------- files rarely read
  W(path.join(T.workPath, 'Form1.Designer.cs'), 'partial class Form1 {}\r\n');
  W(path.join(T.workPath, 'other.js'), 'var x  =  2;\r\n'); // only spacing against the SVN base (var x = 2;)
  await s.commitTask(T.id, 'generated and spacing');
  info = await s.taskInfo(T.id, { checkSvn: false });
  assert(by('other.js') && by('other.js').ws === true, JSON.stringify(by('other.js')));
  assert(!by('a.cs').ws && !by('b.js').ws);
  sum = viewed.summary(info.files, viewed.read(s, T.id));
  assert.strictEqual(sum.by['Form1.Designer.cs'].low, 'generated');
  assert.strictEqual(sum.by['other.js'].low, 'whitespace');
  assert.strictEqual(sum.n.low, 2);
  const isLow = viewed.lowMatcher(['src/**', '*.txt']);
  assert(isLow('src/a/b.cs') && isLow('src/x') && isLow('NOTE.TXT') && !isLow('a/note.txt') && !isLow('srcx/a'));
  // next open file: the rarely read ones last
  const files2 = info.files;
  const names = files2.map((f) => f.path);
  viewed.mark(s, T.id, files2.filter((f) => !['b.js', 'Form1.Designer.cs', 'other.js'].includes(f.path)), 'ok', info.tip);
  sum = viewed.summary(files2, viewed.read(s, T.id));
  assert.strictEqual(names[viewed.nextOpen(files2, sum, names.indexOf('Form1.Designer.cs'))], 'b.js', 'a normal file first');
  viewed.mark(s, T.id, [by('b.js')], 'ok', info.tip);
  sum = viewed.summary(files2, viewed.read(s, T.id));
  assert(['Form1.Designer.cs', 'other.js'].includes(names[viewed.nextOpen(files2, sum, names.indexOf('b.js'))]), 'then the rarely read ones');
  // the share read: a file rarely read weighs one line, whatever its size
  const L = files2.filter((f) => !sum.by[f.path].low).reduce((x, f) => x + sum.by[f.path].lines.total, 0);
  assert(L > 2 && sum.n.pct === Math.floor((L * 100) / (L + 2)) && sum.n.pct < 100, `${sum.n.pct} of ${L} + 2`);
  viewed.mark(s, T.id, files2.filter((f) => sum.by[f.path].low), 'ok', info.tip);
  assert.strictEqual(viewed.summary(files2, viewed.read(s, T.id)).n.pct, 100, 'every file 확인됨');
  viewed.mark(s, T.id, files2.filter((f) => sum.by[f.path].low), null);
  ok('generated (pattern) and spacing-only files are low priority; nextOpen takes them last');

  // ---------------------------------------------------------------- what Copilot's review gets
  viewed.mark(s, T.id, [by('a.cs')], 'hold', info.tip, 'null 처리 확인');
  const tool = require('../src/mcp/tools').TOOLS.find((x) => x.name === 'svnwt_task_review_get');
  const got = await tool.handler(s, { task: T.id });
  assert(got.userReview && got.userReview.heldForAnotherLook.some((h) => h.file === 'a.cs' && h.note === 'null 처리 확인'), JSON.stringify(got.userReview));
  assert(/heldForAnotherLook/.test(tool.description));
  ok('svnwt_task_review_get: userReview with held files and notes');
}

main().then(() => {
  console.log('all passed');
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force -ErrorAction SilentlyContinue'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* leftovers */ }
}, (e) => { console.error(e); process.exit(1); });
