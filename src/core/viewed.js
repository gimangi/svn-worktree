'use strict';
/**
 * What the user has looked at in a task's diff: per changed file "확인함" (ok) or "보류" (hold, with an optional
 * note), the change blocks seen in the diff, and the file looked at last. Kept in tasks/<id>.viewed.json (purge
 * removes it with the task's other files).
 *
 * A mark remembers the file's blobs ("<base blob>:<task blob>", Git.rawStatus) and the task tip of that moment.
 * When either blob differs later (a new commit changed the file, a rebase brought another SVN base of it) the
 * mark no longer holds: the file counts as "확인 후 바뀜", and what changed since can be shown (tip ↔ now).
 * A hold stays until the user lifts it. Blocks seen count only while the blobs are the same.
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
    const h = e.h && e.h.k && e.h.k === f.blobs && e.h.t ? { seen: Math.min(e.h.t, (e.h.s || []).length), total: e.h.t } : null;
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
    delete e.s; delete e.k; delete e.tip; delete e.at; delete e.n;
    if (!state) return;
    Object.assign(e, { s: state, k: f.blobs || null, tip: tip || null, at });
    if (state === 'hold' && note) e.n = String(note).slice(0, 500);
  });
}

/**
 * Blocks of a file seen in the diff (keys of service.changeLines hunks). `total`: blocks the diff has now.
 * Returns the seen count. Keys of other blobs (the file changed) are dropped first.
 */
function seeBlocks(service, ref, f, keys, total) {
  let seen = 0;
  edit(service, ref, [f], (e) => {
    const h = e.h && e.h.k === f.blobs ? e.h : { k: f.blobs || null, s: [] };
    for (const k of keys) if (!h.s.includes(k)) h.s.push(k);
    if (h.s.length > 2000) h.s = h.s.slice(-2000);
    h.t = total;
    e.h = h;
    seen = h.s.length;
  });
  return seen;
}

/** Keys of the blocks seen in a file (empty when the file changed since). */
function seenBlocks(data, f) {
  const e = data.files[f.path];
  return e && e.h && e.h.k === f.blobs ? e.h.s || [] : [];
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

module.exports = { read, readOf, summary, mark, seeBlocks, seenBlocks, setLast, remember, used, nextOpen, lowMatcher, LOW_DEFAULT };
