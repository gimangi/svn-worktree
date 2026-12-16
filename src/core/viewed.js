'use strict';
/**
 * What the user has looked at in a task's diff: the change blocks read in the diff, per changed file "확인됨" (ok)
 * or "보류" (hold, with an optional note), and the file looked at last. Kept in tasks/<id>.viewed.json (purge
 * removes it with the task's other files).
 *
 * Blocks are the unit: a block read in the diff is remembered by its content (service.changeLines ids), so it stays
 * read while other parts of the file change, and counts as not read again once its own lines change. A file whose
 * blocks are all read becomes "확인됨" by itself (src/ext/viewed.js); the mark can also be set and taken off by hand.
 * A block is 확인 (read), 보류 (held for another look) or neither, set by hand in the diff too (setBlocks). A held
 * block makes its file 보류; taking a file's 확인 off makes its blocks unread again, so the diff shows what the
 * file shows.
 *
 * A mark remembers the file's blobs ("<base blob>:<task blob>", Git.rawStatus) and the task tip of that moment.
 * When either blob differs later (a new commit changed the file, a rebase brought another SVN base of it) the
 * mark no longer holds: the file counts as "변경됨", and what changed since can be shown (tip ↔ now).
 * A hold stays until the user lifts it. (entry.x: a mark taken off by hand before 0.5.24, which kept the blocks read;
 * the diff turns it into unread blocks.)
 *
 * A 확인 set by hand covers every block the file has: the diff writes them as read when it next shows the file, once
 * (entry.h.m = the mark's time). A block that comes after that is not covered: the diff shows the worktree file, so
 * an edit of the agent appears there before its commit, while the file still counts as 확인됨.
 *
 * How far the review got is one number: the share of the changed lines that are read (summary().n.pct). A block
 * weighs its removed + added lines, so reading a block takes that many lines off what is left; a file 확인됨 counts
 * with all its lines. The line counts of a file's blocks are kept with them (entry.h.l = [read, all]) and hold while
 * the file is the same; recount() writes them again for a file that changed since.
 *
 * `sum` keeps the last counts for the task tree, which does not read the changed files.
 */
const path = require('path');
const store = require('./store');

const fileOf = (scope, id) => path.join(scope.home, 'tasks', id + '.viewed.json');

/** Files a reviewer rarely reads line by line (designer, resources, lock files …): grouped at the end. */
const LOW_DEFAULT = ['**/*.designer.cs', '**/*.designer.vb', '**/*.g.cs', '**/*.g.i.cs', '**/*.resx', '**/*.edmx', '**/*.edmx.diagram',
  '**/Service References/**/Reference.cs', '**/*.min.js', '**/*.min.css', '**/*.map', '**/package-lock.json', '**/yarn.lock', '**/pnpm-lock.yaml'];

