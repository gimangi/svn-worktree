'use strict';
/**
 * 확인 / 보류 marks while reading a task's diff (src/core/viewed.js keeps them).
 * - review list: the mark column, Space / H, "남은 n개만", folders, the files rarely read, the file looked at last (review.js)
 * - diff: title bar button 확인 표시 ↔ 확인 취소 (Alt+Enter), 보류 (Alt+Shift+Enter) and 남은 파일 in "…",
 *   the share read in the status bar. Marking a file moves on to the next file not yet looked at; after the last one
 *   the review comes back.
 * - blocks: the unit of the check. A change block is read once all its lines were on screen for a moment (Alt+↓/↑,
 *   scroll, minimap alike): a ✓ beside its first line and a green band beside its other lines (○ and amber while
 *   it is not, ‖ and purple while held), the same colours in the scroll bar. A file whose blocks are all read
 *   becomes 확인됨 by itself (not one with a held block). Review comments of the latest review show at their lines.
 * - the end: when that was the task's last file, "모두 확인했습니다" comes up in the diff at once (extension.js
 *   offerCloseReview: Enter = 리뷰 닫기), however the last block was read (Alt+↓/↑, Alt+Shift+↓/↑, scroll, by hand).
 *   Only when the user was not moving in the diff (the agent's commit completed it) the status bar says so and the
 *   next Alt+↓ asks: a list that takes the keyboard must not come up under someone typing in the chat.
 * - a block by hand: 블록 확인 / 블록 보류 / 블록 확인 취소 for the block at the cursor (the blocks of the selection;
 *   else the one on screen nearest to the cursor): Space and Shift+Space (toggles), the title bar, the right-click
 *   menu. A click on a line number of a block (beside its ✓ / ○ or its band) is Space for that block. A block made
 *   unread by hand is not read again while it stays on screen.
 * - 커밋 준비 asks once when files are left (only on a task where marks were used).
 */
const vscode = require('vscode');
const path = require('path');
const viewed = require('../core/viewed');

const Review = () => require('./review').ReviewPanel; // review.js requires this file
let api = null; // set by register: what extension.js lends (the diff on screen, how to move in it, requests)
let bar = null;
let seq = 0;
const DWELL_MS = 500; // a block on screen this long counts as read (not one scrolled past)

/** Files the review groups at the end: setting svnwt.reviewLowFiles (globs), and files that changed only in spacing. */
function isLow() {
  const p = vscode.workspace.getConfiguration('svnwt').get('reviewLowFiles');
  return viewed.lowMatcher(Array.isArray(p) ? p : undefined);
}

/** Changed files and tip of a task (the cached view the review uses: no git process while nothing moved). */
async function rangeOf(taskId) {
  const { scope, task } = api.service.resolveTask(taskId);
  const v = await api.service._rangeView(scope, task);
  return { scope, task, files: v.files || [], tip: v.tip };
}

const sumOf = (taskId, files) => viewed.summary(files, viewed.read(api.service, taskId), { isLow: isLow() });

/** The counts for the task tree (kept in the marks file); the tree is drawn again when they changed. */
function counts(taskId, n) {
  try { if (viewed.remember(api ? api.service : null, taskId, n) && api) api.refreshTree(); } catch (_) { /* read-only home */ }
}

/** The task diff in front: its task, its file (fresh from git, with blobs), the task's files. null = none. */
async function current() {
  if (!api || !api.isTaskDiff() || !(await api.syncNav())) return null;
  const nav = api.nav();
  const cur = nav && nav.files[nav.index];
  if (!cur) return null;
  const r = await rangeOf(nav.taskId);
  const f = r.files.find((x) => x.path === cur.path);
  return f ? Object.assign(r, { nav, f }) : null;
}

// ------------------------------------------------------------------ change blocks read, review comments in the diff
// { taskId, f, right / left (uri strings), hunks, seen / held: Sets of ids, lines: Map id->Set, skip: ids made unread by
// hand while on screen (not read again until they left the screen), timer }
let blocks = null;
let deco = null; // decoration types, made in register (the icons are files of the extension)
const commentDeco = vscode.window.createTextEditorDecorationType({
  after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 2em', fontStyle: 'italic' },
  overviewRulerColor: new vscode.ThemeColor('editorInfo.foreground'), overviewRulerLane: vscode.OverviewRulerLane.Right,
});
const hunkKey = (h) => h.id;
const hunkLines = (h) => [h.new, h.new + Math.max(1, h.newLen) - 1];
const rightEditor = () => (blocks ? vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === blocks.right) : null);
/** Lines of a block on the right side or on the left one. */
const sideLines = (h, left) => (left ? [h.old, h.old + Math.max(1, h.oldLen) - 1] : hunkLines(h));
const stateOfBlock = (k) => (blocks.held.has(k) ? 'hold' : blocks.seen.has(k) ? 'ok' : 'todo');

