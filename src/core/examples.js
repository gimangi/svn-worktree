'use strict';
/**
 * Good / bad examples from the user's reviews, so agents repeat what was accepted and avoid what was corrected.
 *
 * Two pieces of state, both in <app home> (outside every worktree):
 * - examples/<task id>.patch: the task's diff when the agent FIRST marked it ready for review (what the user saw
 *   first). Written once; later rounds (more chats, more fixes) never touch it.
 * - examples.json: the examples. Made once the task is committed to SVN, by comparing that first diff with the
 *   committed one; the snapshot is deleted then. A first-version hunk whose lines did not survive = bad example
 *   (paired with the committed hunk at the same place); a hunk that survived unchanged = good example.
 * Lines are compared by content, not by line number, so a rebase in between does not matter. Example ids are
 * content hashes: running the comparison twice (two windows) adds nothing new.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const MAX_EXAMPLES = 300;
const PER_TASK = { bad: 8, good: 4 };
const HUNK_LINES = 30;
const SNAPSHOT_CHARS = 400000;

const snapDir = () => path.join(store.appHome(), 'examples');
const snapFile = (taskId) => path.join(snapDir(), `${taskId}.patch`);
const file = () => path.join(store.appHome(), 'examples.json');

// ------------------------------------------------------------------ snapshot of the first version
function hasSnapshot(taskId) { return fs.existsSync(snapFile(taskId)); }

/** Keep the first reviewed version of a task. Does nothing when one is kept already. */
function snapshot(taskId, patch) {
  if (hasSnapshot(taskId)) return false;
  store.ensureDir(snapDir());
  fs.writeFileSync(snapFile(taskId), String(patch || '').slice(0, SNAPSHOT_CHARS), 'utf8');
  return true;
}

/** Task ids with a kept first version. */
function pending() {
  try { return fs.readdirSync(snapDir()).filter((f) => f.endsWith('.patch')).map((f) => f.slice(0, -'.patch'.length)); } catch (_) { return []; }
}

function readSnapshot(taskId) { try { return fs.readFileSync(snapFile(taskId), 'utf8'); } catch (_) { return null; } }
function dropSnapshot(taskId) { try { fs.unlinkSync(snapFile(taskId)); } catch (_) { /* gone already */ } }

// ------------------------------------------------------------------ comparing two diffs
/** git diff text -> [{ file, hunks: [{ old, oldLen, lines: [' x', '+y', '-z'] }] }] */
function parsePatch(text) {
  const files = [];
  let f = null;
  let h = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      f = { file: m ? m[2] : '', hunks: [] };
      files.push(f);
      h = null;
      continue;
    }
    if (!f) continue;
    const at = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (at) { h = { old: +at[1], oldLen: at[2] === undefined ? 1 : +at[2], lines: [] }; f.hunks.push(h); continue; }
    if (!h) { const m = /^\+\+\+ b\/(.+)$/.exec(line); if (m) f.file = m[1]; continue; }
    if (/^[ +-]/.test(line)) h.lines.push(line);
  }
  return files.filter((x) => x.file);
}

// a changed line as compared: trimmed text; lines like "}" or "" say nothing about the change
const keyOf = (line) => line.slice(1).trim();
const counts = (line) => keyOf(line).length > 2;
const changed = (h, sign) => h.lines.filter((l) => l[0] === sign && counts(l)).map(keyOf);

/** Distance in old-file lines between two hunks (0 = they overlap). */
function distance(a, b) {
  const a1 = a.old + Math.max(a.oldLen, 1); const b1 = b.old + Math.max(b.oldLen, 1);
  return Math.max(0, Math.max(a.old, b.old) - Math.min(a1, b1));
}

/** At most HUNK_LINES lines of a hunk, around its first line that matters. */
function clip(h, focus) {
  let i = Math.max(0, h.lines.findIndex(focus));
  if (h.lines.length <= HUNK_LINES) return h.lines.join('\n');
  i = Math.max(0, Math.min(i - 5, h.lines.length - HUNK_LINES));
  return h.lines.slice(i, i + HUNK_LINES).join('\n');
}

/**
 * First reviewed diff vs committed diff -> { bad: [{ file, before, after }], good: [{ file, code }] }.
 * after null = the user had it removed.
 */
function compare(firstPatch, finalPatch) {
  const fin = new Map(parsePatch(finalPatch).map((f) => [f.file, f]));
  const bad = [];
  const good = [];
  for (const rf of parsePatch(firstPatch)) {
    const ff = fin.get(rf.file);
    const finAdded = new Set(ff ? ff.hunks.flatMap((x) => changed(x, '+')) : []);
    const finRemoved = new Set(ff ? ff.hunks.flatMap((x) => changed(x, '-')) : []);
    const firstAdded = new Set(rf.hunks.flatMap((x) => changed(x, '+')));
    // committed hunks with lines the first version did not have: where the corrections are
    const fixes = ff ? ff.hunks.filter((x) => changed(x, '+').some((k) => !firstAdded.has(k))) : [];
    for (const h of rf.hunks) {
      const added = changed(h, '+');
      const removed = changed(h, '-');
      const gone = new Set([...added.filter((k) => !finAdded.has(k)), ...removed.filter((k) => !finRemoved.has(k))]);
      if (!gone.size) {
        if (added.length >= 3) good.push({ file: rf.file, code: clip(h, (l) => l[0] === '+'), size: added.length });
        continue;
      }
      const near = fixes.slice().sort((a, b) => distance(a, h) - distance(b, h))[0];
      const after = near && distance(near, h) <= 40 ? clip(near, (l) => l[0] === '+' && !firstAdded.has(keyOf(l))) : null;
      bad.push({ file: rf.file, before: clip(h, (l) => (l[0] === '+' || l[0] === '-') && gone.has(keyOf(l))), after });
    }
  }
  good.sort((a, b) => b.size - a.size);
  return { bad: bad.slice(0, PER_TASK.bad), good: good.slice(0, PER_TASK.good).map(({ file: f, code }) => ({ file: f, code })) };
}

