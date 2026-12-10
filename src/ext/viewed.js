'use strict';
/**
 * 확인 / 보류 marks while reading a task's diff (src/core/viewed.js keeps them).
 * - review list: the mark column, Space / H, "남은 n개만", folders, the files rarely read, the file looked at last (review.js)
 * - diff: title bar button 확인 표시 ↔ 확인 취소 (Alt+Enter), 보류 (Alt+Shift+Enter) and 남은 파일 in "…",
 *   the count in the status bar. Marking a file moves on to the next file not yet looked at; after the last one
 *   the review comes back.
 * - blocks: the unit of the check. A change block is read once all its lines were on screen for a moment (Alt+↓/↑,
 *   scroll, minimap alike): a ✓ beside its first line and a green band beside its other lines (○ and amber while
 *   it is not), the same colours in the scroll bar. A file whose blocks
 *   are all read becomes 확인함 by itself (not a held file, not one whose mark the user took off). Review comments
 *   of the latest review show at their lines.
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
let blocks = null; // { taskId, f, right (uri string), hunks, seen:Set of ids, lines:Map id->Set, timer }
let deco = null; // decoration types, made in register (the icons are files of the extension)
const commentDeco = vscode.window.createTextEditorDecorationType({
  after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 2em', fontStyle: 'italic' },
  overviewRulerColor: new vscode.ThemeColor('editorInfo.foreground'), overviewRulerLane: vscode.OverviewRulerLane.Right,
});
const hunkKey = (h) => h.id;
const hunkLines = (h) => [h.new, h.new + Math.max(1, h.newLen) - 1];
const rightEditor = () => (blocks ? vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === blocks.right) : null);

function drawBlocks() {
  const ed = rightEditor();
  if (!ed || !blocks || !deco) return;
  const max = ed.document.lineCount;
  const at = (x) => Math.max(0, Math.min(max, x) - 1);
  const first = (h) => { const a = at(hunkLines(h)[0]); return new vscode.Range(a, 0, a, 0); };
  const read = blocks.hunks.filter((h) => blocks.seen.has(hunkKey(h)));
  const unread = blocks.hunks.filter((h) => !blocks.seen.has(hunkKey(h)));
  const whole = (h) => { const [a, b] = hunkLines(h).map(at); return new vscode.Range(a, 0, b, 0); };
  // the lines after the first one (which has the ✓ / ○): one range a line, the icon is drawn per range
  const rest = (hs) => hs.flatMap((h) => { const [a, b] = hunkLines(h).map(at); const r = []; for (let l = a + 1; l <= b; l++) r.push(new vscode.Range(l, 0, l, 0)); return r; });
  ed.setDecorations(deco.read, read.map(first));
  ed.setDecorations(deco.unread, unread.map(first));
  ed.setDecorations(deco.readBar, rest(read));
  ed.setDecorations(deco.unreadBar, rest(unread));
  ed.setDecorations(deco.readRuler, read.map(whole));
  ed.setDecorations(deco.unreadRuler, unread.map(whole));
}

/** Lines of the not yet read blocks that are on screen now. */
function addVisible(ed, only) {
  const vis = ed.visibleRanges.map((r) => [r.start.line + 1, r.end.line + 1]);
  const page = vis.reduce((n, [s, e]) => n + e - s + 1, 0);
  for (const h of blocks.hunks) {
    const k = hunkKey(h);
    if (blocks.seen.has(k)) continue;
    const [a, b] = hunkLines(h);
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
    return !blocks.seen.has(hunkKey(h)) && got && got.size >= b - a + 1;
  }).map(hunkKey);
  if (fresh.length) {
    for (const k of fresh) { blocks.seen.add(k); blocks.lines.delete(k); }
    try { viewed.seeBlocks(api.service, blocks.taskId, blocks.f, [...blocks.seen], blocks.hunks.map(hunkKey)); } catch (_) { /* read-only home */ }
    drawBlocks();
    showBar();
  }
  // also with nothing new: the blocks left after a new commit may all have been read before
  if (!markRead() && fresh.length) refreshReview(blocks.taskId);
}