function drawBlocks() {
  const ed = rightEditor();
  if (!ed || !blocks || !deco) return;
  const max = ed.document.lineCount;
  const at = (x) => Math.max(0, Math.min(max, x) - 1);
  const first = (h) => { const a = at(hunkLines(h)[0]); return new vscode.Range(a, 0, a, 0); };
  const read = blocks.hunks.filter((h) => stateOfBlock(hunkKey(h)) === 'ok');
  const unread = blocks.hunks.filter((h) => stateOfBlock(hunkKey(h)) === 'todo');
  const held = blocks.hunks.filter((h) => stateOfBlock(hunkKey(h)) === 'hold');
  const whole = (h) => { const [a, b] = hunkLines(h).map(at); return new vscode.Range(a, 0, b, 0); };
  // the lines after the first one (which has the ✓ / ○): one range a line, the icon is drawn per range
  const rest = (hs) => hs.flatMap((h) => { const [a, b] = hunkLines(h).map(at); const r = []; for (let l = a + 1; l <= b; l++) r.push(new vscode.Range(l, 0, l, 0)); return r; });
  ed.setDecorations(deco.read, read.map(first));
  ed.setDecorations(deco.unread, unread.map(first));
  ed.setDecorations(deco.readBar, rest(read));
  ed.setDecorations(deco.unreadBar, rest(unread));
  ed.setDecorations(deco.readRuler, read.map(whole));
  ed.setDecorations(deco.unreadRuler, unread.map(whole));
  ed.setDecorations(deco.held, held.map(first));
  ed.setDecorations(deco.heldBar, rest(held));
  ed.setDecorations(deco.heldRuler, held.map(whole));
}

/** Lines of the not yet read blocks that are on screen now (not held ones, not ones made unread while on screen). */
function addVisible(ed, only) {
  const vis = ed.visibleRanges.map((r) => [r.start.line + 1, r.end.line + 1]);
  const page = vis.reduce((n, [s, e]) => n + e - s + 1, 0);
  for (const h of blocks.hunks) {
    const k = hunkKey(h);
    if (blocks.seen.has(k) || blocks.held.has(k)) continue;
    const [a, b] = hunkLines(h);
    if (blocks.skip.has(k)) {
      // made unread by hand: read again once it has left the screen and comes back
      if (!vis.some(([s, e]) => a <= e && b >= s)) blocks.skip.delete(k);
      continue;
    }
    if (only === 'tall' && b - a + 1 <= page) continue;
    let got = blocks.lines.get(k);
    for (const [s, e] of vis) {
      const lo = Math.max(a, s);
      const hi = Math.min(b, e);
      if (lo > hi) continue;
      if (!got) blocks.lines.set(k, (got = new Set()));
      for (let l = lo; l <= hi; l++) got.add(l);
    }
  }
}

/** Blocks whose every line has been on screen are read; the file is marked when that was the last one. */
function noteVisible() {
  const ed = rightEditor();
  if (!ed || !blocks || !blocks.hunks.length) return;
  addVisible(ed);
  const fresh = blocks.hunks.filter((h) => {
    const [a, b] = hunkLines(h);
    const got = blocks.lines.get(hunkKey(h));
    return stateOfBlock(hunkKey(h)) === 'todo' && !blocks.skip.has(hunkKey(h)) && got && got.size >= b - a + 1;
  }).map(hunkKey);
  if (fresh.length) {
    for (const k of fresh) { blocks.seen.add(k); blocks.lines.delete(k); }
    try { viewed.seeBlocks(api.service, blocks.taskId, blocks.f, [...blocks.seen], blocks.hunks); } catch (_) { /* read-only home */ }
    drawBlocks();
    resum(); // the lines of these blocks are read: the share in the status bar and in the task tree
  }
  // also with nothing new: the blocks left after a new commit may all have been read before
  if (!markRead() && fresh.length) refreshReview(blocks.taskId);
  followTip();
}

/**
 * A commit this window was not told of (git in a terminal) while its diff stays in front: the file's state is read
 * again, so blocks read before the commit count for the file as it is now.
 */
async function followTip() {
  const c = shown && shown.c;
  if (!c) return;
  try {
    const r = await rangeOf(c.task.id);
    if (shown && shown.c === c && r.tip !== c.tip) onDiff(true);
  } catch (_) { /* task gone */ }
}

// When the user last moved in the diff in front (scrolled, stepped, opened it): a file completed within ASK_MS of
// that was completed by reading.
let moved = 0;
const ASK_MS = 2500;
// The task whose last file became 확인됨 in the diff in front while the user was not moving in it, not asked about
// yet: the next Alt+↓ / Alt+Shift+↓ asks "모두 확인했습니다" (takeDone). Gone when a file is open again or another
// tab comes in front.
let doneTask = null;
let doneMsg = null; // its status bar message, taken away with it
function dropDone() {
  doneTask = null;
  if (doneMsg) doneMsg.dispose();
  doneMsg = null;
}
function takeDone(taskId) {
  const was = doneTask === taskId;
  if (was) dropDone();
  return was;
}

/**
 * Every block of the file in front is read: the file becomes 확인됨. Returns true when it was marked now.
 * When that was the last file of the task: "모두 확인했습니다" at once (byHand: a block confirmed with a key or a
 * click; else the user moved in the diff a moment ago), or left to the next Alt+↓ (see the top of the file).
 */
