'use strict';
/**
 * What the user has looked at in a task's diff: the change blocks read in the diff, per changed file "확인함" (ok)
 * or "보류" (hold, with an optional note), and the file looked at last. Kept in tasks/<id>.viewed.json (purge
 * removes it with the task's other files).
 *
 * Blocks are the unit: a block read in the diff is remembered by its content (service.changeLines ids), so it stays
 * read while other parts of the file change, and counts as not read again once its own lines change. A file whose
 * blocks are all read becomes "확인함" by itself (src/ext/viewed.js); the mark can also be set and taken off by hand.
 *
 * A mark remembers the file's blobs ("<base blob>:<task blob>", Git.rawStatus) and the task tip of that moment.
 * When either blob differs later (a new commit changed the file, a rebase brought another SVN base of it) the
 * mark no longer holds: the file counts as "확인 후 바뀜", and what changed since can be shown (tip ↔ now).
 * A hold stays until the user lifts it. A mark taken off by hand is not set again by itself for the same blobs
 * (entry.x).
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
 * State of each changed file and the counts. state: todo | ok | changed (확인 후 바뀜) | hold.
 * by[path]: { state, since (tip of the mark when changed after it), note, low ('generated' | 'whitespace' | null),
 * blocks ({ seen, total } while valid) }. opts.isLow: lowMatcher(patterns).
 */
function summary(files, data, { isLow = lowMatcher() } = {}) {
  const by = {};
  const n = { total: files.length, ok: 0, hold: 0, changed: 0, todo: 0, low: 0 };
  for (const f of files) {
    const e = data.files[f.path] || {};
    const moved = !!(e.k && f.blobs && e.k !== f.blobs);
    let state = 'todo';
    if (e.s === 'hold') state = 'hold';
    else if (e.s === 'ok') state = moved ? 'changed' : 'ok';
    n[state] += 1;
    const low = lowWhy(f, isLow);
    if (low) n.low += 1;
    // the counts as the diff last wrote them: valid while the file is the same (ids with "," are from 0.5.16: line positions)
    const h = e.h && e.h.k && e.h.k === f.blobs && e.h.t ? { seen: Math.min(e.h.t, (e.h.s || []).filter((k) => !String(k).includes(',')).length), total: e.h.t } : null;
    by[f.path] = { state, since: moved && e.tip ? e.tip : null, note: e.s === 'hold' && e.n ? e.n : null, low, blocks: h };
  }
  n.left = n.total - n.ok;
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

/** Mark files (entries of taskInfo().files) ok / hold (note: why it was held), or drop their mark (state null). */
function mark(service, ref, files, state, tip, note = null) {
  const at = new Date().toISOString();
  edit(service, ref, files, (e, f) => {
    const was = e.s;
    delete e.s; delete e.k; delete e.tip; delete e.at; delete e.n; delete e.x;
    // taken off by hand: reading its blocks does not mark this version of the file again
    if (!state) { if (was === 'ok' && f.blobs) e.x = f.blobs; return; }
    Object.assign(e, { s: state, k: f.blobs || null, tip: tip || null, at });
    if (state === 'hold' && note) e.n = String(note).slice(0, 500);
  });
}

/**
 * Blocks of a file read in the diff. `ids`: blocks read now, `all`: ids of every block the diff has now
 * (service.changeLines). Blocks read before stay while the diff still has them. Returns the read count.
 */
function seeBlocks(service, ref, f, ids, all) {
  let seen = 0;
  const now = new Set(all);
  edit(service, ref, [f], (e) => {
    const s = new Set(((e.h && e.h.s) || []).filter((k) => now.has(k)));
    for (const k of ids) if (now.has(k)) s.add(k);
    e.h = { k: f.blobs || null, s: [...s], t: all.length };
    seen = s.size;
  });
  return seen;
}

/** Ids of the blocks read in a file, of the blocks it has now (`all`). */
function seenBlocks(data, f, all) {
  const e = data.files[f.path];
  const now = new Set(all);
  return ((e && e.h && e.h.s) || []).filter((k) => now.has(k));
}

/** May reading every block mark this file by itself? Not a held file, not one whose mark the user took off. */
function autoMark(data, f) {
  const e = data.files[f.path] || {};
  if (e.s === 'hold') return false;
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

/** Keep the counts for the task tree (written only when they changed). Returns true when they did. */
function remember(service, ref, n) {
  const { scope, task } = service.resolveTask(ref);
  const d = load(scope, task.id, true);
  const s = { ok: n.ok, hold: n.hold, changed: n.changed, total: n.total };
  if (d.sum && ['ok', 'hold', 'changed', 'total'].every((k) => d.sum[k] === s[k])) return false;
  if (!d.sum && !Object.keys(d.files).length) return false; // never used on this task: nothing to show
  d.sum = s;
  store.writeJson(fileOf(scope, task.id), d);
  return true;
}

/** Has the user marked anything in this task (a mark or hold, now or before)? */
const used = (data) => Object.values(data.files).some((e) => e.s);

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

module.exports = { read, readOf, summary, mark, seeBlocks, seenBlocks, autoMark, setLast, remember, used, nextOpen, lowMatcher, LOW_DEFAULT };