/** Every block of the file in front is read: the file becomes 확인함. Returns true when it was marked now. */
function markRead() {
  const b = blocks;
  const c = shown && shown.c;
  if (!b || !c || !b.hunks.length || b.seen.size < b.hunks.length) return false;
  if (c.task.id !== b.taskId || c.f.path !== b.f.path || c.nav.right !== b.right || c.task.status === 'archived') return false;
  try {
    if (!viewed.autoMark(viewed.read(api.service, c.task.id), c.f)) return false;
    viewed.mark(api.service, c.task.id, [c.f], 'ok', c.tip);
  } catch (_) { return false; /* read-only home */ }
  vscode.window.setStatusBarMessage(`$(pass) ${path.posix.basename(c.f.path)} 확인함`, 4000);
  changed(c.task.id);
  return true;
}

function onScroll(e) {
  if (!blocks || e.textEditor.document.uri.toString() !== blocks.right) return;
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
  try { hunks = c.f.binary ? [] : await api.service.changeLines(c.task.id, c.f.path, c.f.from); } catch (_) { /* none */ }
  const all = hunks.map(hunkKey);
  let seen = new Set(viewed.seenBlocks(viewed.read(api.service, c.task.id), c.f, all));
  // a file marked 확인함 (by hand, in the list): its blocks are read
  if (st === 'ok' && seen.size < all.length) {
    seen = new Set(all);
    try { viewed.seeBlocks(api.service, c.task.id, c.f, all, all); } catch (_) { /* read-only home */ }
  }
  const same = blocks && blocks.right === right && blocks.taskId === c.task.id;
  if (blocks) clearTimeout(blocks.timer);
  const lines = same ? new Map([...blocks.lines].filter(([k]) => all.includes(k) && !seen.has(k))) : new Map();
  blocks = { taskId: c.task.id, f: c.f, right, hunks, seen, lines, timer: null };
  drawBlocks();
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
function showBar() {
  if (!bar || !shown) return;
  const { c, sum } = shown;
  const n = sum.n;
  const st = sum.by[c.f.path].state;
  const b = blocks && blocks.right === c.nav.right && blocks.hunks.length > 1 ? ` · 블록 ${blocks.seen.size}/${blocks.hunks.length}` : '';
  bar.text = `$(checklist) ${n.ok === n.total ? '모두 확인함' : `확인 ${n.ok}/${n.total}`}${st === 'hold' ? ' · 보류' : st === 'changed' ? ' · 확인 후 바뀜' : ''}${b}`;
  bar.tooltip = `#${c.task.no} 남은 파일${n.hold ? ` · 보류 ${n.hold}` : ''}\nAlt+Enter 확인하고 다음 파일 · Alt+Shift+Enter 보류${b ? '\n블록: 읽은 변경 블록은 줄 번호 옆에 ✓. 다 읽으면 파일이 확인함이 됨' : ''}`;
  bar.show();
}

/** Context keys, status bar, blocks and "last looked at" for the diff in front. Called whenever the active tab changes. */
async function onDiff() {
  if (!api) return;
  const my = ++seq;
  let c = null;
  try { c = await current(); } catch (_) { /* task gone */ }
  if (my !== seq) return;
  if (!c || c.task.status === 'archived') {
    vscode.commands.executeCommand('setContext', 'svnwt.diffViewed', false);
    vscode.commands.executeCommand('setContext', 'svnwt.diffHeld', false);
    vscode.commands.executeCommand('setContext', 'svnwt.diffMarks', false);
    if (bar) bar.hide();
    shown = null;
    return;
  }
  const sum = sumOf(c.task.id, c.files);
  const st = sum.by[c.f.path].state;
  vscode.commands.executeCommand('setContext', 'svnwt.diffMarks', true);
  vscode.commands.executeCommand('setContext', 'svnwt.diffViewed', st === 'ok');
  vscode.commands.executeCommand('setContext', 'svnwt.diffHeld', st === 'hold');
  shown = { c, sum };
  showBar();
  counts(c.task.id, sum.n);
  try { if (viewed.setLast(api.service, c.task.id, c.f.path)) refreshReview(c.task.id); } catch (_) { /* read-only home */ }
  await trackBlocks(c, st);
  if (my === seq) showBar();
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
  changed(taskId);
}

/** Several files at once (a folder, the files rarely read): all 확인함, or no mark when they all were. */
async function toggleMany(taskId, rels) {
  const r = await rangeOf(taskId);
  const sum = sumOf(taskId, r.files);
  const fs = r.files.filter((x) => rels.includes(x.path) && sum.by[x.path].state !== 'hold'); // a hold is lifted one by one
  if (!fs.length) return;
  const all = fs.every((f) => sum.by[f.path].state === 'ok');
  viewed.mark(api.service, taskId, fs, all ? null : 'ok', r.tip);
  changed(taskId);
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

/** What changed in a file since it was marked: the file at the tip of that moment ↔ the worktree file. */
async function sinceDiff(taskId, rel) {
  const r = await rangeOf(taskId);
  const f = r.files.find((x) => x.path === rel);
  if (!f) return;
  const since = sumOf(taskId, r.files).by[f.path].since;
  const git = since ? await api.service.git(r.scope) : null;
  if (!git || !(await git.blob(since, f.path))) {
    vscode.window.showInformationMessage(`${path.posix.basename(f.path)}: 확인한 때의 파일이 없어 전체 diff를 엽니다.`);
    await api.openDiff(taskId, f, {});
    return;
  }
  await api.openDiff(taskId, f, { since });
}

/** Files not marked 확인함 as one multi-file diff; a file changed after its mark from the content of that moment. */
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

/** Files not marked 확인함 yet (보류 last), one opens in the diff; or all of them at once. */
async function remaining() {
  const c = await current();
  if (!c) return;
  const sum = sumOf(c.task.id, c.files);
  const ICON = { todo: '$(circle-large-outline)', changed: '$(diff)', hold: '$(debug-pause)' };
  const DESC = { todo: '', changed: '확인 후 바뀜', hold: '보류' };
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
  const lines = held.map((f) => `- ${f.path}${sum.by[f.path].note ? `: ${sum.by[f.path].note}` : ''}`).join('\n');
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

/** Every file of the task is 확인함 (the status bar's 모두 확인함). Not an archived task: it has no marks. */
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
 * askRequestText, sendTaskRequest, refreshTree }.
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
  };
  ctx.subscriptions.push(bar, ...Object.values(deco), commentDeco);
  ctx.subscriptions.push(vscode.window.onDidChangeTextEditorVisibleRanges(onScroll));
  // the read-only right side follows the file on disk (an agent at work): its blocks are read again
  let docTimer = null;
  ctx.subscriptions.push(vscode.workspace.onDidChangeTextDocument((e) => {
    if (!blocks || e.document.uri.toString() !== blocks.right) return;
    clearTimeout(docTimer);
    docTimer = setTimeout(() => onDiff(), 1000);
  }));
  // the diff came back into view (another tab was in front): draw its blocks again
  ctx.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(() => { if (blocks && rightEditor()) { drawBlocks(); if (shown) drawComments(shown.c); } }));
  reg('svnwt.viewedToggle', (taskId, rel) => (taskId && rel ? toggleFile(taskId, rel, false) : toggleInDiff(false)));
  reg('svnwt.viewedMark', () => toggleInDiff(false));
  reg('svnwt.viewedUnmark', () => toggleInDiff(false));
  reg('svnwt.viewedHold', (taskId, rel) => (taskId && rel ? toggleFile(taskId, rel, true) : toggleInDiff(true)));
  reg('svnwt.viewedUnhold', () => toggleInDiff(true));
  reg('svnwt.viewedMany', (taskId, rels) => toggleMany(taskId, rels || []));
  reg('svnwt.viewedSince', (taskId, rel) => sinceDiff(taskId, rel));
  reg('svnwt.viewedRemaining', () => remaining());
  reg('svnwt.viewedOpenLeft', async (taskId) => { const c = taskId ? null : await current(); const id = taskId || (c && c.task.id); if (id) await openLeft(id); });
  reg('svnwt.viewedAskHolds', (taskId) => askHolds(taskId));
  onDiff();
}

module.exports = { register, onDiff, confirmLeft, allViewed, counts, isLow };