function markRead(byHand = false) {
  const b = blocks;
  const c = shown && shown.c;
  if (!b || !c || !b.hunks.length || b.held.size || b.hunks.some((h) => !b.seen.has(hunkKey(h)))) return false;
  if (c.task.id !== b.taskId || c.f.path !== b.f.path || c.nav.right !== b.right || c.task.status === 'archived') return false;
  let all = false;
  try {
    if (!viewed.autoMark(viewed.read(api.service, c.task.id), c.f)) return false;
    viewed.mark(api.service, c.task.id, [c.f], 'ok', c.tip, null, { blocks: true });
    const n = sumOf(c.task.id, c.files).n;
    all = n.ok === n.total;
  } catch (_) { return false; /* read-only home */ }
  if (!all) vscode.window.setStatusBarMessage(`$(pass) ${path.posix.basename(c.f.path)} 확인됨`, 4000);
  else if (byHand || (Date.now() - moved < ASK_MS && vscode.window.state.focused)) { dropDone(); api.offerDone(c.task.id); } else {
    dropDone();
    doneTask = c.task.id;
    doneMsg = vscode.window.setStatusBarMessage(`$(pass-filled) #${c.task.no} 모두 확인했습니다 · Alt+↓ 리뷰 닫기`, 8000);
  }
  changed(c.task.id);
  return true;
}

/**
 * Files not 확인됨 that have no block left to read (Alt+Shift+↓ found them: a commit took a block away, or their
 * blocks were read before the commit): marked, as opening their diff would. Not held ones, not ones unmarked by hand.
 */
async function settle(taskId, files) {
  try {
    const r = await rangeOf(taskId);
    const data = viewed.read(api.service, taskId);
    const list = r.files.filter((f) => files.some((x) => x.path === f.path) && viewed.autoMark(data, f));
    if (!list.length || r.task.status === 'archived') return;
    viewed.mark(api.service, taskId, list, 'ok', r.tip, null, { blocks: true });
    changed(taskId);
  } catch (_) { /* read-only home */ }
}

function onScroll(e) {
  if (!blocks) return;
  const u = e.textEditor.document.uri.toString();
  if (u === blocks.right || u === blocks.left) { moved = Date.now(); blockContext(); } // the block nearest to the cursor may be another one now
  if (u !== blocks.right) return;
  // a block taller than the screen cannot stay on it: its lines count as they pass
  if (blocks.hunks.length) addVisible(e.textEditor, 'tall');
  clearTimeout(blocks.timer);
  blocks.timer = setTimeout(noteVisible, DWELL_MS); // still there after a moment: read, not scrolled past
}

/**
 * Blocks and comments of the diff in front (c from current(), st: the file's state), drawn into its right side.
 * The blocks are read again every time (service.changeLines answers from its cache while nothing changed).
 */
async function trackBlocks(c, st) {
  const right = c.nav.right;
  let hunks = [];
  let known = true;
  try { hunks = c.f.binary ? [] : await api.service.changeLines(c.task.id, c.f.path, c.f.from); } catch (_) { known = false; }
  const all = hunks.map(hunkKey);
  const same = blocks && blocks.right === right && blocks.taskId === c.task.id;
  const skip = same ? new Set([...blocks.skip].filter((k) => all.includes(k))) : new Set();
  const data = viewed.read(api.service, c.task.id);
  let seen = new Set(viewed.seenBlocks(data, c.f, all));
  const held = new Set(viewed.heldBlocks(data, c.f, all));
  // a file marked 확인됨 by hand (in the list, Alt+Enter): its blocks are read. Written once for a mark: a block that
  // comes later (the agent's edit, shown here before its commit) is not one the mark covers
  if (st === 'ok' && known && !viewed.covered(data, c.f)) {
    seen = new Set(all);
    try { viewed.seeBlocks(api.service, c.task.id, c.f, all, hunks, { cover: true }); } catch (_) { /* read-only home */ }
  }
  // a mark taken off by hand before 0.5.24 kept its blocks read: they are unread now, the ones on screen stay so
  if (viewed.unmarkedBefore(data, c.f)) {
    try { viewed.setBlocks(api.service, c.task.id, c.f, all, null, hunks); } catch (_) { /* read-only home */ }
    seen = new Set();
    for (const k of all) skip.add(k);
  }
  if (blocks) clearTimeout(blocks.timer);
  const lines = same ? new Map([...blocks.lines].filter(([k]) => all.includes(k) && !seen.has(k) && !skip.has(k))) : new Map();
  blocks = { taskId: c.task.id, f: c.f, right, left: c.nav.left, hunks, seen, held, lines, skip, timer: null };
  drawBlocks();
  blockContext();
  drawComments(c);
  blocks.timer = setTimeout(noteVisible, DWELL_MS);
}