// ------------------------------------------------------------------ the examples
/** @returns {Array<{id, kind:'bad'|'good', scope, file, before?, after?, code?, task, taskNo, taskTitle, at}>} */
function list() {
  const d = store.readJson(file(), null);
  return d && Array.isArray(d.examples) ? d.examples : [];
}

function save(examples) {
  store.ensureDir(store.appHome());
  store.writeJson(file(), { version: 1, examples });
  store.touchEvents({ examples: examples.length });
}

const idOf = (e) => crypto.createHash('sha1').update([e.scope, e.file, e.before || '', e.after || '', e.code || ''].join('\0')).digest('hex').slice(0, 12);

/** Compare a committed task's first reviewed diff with its committed diff and keep the examples. */
function addFromTask({ scope, task, taskNo, taskTitle }, firstPatch, finalPatch) {
  const { bad, good } = compare(firstPatch, finalPatch);
  const at = new Date().toISOString();
  const made = [
    ...bad.map((x) => ({ kind: 'bad', scope, file: x.file, before: x.before, after: x.after })),
    ...good.map((x) => ({ kind: 'good', scope, file: x.file, code: x.code })),
  ].map((e) => Object.assign({ id: idOf(e) }, e, { task, taskNo, taskTitle, at }));
  const all = list();
  const have = new Set(all.map((e) => e.id));
  const fresh = made.filter((e) => !have.has(e.id));
  if (fresh.length) save([...all, ...fresh].slice(-MAX_EXAMPLES));
  return { added: fresh.length, bad: bad.length, good: good.length };
}

function remove(id) {
  const all = list();
  const left = all.filter((e) => e.id !== id);
  if (left.length === all.length) throw new Error(`예시를 찾을 수 없습니다: ${id}`);
  save(left);
  return { removed: id, total: left.length };
}

// ------------------------------------------------------------------ picking examples for a change
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const extOf = (p) => { const m = /\.([^./]+)$/.exec(p); return m ? m[1].toLowerCase() : ''; };

/**
 * Examples for the files (scope-relative, posix; a folder works too) an agent works on: same file, then same
 * folder, then inside the folder, then same extension; newest first. Without files: the newest of the scope.
 */
function select({ scope = null, files = [], bad: nBad = 4, good: nGood = 2, budget = 6000 } = {}) {
  const want = (files || []).map((f) => String(f).replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, ''));
  const score = (e) => {
    if (!want.length) return 1;
    let s = 0;
    for (const f of want) {
      if (e.file === f) s = Math.max(s, 4);
      else if (dirOf(e.file) === dirOf(f) && extOf(f)) s = Math.max(s, 3);
      else if (!f || e.file.startsWith(f + '/')) s = Math.max(s, 2);
      else if (extOf(f) && extOf(f) === extOf(e.file)) s = Math.max(s, 1);
    }
    return s;
  };
  const ranked = list().filter((e) => !scope || e.scope === scope).map((e) => ({ e, s: score(e) })).filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || String(b.e.at).localeCompare(String(a.e.at)));
  const out = { bad: [], good: [] };
  let used = 0;
  for (const { e } of ranked) {
    const size = (e.before || '').length + (e.after || '').length + (e.code || '').length;
    if (used + size > budget) continue;
    if (e.kind === 'bad' && out.bad.length < nBad) out.bad.push(e);
    else if (e.kind === 'good' && out.good.length < nGood) out.good.push(e);
    else continue;
    used += size;
  }
  return out;
}

const NOTE = 'Results of the user\'s earlier reviews in this project, for the files you work on. rejected: an agent\'s first '
  + 'version (before) that the user had changed into after (after null = the user had it removed) — write it like after. '
  + 'accepted: agent code the user committed unchanged. Follow the same conventions; they are examples, not code to copy.';

/** For MCP results (null when there is none). */
function forTool(sel) {
  if (!sel || (!sel.bad.length && !sel.good.length)) return null;
  return {
    note: NOTE,
    rejected: sel.bad.map((e) => ({ file: e.file, task: e.taskNo, before: e.before, after: e.after })),
    accepted: sel.good.map((e) => ({ file: e.file, task: e.taskNo, code: e.code })),
  };
}

/** For the built-in agent's prompt ('' when there is none). */
function forPrompt(sel) {
  if (!sel || (!sel.bad.length && !sel.good.length)) return '';
  const fence = (t) => '```diff\n' + t + '\n```';
  return [
    '## Examples from the user\'s earlier reviews',
    NOTE,
    ...sel.bad.map((e) => `### rejected: ${e.file} (#${e.taskNo})\nbefore:\n${fence(e.before)}\nafter:\n${e.after ? fence(e.after) : '(removed)'}`),
    ...sel.good.map((e) => `### accepted: ${e.file} (#${e.taskNo})\n${fence(e.code)}`),
  ].join('\n');
}

module.exports = { snapshot, hasSnapshot, pending, readSnapshot, dropSnapshot, parsePatch, compare, list, addFromTask, remove, select, forTool, forPrompt };