/** "**" any folders, "*" within a name, "?" one character; case-insensitive, "/" separators. */
function globRe(g) {
  let re = '';
  const s = String(g).replace(/\\/g, '/');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*' && s[i + 1] === '*') { i++; if (s[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
const reCache = new Map();
function lowMatcher(patterns) {
  const k = JSON.stringify(patterns || LOW_DEFAULT);
  if (!reCache.has(k)) reCache.set(k, (patterns || LOW_DEFAULT).map(globRe));
  const res = reCache.get(k);
  return (p) => res.some((r) => r.test(p));
}

/** Why a file is low priority: 'generated' (matches a pattern), 'whitespace' (only spacing changed), else null. */
function lowWhy(f, isLow) {
  if (isLow && isLow(f.path)) return 'generated';
  if (f.ws) return 'whitespace';
  return null;
}

/** Lines of a change block: what it weighs in the share read. */
const linesOf = (h) => Math.max(1, (h.oldLen || 0) + (h.newLen || 0));
/** `all` of seeBlocks / setBlocks: the blocks the diff has now (service.changeLines), or only their ids. */
const idsOf = (all) => all.map((h) => (typeof h === 'string' ? h : h.id));
/** [lines read, lines of all blocks] for the read ids `s`; null when `all` has ids only (no line counts). */
function weigh(all, s) {
  if (all.some((h) => typeof h === 'string')) return null;
  let read = 0;
  let total = 0;
  for (const h of all) { const w = linesOf(h); total += w; if (s.has(h.id)) read += w; }
  return [read, total];
}
/** entry.h as the diff writes it. */
function blockEntry(f, all, s, p, m) {
  const h = { k: f.blobs || null, s: [...s], t: all.length };
  const l = weigh(all, s);
  if (l) h.l = l;
  if (p.length) h.p = p;
  if (m) h.m = m;
  return h;
}

function load(scope, id, cached) {
  const d = cached ? store.readJsonCached(fileOf(scope, id), null) : store.readJson(fileOf(scope, id), null);
  return { files: (d && typeof d.files === 'object' && d.files) || {}, last: (d && d.last) || null, sum: (d && d.sum) || null };
}

/** The marks of task `id` of `scope` without resolving it (the task tree, a row per task). */
const readOf = (scope, id) => load(scope, id, true);

/** The marks of a task (cheap: one stat while the file is unchanged). */
function read(service, ref) {
  const { scope, task } = service.resolveTask(ref);
  return load(scope, task.id, true);
}

/**
 * State of each changed file and the counts. state: todo | ok | changed (변경됨) | hold.
 * by[path]: { state, since (tip of the mark when changed after it), note, low ('generated' | 'whitespace' | null),
 * blocks ({ seen, total } while valid), lines ({ read, total }) }. opts.isLow: lowMatcher(patterns).
 * n.pct: the share of the changed lines read, 100 only when every file is 확인됨. A file rarely read (low) weighs
 * one line, so generated files do not drown the rest; so does a file without lines (binary, renamed only).
 */
function summary(files, data, { isLow = lowMatcher() } = {}) {
  const by = {};
  const n = { total: files.length, ok: 0, hold: 0, changed: 0, todo: 0, low: 0 };
  let linesAll = 0;
  let linesRead = 0;
  for (const f of files) {
    const e = data.files[f.path] || {};
    const moved = !!(e.k && f.blobs && e.k !== f.blobs);
    const held = (e.h && e.h.p) || [];
    let state = 'todo';
    if (e.s === 'hold' || held.length) state = 'hold';
    else if (e.s === 'ok') state = moved ? 'changed' : 'ok';
    n[state] += 1;
    const low = lowWhy(f, isLow);
    if (low) n.low += 1;
    // the counts as the diff last wrote them: valid while the file is the same (ids with "," are from 0.5.16: line positions)
    const h = e.h && e.h.k && e.h.k === f.blobs && e.h.t ? { seen: Math.min(e.h.t, (e.h.s || []).filter((k) => !String(k).includes(',')).length), total: e.h.t } : null;
    let total = Math.max(1, (f.add || 0) + (f.del || 0));
    let read = 0;
    if (h && Array.isArray(e.h.l)) { total = Math.max(1, e.h.l[1]); read = e.h.l[0]; } else if (h) read = Math.round((total * h.seen) / h.total); // blocks written before line counts were kept
    read = state === 'ok' ? total : Math.min(read, total);
    by[f.path] = { state, since: moved && e.tip ? e.tip : null, note: e.s === 'hold' && e.n ? e.n : null, low, blocks: h, held: held.length, lines: { read, total } };
    linesAll += low ? 1 : total;
    linesRead += low ? (state === 'ok' ? 1 : 0) : read;
  }
  n.left = n.total - n.ok;
  n.pct = !n.total ? 0 : n.ok === n.total ? 100 : Math.min(99, Math.floor((linesRead * 100) / linesAll));
  return { by, n, last: data.last };
}

/** Change the entries of some files; `fn(entry, file)` edits one in place. Empty entries are dropped. */
function edit(service, ref, files, fn) {
  const { scope, task } = service.resolveTask(ref);
  const d = load(scope, task.id, false);
  for (const f of files) {
    const e = d.files[f.path] || {};
    fn(e, f);
    if (Object.keys(e).length) d.files[f.path] = e; else delete d.files[f.path];
  }
  store.writeJson(fileOf(scope, task.id), d);
}

/**
 * Mark files (entries of taskInfo().files) ok / hold (note: why it was held), or drop their mark (state null).
 * 확인 by hand lifts the holds of its blocks. Dropping a 확인: its blocks are not read any more. Dropping a hold
 * (the file's or its blocks'): the blocks held are neither.
 * opts.blocks: the mark follows from the blocks (all read in the diff), so there is nothing left for it to cover.
 */
function mark(service, ref, files, state, tip, note = null, { blocks = false } = {}) {
  const at = new Date().toISOString();
  edit(service, ref, files, (e, f) => {
    const was = e.s;
    delete e.s; delete e.k; delete e.tip; delete e.at; delete e.n; delete e.x;
    if (e.h && state !== 'hold') {
      delete e.h.p;
      if (!state && was === 'ok') { e.h.s = []; if (Array.isArray(e.h.l)) e.h.l = [0, e.h.l[1]]; }
    }
    if (!state) return;
    Object.assign(e, { s: state, k: f.blobs || null, tip: tip || null, at });
    if (state === 'hold' && note) e.n = String(note).slice(0, 500);
    if (e.h) { if (state === 'ok' && blocks) e.h.m = at; else delete e.h.m; }
  });
}

/** Has the diff written the blocks a file's 확인 covers (or did the mark follow from them)? See the top of the file. */
function covered(data, f) {
  const e = data.files[f.path];
  return !!(e && e.s === 'ok' && e.at && e.h && e.h.m === e.at);
}

/**
 * Blocks set by hand in the diff: 'ok' (확인), 'hold' (보류) or null (neither: 확인 취소, 보류 풀기). `all`: ids of
 * every block the diff has now (service.changeLines: the blocks, or only their ids); ids not in it are dropped. A file 확인됨 loses its mark when
 * one of its blocks is no longer 확인 (as does a mark taken off before 0.5.24, entry.x). Returns { seen, held } ids.
 */
function setBlocks(service, ref, f, ids, state, all) {
  const now = new Set(idsOf(all));
  let out = null;
  edit(service, ref, [f], (e) => {
    const h = e.h || {};
    const s = new Set((h.s || []).filter((k) => now.has(k)));
    const p = new Set((h.p || []).filter((k) => now.has(k)));
    for (const k of ids) {
      if (!now.has(k)) continue;
      s.delete(k); p.delete(k);
      if (state === 'ok') s.add(k);
      else if (state === 'hold') p.add(k);
    }
    e.h = blockEntry(f, all, s, [...p], h.m);
    if (state !== 'ok' && e.s === 'ok') { delete e.s; delete e.k; delete e.tip; delete e.at; delete e.h.m; }
    delete e.x;
    out = { seen: [...s], held: [...p] };
  });
  return out;
}

/**
 * Blocks of a file read in the diff. `ids`: blocks read now, `all`: every block the diff has now
 * (service.changeLines: the blocks, or only their ids). Blocks read before stay while the diff still has them. Returns the read count.
 * opts.cover: these are the blocks the file's 확인 covers (covered()).
 */
function seeBlocks(service, ref, f, ids, all, { cover = false } = {}) {
  let seen = 0;
  const now = new Set(idsOf(all));
  edit(service, ref, [f], (e) => {
    const p = ((e.h && e.h.p) || []).filter((k) => now.has(k));
    const held = new Set(p);
    const s = new Set(((e.h && e.h.s) || []).filter((k) => now.has(k)));
    for (const k of ids) if (now.has(k) && !held.has(k)) s.add(k); // a held block is not read by being on screen
    const m = cover ? e.at : e.h && e.h.m;
    e.h = blockEntry(f, all, s, p, m);
    seen = s.size;
  });
  return seen;
}

/** Blocks were read in this file, and their line counts are of another version of it (or were never kept: 0.5.31 and older). */
function stale(data, f) {
  const e = data.files[f.path];
  if (!e || !e.h || !f.blobs || f.binary) return false;
  if (!((e.h.s && e.h.s.length) || (e.h.p && e.h.p.length))) return false;
  if (e.s === 'ok' && e.k === f.blobs) return false; // 확인됨 as it is: all its lines count
  return e.h.k !== f.blobs || !Array.isArray(e.h.l);
}

/**
 * The blocks read in files that changed since (a commit of the agent, a rebase) counted for the files as they are
 * now: a block still there stays read, so the share read drops only by the lines of the blocks that changed, also
 * for files whose diff is not opened again. One service.changeLines per such file, once per change (it is not stale
 * after that). Returns true when something was written.
 */
async function recount(service, ref, files, { max = 60 } = {}) {
  const data = read(service, ref);
  const list = files.filter((f) => stale(data, f)).slice(0, max);
  let did = false;
  let i = 0;
  const work = async () => {
    while (i < list.length) {
      const f = list[i++];
      let hunks;
      try { hunks = await service.changeLines(ref, f.path, f.from); } catch (_) { continue; }
      seeBlocks(service, ref, f, [], hunks);
      did = true;
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return did;
}

/** Ids of the blocks read in a file, of the blocks it has now (`all`). */
function seenBlocks(data, f, all) {
  const e = data.files[f.path];
  const now = new Set(all);
  return ((e && e.h && e.h.s) || []).filter((k) => now.has(k));
}

/** Ids of the blocks held in a file, of the blocks it has now (`all`). */
function heldBlocks(data, f, all) {
  const e = data.files[f.path];
  const now = new Set(all);
  return ((e && e.h && e.h.p) || []).filter((k) => now.has(k));
}

/**
 * Blocks of a file still to look at (Alt+Shift+↓ / Alt+Shift+↑): not read, or held. In a file 확인됨 only blocks that
 * came after its mark (covered()). `hunks`: service.changeLines, `state`: the file's summary state.
 */
function openBlocks(data, f, hunks, state) {
  if (state === 'ok' && !covered(data, f)) return [];
  const ids = hunks.map((h) => h.id);
  const seen = new Set(seenBlocks(data, f, ids));
  const held = new Set(heldBlocks(data, f, ids));
  return hunks.filter((h) => held.has(h.id) || !seen.has(h.id));
}

/** path -> "75-77, 145": lines (task side) of the held blocks of each file (service.changeLines). */
async function heldLines(service, ref, files) {
  const data = read(service, ref);
  const out = {};
  for (const f of files) {
    const e = data.files[f.path];
    if (!e || !e.h || !e.h.p || !e.h.p.length) continue;
    let hunks = [];
    try { hunks = await service.changeLines(ref, f.path, f.from); } catch (_) { continue; }
    const ids = new Set(heldBlocks(data, f, hunks.map((h) => h.id)));
    const at = hunks.filter((h) => ids.has(h.id)).map((h) => { const y = h.new + Math.max(1, h.newLen) - 1; return y === h.new ? `${h.new}` : `${h.new}-${y}`; });
    if (at.length) out[f.path] = at.join(', ');
  }
  return out;
}

/** A mark taken off by hand before 0.5.24 (its blocks stayed read): the diff makes them unread. */
const unmarkedBefore = (data, f) => { const e = data.files[f.path]; return !!(e && e.x && e.x === f.blobs && !e.s); };

/** May reading every block mark this file by itself? Not a held file (or one with a held block), not one marked already. */
function autoMark(data, f) {
  const e = data.files[f.path] || {};
  if (e.s === 'hold' || (e.h && e.h.p && e.h.p.length)) return false;
  if (e.s === 'ok' && (!e.k || !f.blobs || e.k === f.blobs)) return false; // marked already
  return !(e.x && e.x === f.blobs);
}

/** The file of the diff the user looked at last (shown in the review list). */
function setLast(service, ref, rel) {
  const { scope, task } = service.resolveTask(ref);
  const d = load(scope, task.id, true);
  if (d.last === rel) return false;
  d.last = rel;
  store.writeJson(fileOf(scope, task.id), d);
  return true;
}

/** Keep the counts for the task tree (written only when they changed). Returns true when they did. sum.pct: the share read. */
function remember(service, ref, n) {
  const { scope, task } = service.resolveTask(ref);
  const d = load(scope, task.id, true);
  const s = { ok: n.ok, hold: n.hold, changed: n.changed, total: n.total, pct: n.pct };
  if (d.sum && ['ok', 'hold', 'changed', 'total', 'pct'].every((k) => d.sum[k] === s[k])) return false;
  if (!d.sum && !Object.keys(d.files).length) return false; // never used on this task: nothing to show
  d.sum = s;
  store.writeJson(fileOf(scope, task.id), d);
  return true;
}

/** Has the user marked anything in this task (a mark or hold of a file or a block)? */
const used = (data) => Object.values(data.files).some((e) => e.s || (e.h && e.h.p && e.h.p.length));

/**
 * Index of the next file to look at after `from` (wrapping): not ok and not on hold; low priority files only when
 * no other one is left. -1 = none left.
 */
function nextOpen(files, sum, from) {
  const n = files.length;
  for (const low of [false, true]) {
    for (let d = 1; d <= n; d++) {
      const i = (from + d) % n;
      const s = sum.by[files[i].path];
      if (s && (s.state === 'todo' || s.state === 'changed') && !!s.low === low) return i;
    }
  }
  return -1;
}

module.exports = { read, readOf, summary, mark, covered, setBlocks, seeBlocks, recount, seenBlocks, heldBlocks, heldLines, openBlocks, unmarkedBefore, autoMark, setLast, remember, used, nextOpen, lowMatcher, LOW_DEFAULT };