/** Comments of the task's latest review on this file, at their lines (the whole text on hover). */
function drawComments(c) {
  const ed = rightEditor();
  if (!ed) return;
  let latest = null;
  try { latest = api.service.listReviews(c.task.id).pop(); } catch (_) { /* none */ }
  const SEV = { blocker: '차단', major: '중요', minor: '사소', info: '참고' };
  const old = latest && latest.commit && latest.commit !== c.tip ? ' (이전 커밋 기준)' : '';
  const list = ((latest && latest.comments) || []).filter((x) => x.file === c.f.path || x.file === c.f.from);
  const max = ed.document.lineCount;
  ed.setDecorations(commentDeco, list.map((x) => {
    const end = ed.document.lineAt(Math.max(0, Math.min(max, Number(x.line) || 1) - 1)).range.end; // after the code of the line
    const one = String(x.body || '').split('\n')[0];
    const md = new vscode.MarkdownString(`**리뷰 코멘트 · ${SEV[x.severity] || x.severity || ''}**${old}\n\n`);
    md.appendText(String(x.body || ''));
    return { range: new vscode.Range(end, end), hoverMessage: md, renderOptions: { after: { contentText: `💬 ${SEV[x.severity] || ''} ${one.length > 70 ? one.slice(0, 70) + '…' : one}${old}` } } };
  }));
}

// ------------------------------------------------------------------ the diff in front
let shown = null; // what the status bar shows: { c, sum }
/** "확인 62%": the share of the task's changed lines read; then what the file in front is (보류, 변경됨). */
function showBar() {
  if (!bar || !shown) return;
  const { c, sum } = shown;
  const n = sum.n;
  const st = sum.by[c.f.path].state;
  const mine = blocks && blocks.right === c.nav.right;
  const b = mine && blocks.held.size ? ` · 블록 보류 ${blocks.held.size}` : '';
  bar.text = `$(checklist) 확인 ${n.pct}%${st === 'hold' && !b ? ' · 보류' : st === 'changed' ? ' · 변경됨' : ''}${b}`;
  bar.tooltip = `#${c.task.no} 남은 파일${n.hold ? ` · 보류 ${n.hold}` : ''}\nAlt+Shift+↓ 다음 안 읽은 블록 · Space, 줄 번호 클릭 블록 확인/확인 취소 · Shift+Space 블록 보류\nAlt+Enter 파일 확인하고 다음 파일 · Alt+Shift+Enter 파일 보류`;
  bar.show();
}

/** The marks were written by the diff in front: its counts again, for the status bar and the task tree. */
function resum() {
  if (!shown) return;
  try {
    shown.sum = sumOf(shown.c.task.id, shown.c.files);
    counts(shown.c.task.id, shown.sum.n);
  } catch (_) { /* task gone */ }
  showBar();
}

/**
 * Context keys, status bar, blocks and "last looked at" for the diff in front. Called whenever the active tab changes.
 * background: not something the user did in the diff (an event, the file changed on disk).
 */
async function onDiff(background = false) {
  if (!api) return;
  if (background !== true) moved = Date.now();
  const my = ++seq;
  let c = null;
  try { c = await current(); } catch (_) { /* task gone */ }
  if (my !== seq) return;
  if (!c || c.task.status === 'archived') {
    lastBlockState = '';
    vscode.commands.executeCommand('setContext', 'svnwt.blockState', '');
    vscode.commands.executeCommand('setContext', 'svnwt.diffViewed', false);
    vscode.commands.executeCommand('setContext', 'svnwt.diffHeld', false);
    vscode.commands.executeCommand('setContext', 'svnwt.diffMarks', false);
    if (bar) bar.hide();
    shown = null;
    dropDone();
    return;
  }
  const sum = sumOf(c.task.id, c.files);
  const st = sum.by[c.f.path].state;
  if (doneTask && (doneTask !== c.task.id || sum.n.ok !== sum.n.total)) dropDone();
  vscode.commands.executeCommand('setContext', 'svnwt.diffMarks', true);
  vscode.commands.executeCommand('setContext', 'svnwt.diffViewed', st === 'ok');
  vscode.commands.executeCommand('setContext', 'svnwt.diffHeld', st === 'hold');
  shown = { c, sum };
  showBar();
  counts(c.task.id, sum.n);
  try { if (viewed.setLast(api.service, c.task.id, c.f.path)) refreshReview(c.task.id); } catch (_) { /* read-only home */ }
  await trackBlocks(c, st);
  if (my !== seq) return;
  // blocks read in files that changed since (other files too): counted for the files as they are now
  let did = false;
  try { did = await viewed.recount(api.service, c.task.id, c.files); } catch (_) { /* read-only home */ }
  if (my !== seq) return;
  resum();
  if (did) refreshReview(c.task.id);
}

/** The task's review: read again now if on screen, else when it is shown again (behind a diff in the same group). */
function refreshReview(taskId) {
  Review().refreshWhere((p) => {
    if (p.taskId !== taskId) return false;
    if (!p.panel.visible) { p.stale = true; return false; }
    return true;
  });
}

function changed(taskId) {
  refreshReview(taskId);
  onDiff();
}

/** Something happened to the tasks (a commit of the agent …): the diff in front reads its file's state again. */
function follow() {
  if (shown) onDiff(true);
}

/** Why a file is held: asked when it is put on hold (Esc = not held). */
async function askNote(task, f) {
  const v = await vscode.window.showInputBox({ title: `#${task.no} ${path.posix.basename(f.path)} 보류`, placeHolder: '다시 볼 이유 (비워도 됨)', ignoreFocusOut: true });
  return v === undefined ? null : { note: v.trim() };
}

/** Mark from the review list: 확인 (toggle) or 보류 (toggle, asks why). A hold turns into 확인 when the mark is clicked. */
async function toggleFile(taskId, rel, hold) {
  const r = await rangeOf(taskId);
  const f = r.files.find((x) => x.path === rel);
  if (!f) return;
  const st = sumOf(taskId, r.files).by[f.path].state;
  const next = hold ? (st === 'hold' ? null : 'hold') : (st === 'ok' ? null : 'ok');
  let note = null;
  if (next === 'hold') { const a = await askNote(r.task, f); if (!a) return; note = a.note; }
  viewed.mark(api.service, taskId, [f], next, r.tip, note);
  if (!next) skipShown(taskId, f.path);
  changed(taskId);
}

/** Several files at once (a folder, the files rarely read): all 확인됨, or no mark when they all were. */
async function toggleMany(taskId, rels) {
  const r = await rangeOf(taskId);
  const sum = sumOf(taskId, r.files);
  const fs = r.files.filter((x) => rels.includes(x.path) && sum.by[x.path].state !== 'hold'); // a hold is lifted one by one
  if (!fs.length) return;
  const all = fs.every((f) => sum.by[f.path].state === 'ok');
  viewed.mark(api.service, taskId, fs, all ? null : 'ok', r.tip);
  if (all) for (const f of fs) skipShown(taskId, f.path);
  changed(taskId);
}

/** A file's 확인 was taken off: its blocks on screen in the diff are not read again until they leave the screen. */
function skipShown(taskId, rel) {
  if (!blocks || blocks.taskId !== taskId || blocks.f.path !== rel) return;
  for (const h of blocks.hunks) { blocks.skip.add(hunkKey(h)); blocks.lines.delete(hunkKey(h)); }
}

// ------------------------------------------------------------------ a block by hand: 확인 / 보류 / 확인 취소
/** The editor of the diff in front that has the focus (either side), else its right side. */
function blockEditor() {
  if (!blocks) return null;
  const ed = vscode.window.activeTextEditor;
  const u = ed && ed.document.uri.toString();
  if (u === blocks.right || u === blocks.left) return { ed, left: u === blocks.left && u !== blocks.right };
  const r = rightEditor();
  return r ? { ed: r, left: false } : null;
}

/** The blocks a command is for: those the selection touches, else the block on screen nearest to the cursor. */
function targetBlocks() {
  const be = blockEditor();
  if (!be || !blocks.hunks.length) return [];
  const { ed, left } = be;
  const span = (h) => sideLines(h, left);
  const hit = blocks.hunks.filter((h) => ed.selections.some((sel) => {
    const a = sel.start.line + 1;
    const z = sel.end.line + 1 - (sel.end.line > sel.start.line && sel.end.character === 0 ? 1 : 0);
    const [x, y] = span(h);
    return x <= z && y >= a;
  }));
  if (hit.length) return hit;
  const cur = ed.selection.active.line + 1;
  const vis = ed.visibleRanges.map((r) => [r.start.line + 1, r.end.line + 1]);
  const onScreen = blocks.hunks.filter((h) => { const [x, y] = span(h); return vis.some(([s, e]) => x <= e && y >= s); });
  if (!onScreen.length) return [];
  const dist = (h) => { const [x, y] = span(h); return cur < x ? x - cur : cur > y ? cur - y : 0; };
  return [onScreen.reduce((m, h) => (dist(h) < dist(m) ? h : m))];
}

/** Context key svnwt.blockState for the title bar: 'ok' | 'hold' | 'todo' for the block(s) at the cursor, '' = none. */
let lastBlockState = null;
function blockContext() {
  let v = '';
  try {
    const ts = blocks ? targetBlocks() : [];
    const sts = new Set(ts.map((h) => stateOfBlock(hunkKey(h))));
    v = !ts.length ? '' : sts.size === 1 ? [...sts][0] : 'todo';
  } catch (_) { v = ''; }
  if (v === lastBlockState) return;
  lastBlockState = v;
  vscode.commands.executeCommand('setContext', 'svnwt.blockState', v);
}

const BLOCK_DONE = { ok: '블록 확인', hold: '블록 보류', null: '블록 확인 취소' };
/**
 * Set the blocks at the cursor: state 'ok' | 'hold' | null. Space / Shift+Space toggle by the context key svnwt.blockState
 * (package.json: 블록 확인 ↔ 블록 확인 취소, 블록 보류 ↔ 블록 보류 풀기). A block made
 * unread stays unread while on screen; the file follows (확인됨 when every block is read, 보류 with a held block).
 */
async function setBlocksInDiff(state, only) {
  const c = shown && shown.c;
  const b = blocks;
  if (!c || !b || c.task.id !== b.taskId || c.f.path !== b.f.path) return;
  if (c.task.status === 'archived') { vscode.window.showInformationMessage('보관한 작업에는 확인 표시를 할 수 없습니다.'); return; }
  const ts = only || targetBlocks();
  if (!ts.length) { vscode.window.setStatusBarMessage(b.hunks.length ? '화면에 변경 블록이 없습니다.' : '변경 블록이 없습니다.', 3000); return; }
  const ids = ts.map(hunkKey);
  const was = ids.map(stateOfBlock);
  const next = state;
  let r;
  try { r = viewed.setBlocks(api.service, b.taskId, b.f, ids, next, b.hunks); } catch (e) { vscode.window.showErrorMessage(e.message); return; }
  b.seen = new Set(r.seen);
  b.held = new Set(r.held);
  for (const k of ids) { b.lines.delete(k); if (next) b.skip.delete(k); else b.skip.add(k); }
  drawBlocks();
  blockContext();
  const at = ts.map((h) => { const [x, y] = hunkLines(h); return x === y ? `${x}` : `${x}-${y}`; }).join(', ');
  vscode.window.setStatusBarMessage(`${!next && was.every((x) => x === 'hold') ? '블록 보류 풀기' : BLOCK_DONE[next]} · ${at}줄`, 3000);
  if (!markRead(next === 'ok')) changed(b.taskId);
}

// ------------------------------------------------------------------ a block by a click on its line number
// A click on the ✓ / ○ itself never reaches an extension (VS Code has no event for the icon column). A click on the
// line number beside it does, as a selection: that one whole line, made by the mouse in a single step. A triple
// click on the code ends in the same selection, but through a caret (and a word) on that line just before.
const CLICK_AGAIN_MS = 500; // the same press may select the line again (the mouse moved a little)
const TRIPLE_MS = 700;
let lastCaret = null; // { u, line, t }: the last mouse selection that was not one whole line
let numClick = null; // { u, line, t, h, was }: the block toggled by the last click on a line number
let caretTimer = null;

/** The line (0-based) a selection covers as a whole, the way a click on its line number selects it; -1 = not that. */
function wholeLine(ed, sels) {
  if (sels.length !== 1 || sels[0].isEmpty || sels[0].start.character !== 0) return -1;
  const { start, end } = sels[0];
  if (end.line === start.line + 1 && end.character === 0) return start.line;
  // the last line has no line after it
  return end.line === start.line && start.line === ed.document.lineCount - 1 && end.character === ed.document.lineAt(start.line).text.length ? start.line : -1;
}

/** The line stays selected after the click: a caret instead, so the next click on the same number is seen again. */
function caretSoon(ed, line) {
  clearTimeout(caretTimer);
  caretTimer = setTimeout(() => {
    try { if (wholeLine(ed, ed.selections) === line) ed.selection = new vscode.Selection(line, 0, line, 0); } catch (_) { /* editor closed */ }
  }, CLICK_AGAIN_MS);
}

/** A click on a line number of a block: 블록 확인 ↔ 블록 확인 취소 (what Space does). Read-only diff only. */
function onMouseSelection(e) {
  if (e.kind !== vscode.TextEditorSelectionChangeKind.Mouse || !blocks || !blocks.hunks.length) return;
  const ed = e.textEditor;
  const u = ed.document.uri.toString();
  if ((u !== blocks.right && u !== blocks.left) || vscode.Uri.parse(blocks.right).scheme === 'file') return; // edit mode: a plain selection
  const now = Date.now();
  const line = wholeLine(ed, e.selections);
  if (line < 0) {
    const s = e.selections[0];
    // dragged on from the number just clicked (several lines selected): that was a selection, not a click
    if (numClick && numClick.u === u && now - numClick.t < 3000 && e.selections.length === 1 && s.start.line <= numClick.line && s.end.line > numClick.line && s.end.line - s.start.line > 1) {
      const { h, was } = numClick;
      numClick = null;
      clearTimeout(caretTimer);
      setBlocksInDiff(was === 'todo' ? null : was, [h]);
      return;
    }
    lastCaret = { u, line: s.active.line, t: now };
    return;
  }
  if (lastCaret && lastCaret.u === u && lastCaret.line === line && now - lastCaret.t < TRIPLE_MS) return; // a triple click on the code
  if (numClick && numClick.u === u && numClick.line === line && now - numClick.t < CLICK_AGAIN_MS) { caretSoon(ed, line); return; }
  const left = u === blocks.left && u !== blocks.right;
  const h = blocks.hunks.find((x) => { const [a, b] = sideLines(x, left); return a <= line + 1 && line + 1 <= b; });
  if (!h) return;
  const was = stateOfBlock(hunkKey(h));
  numClick = { u, line, t: now, h, was };
  caretSoon(ed, line);
  setBlocksInDiff(was === 'ok' ? null : 'ok', [h]);
}

/** In the diff: mark the file 확인 / 보류 (or take the mark off). A new mark moves on to the next open file. */
async function toggleInDiff(hold) {
  const c = await current();
  if (!c) return;
  if (c.task.status === 'archived') { vscode.window.showInformationMessage('보관한 작업에는 확인 표시를 할 수 없습니다.'); return; }
  const st = sumOf(c.task.id, c.files).by[c.f.path].state;
  const next = hold ? (st === 'hold' ? null : 'hold') : (st === 'ok' ? null : 'ok');
  let note = null;
  if (next === 'hold') { const a = await askNote(c.task, c.f); if (!a) return; note = a.note; }
  viewed.mark(api.service, c.task.id, [c.f], next, c.tip, note);
  if (!next) skipShown(c.task.id, c.f.path);
  changed(c.task.id);
  if (!next) { vscode.window.setStatusBarMessage(hold ? '보류 풀기' : '확인 취소', 2000); return; }
  const sum = sumOf(c.task.id, c.files);
  const i = viewed.nextOpen(c.files, sum, c.files.indexOf(c.f));
  if (i < 0) {
    vscode.window.setStatusBarMessage(sum.n.hold ? `모두 확인했습니다. 보류 ${sum.n.hold}개` : '모두 확인했습니다.', 5000);
    await vscode.commands.executeCommand('svnwt.backToReview');
    return;
  }
  await goTo(c.nav, c.files[i]);
}

/** The diff of file `f` in the tab of the current diff (its tab group, its mode), at its first change. */
async function goTo(nav, f) {
  const j = nav.files.findIndex((x) => x.path === f.path);
  if (j >= 0) await api.step(j - nav.index, 'first');
  else await api.openDiff(nav.taskId, f, {});
}

/** Files not marked 확인됨 as one multi-file diff; a file changed after its mark from the content of that moment. */
async function openLeft(taskId) {
  const r = await rangeOf(taskId);
  const sum = sumOf(taskId, r.files);
  const only = new Map();
  for (const f of r.files) {
    const s = sum.by[f.path];
    if (s.state !== 'ok') only.set(f.path, s.since || null);
  }
  await api.openChanges(taskId, { only });
}

/** Files not marked 확인됨 yet (보류 last), one opens in the diff; or all of them at once. */
async function remaining() {
  const c = await current();
  if (!c) return;
  const sum = sumOf(c.task.id, c.files);
  const ICON = { todo: '$(circle-large-outline)', changed: '$(diff)', hold: '$(debug-pause)' };
  const DESC = { todo: '', changed: '변경됨', hold: '보류' };
  const rank = (f) => { const s = sum.by[f.path]; return (s.state === 'hold' ? 2 : 0) + (s.low ? 1 : 0); };
  const left = c.files.filter((f) => sum.by[f.path].state !== 'ok').sort((a, b) => rank(a) - rank(b));
  if (!left.length) { vscode.window.showInformationMessage(`#${c.task.no}: 모두 확인했습니다.`); return; }
  const items = [{ label: '$(diff-multiple) 남은 파일 diff', all: true }, ...left.map((f) => {
    const s = sum.by[f.path];
    const dir = path.posix.dirname(f.path) === '.' ? '' : path.posix.dirname(f.path);
    return { label: `${ICON[s.state]} ${path.posix.basename(f.path)}`, description: [DESC[s.state], s.note, s.low ? '볼 필요 적음' : '', dir].filter(Boolean).join(' · '), f };
  })];
  const pick = await vscode.window.showQuickPick(items, { title: `#${c.task.no} 남은 파일 (${left.length}/${sum.n.total})`, placeHolder: '열 파일' });
  if (!pick) return;
  if (pick.all) await openLeft(c.task.id); else await goTo(api.nav(), pick.f);
}

/** Held files and their notes as a request to the task's agent (the text can be edited before it goes). */
async function askHolds(taskId) {
  const r = await rangeOf(taskId);
  const sum = sumOf(taskId, r.files);
  const held = r.files.filter((f) => sum.by[f.path].state === 'hold');
  if (!held.length) { vscode.window.showInformationMessage(`#${r.task.no}: 보류한 파일이 없습니다.`); return; }
  const at = await viewed.heldLines(api.service, taskId, held);
  const lines = held.map((f) => `- ${f.path}${at[f.path] ? ` (${at[f.path]}줄)` : ''}${sum.by[f.path].note ? `: ${sum.by[f.path].note}` : ''}`).join('\n');
  const value = `리뷰 중에 보류한 파일입니다. 메모에 답하고, 고칠 것이 있으면 고친 뒤 커밋해 주세요.\n${lines}`;
  const asked = await api.askRequestText(r.task, { title: `#${r.task.no} 보류 질문 (${held.length})`, placeHolder: '요청', value });
  if (!asked) return;
  await api.sendTaskRequest(r.task, asked.text, { here: asked.here });
}

/**
 * Before 커밋 준비: files left (not counting the ones rarely read) or on hold, on a task where marks were used:
 * one question. false = do not go on.
 */
async function confirmLeft(t) {
  try {
    if (!api || !viewed.used(viewed.read(api.service, t.id))) return true;
    const r = await rangeOf(t.id);
    const sum = sumOf(t.id, r.files);
    const open = r.files.filter((f) => ['todo', 'changed'].includes(sum.by[f.path].state) && !sum.by[f.path].low).length;
    if (!open && !sum.n.hold) return true;
    const what = [open ? `확인 안 한 파일 ${open}개` : '', sum.n.hold ? `보류 ${sum.n.hold}개` : ''].filter(Boolean).join(', ');
    const a = await vscode.window.showWarningMessage(`#${t.no} ${what}가 남아 있습니다. 그대로 커밋 준비할까요?`, { modal: true }, '커밋 준비', '남은 파일 보기');
    if (a === '남은 파일 보기') await openLeft(t.id);
    return a === '커밋 준비';
  } catch (_) { return true; }
}

/** Every file of the task is 확인됨 (the status bar's 확인 100%). Not an archived task: it has no marks. */
async function allViewed(taskId) {
  try {
    const r = await rangeOf(taskId);
    if (r.task.status === 'archived' || !r.files.length) return false;
    const n = sumOf(taskId, r.files).n;
    return n.ok === n.total;
  } catch (_) { return false; }
}

/**
 * reg: extension.js's command registration. lend: { service, nav, syncNav, step, openDiff, isTaskDiff, openChanges,
 * askRequestText, sendTaskRequest, refreshTree, offerDone }.
 */
function register(ctx, reg, lend) {
  api = lend;
  bar = vscode.window.createStatusBarItem('svnwt.viewed', vscode.StatusBarAlignment.Right, 90);
  bar.name = 'SVN Worktree: 확인 진행';
  bar.command = 'svnwt.viewedRemaining';
  const icon = (name) => vscode.Uri.joinPath(ctx.extensionUri, 'media', name);
  const ruler = (color) => vscode.window.createTextEditorDecorationType({ overviewRulerColor: color, overviewRulerLane: vscode.OverviewRulerLane.Full });
  deco = {
    read: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon('block-read.svg'), gutterIconSize: 'contain' }),
    unread: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon('block-unread.svg'), gutterIconSize: 'contain' }),
    // a band beside the other lines of the block, and the same colours in the scroll bar (an extension cannot draw
    // into the minimap itself)
    readBar: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon('block-read-bar.svg'), gutterIconSize: '100% 100%' }),
    unreadBar: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon('block-unread-bar.svg'), gutterIconSize: '100% 100%' }),
    readRuler: ruler('#3fb950'),
    unreadRuler: ruler('#d29922'),
    held: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon('block-hold.svg'), gutterIconSize: 'contain' }),
    heldBar: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon('block-hold-bar.svg'), gutterIconSize: '100% 100%' }),
    heldRuler: ruler('#a371f7'),
  };
  ctx.subscriptions.push(bar, ...Object.values(deco), commentDeco);
  ctx.subscriptions.push(vscode.window.onDidChangeTextEditorVisibleRanges(onScroll));
  // the title bar's block buttons follow the cursor (right-click moves it too)
  let selTimer = null;
  ctx.subscriptions.push(vscode.window.onDidChangeTextEditorSelection((e) => {
    if (!blocks) return;
    try { onMouseSelection(e); } catch (_) { /* the click stays a selection */ }
    const u = e.textEditor.document.uri.toString();
    if (u !== blocks.right && u !== blocks.left) return;
    clearTimeout(selTimer);
    selTimer = setTimeout(blockContext, 30);
  }));
  // the read-only right side follows the file on disk (an agent at work): its blocks are read again
  let docTimer = null;
  ctx.subscriptions.push(vscode.workspace.onDidChangeTextDocument((e) => {
    if (!blocks || e.document.uri.toString() !== blocks.right) return;
    clearTimeout(docTimer);
    docTimer = setTimeout(() => onDiff(true), 1000);
  }));
  // the diff came back into view (another tab was in front): draw its blocks again
  ctx.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(() => { if (blocks && rightEditor()) { drawBlocks(); if (shown) drawComments(shown.c); } }));
  reg('svnwt.viewedToggle', (taskId, rel) => (taskId && rel ? toggleFile(taskId, rel, false) : toggleInDiff(false)));
  reg('svnwt.viewedMark', () => toggleInDiff(false));
  reg('svnwt.viewedUnmark', () => toggleInDiff(false));
  reg('svnwt.viewedHold', (taskId, rel) => (taskId && rel ? toggleFile(taskId, rel, true) : toggleInDiff(true)));
  reg('svnwt.viewedUnhold', () => toggleInDiff(true));
  reg('svnwt.viewedMany', (taskId, rels) => toggleMany(taskId, rels || []));
  reg('svnwt.viewedRemaining', () => remaining());
  reg('svnwt.viewedOpenLeft', async (taskId) => { const c = taskId ? null : await current(); const id = taskId || (c && c.task.id); if (id) await openLeft(id); });
  reg('svnwt.viewedAskHolds', (taskId) => askHolds(taskId));
  reg('svnwt.blockOk', () => setBlocksInDiff('ok'));
  reg('svnwt.blockHold', () => setBlocksInDiff('hold'));
  reg('svnwt.blockUnread', () => setBlocksInDiff(null));
  reg('svnwt.blockUnhold', () => setBlocksInDiff(null));
  onDiff();
}

module.exports = { register, onDiff, follow, takeDone, settle, confirmLeft, allViewed, counts, isLow };
