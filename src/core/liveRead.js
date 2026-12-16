'use strict';
/**
 * 자동 반영: which files a task's worktree changes against its SVN base, without starting git when nothing changed.
 *
 * A sync (src/core/live.js) reads every task it looks at, and it runs after every edit of an agent, when the task
 * list changes and when the window gets focus. Each read was 4 git processes (rev-parse, merge-base, diff, ls-files),
 * changed or not: about 100 ms each here, some 35 ms of it inside spawn(), which blocks the extension host.
 *
 *  - the base commit follows from two refs (the task branch, svn-base): kept until the files holding them change
 *  - the file list follows from the worktree's files: kept while the process that watches the worktree (the window,
 *    src/ext/live.js: `watched`, `touched`) saw no change there and the index / HEAD / exclude file are the same.
 *    A process that does not watch (the MCP server) asks git every time.
 * Both are asked again after MAX_AGE whatever the stamps say (a watcher can miss events, a file system can have coarse
 * modification times).
 *
 * State is per process (module level): the window's watchers and its syncs meet here.
 */
const fs = require('fs');
const path = require('path');
const { decode } = require('./proc');

const MAX_AGE = 5 * 60 * 1000;
const statKey = (p) => { try { const s = fs.statSync(p); return `${s.mtimeMs}:${s.size}`; } catch (_) { return '-'; } };

const bases = new Map(); // task id -> { k, at, base }
const lists = new Map(); // task id -> { stamp, n, at, dir, list }
const watch = new Map(); // task id -> { n }  n: changes seen in the worktree so far
const moves = new Map(); // task id -> { k, at, files }

/** This process watches the task's worktree from now on (or stopped): what was read before does not count. */
function watched(taskId, on) {
  lists.delete(taskId);
  if (on) watch.set(taskId, { n: 0 }); else watch.delete(taskId);
}

/** Something changed in the task's worktree (a watcher event, a save): the next read asks git. */
function touched(taskId) {
  const w = watch.get(taskId);
  if (w) w.n++;
}

/** The commit the task's changes are counted from (merge base of its branch and the SVN base). */
async function baseOf(service, scope, task, BASE_REF) {
  const refs = service._refStamp(scope, ['refs/heads/' + task.branch, BASE_REF]);
  const k = refs ? `${refs}|${task.branch}|${task.baseCommit || ''}` : null;
  const hit = bases.get(task.id);
  if (k && hit && hit.k === k && Date.now() - hit.at < MAX_AGE) return hit.base;
  const at = Date.now();
  const { base } = await service._range(scope, task);
  if (k) bases.set(task.id, { k, at, base }); else bases.delete(task.id);
  return base;
}

/**
 * Files that changed in SVN since the task's base (the task is behind the SVN base). Asked once per change of the two
 * refs; a task on the newest base (its base is the commit the ref file names) starts no process even then.
 */
async function moved(service, scope, task, BASE_REF) {
  const refs = service._refStamp(scope, ['refs/heads/' + task.branch, BASE_REF]);
  const k = refs ? `${refs}|${task.branch}|${task.baseCommit || ''}` : null;
  const hit = moves.get(task.id);
  if (k && hit && hit.k === k && Date.now() - hit.at < MAX_AGE) return hit.files;
  const at = Date.now();
  const base = await baseOf(service, scope, task, BASE_REF);
  let files = null;
  try { if (fs.readFileSync(path.join(scope.gitDir, ...BASE_REF.split('/')), 'utf8').trim() === base) files = []; } catch (_) { /* a packed ref: git tells */ }
  if (!files) {
    const git = await service.git(scope);
    const r = await git.raw(['diff', '--name-only', '--no-renames', '-z', base, BASE_REF, '--']);
    if (r.code !== 0) { moves.delete(task.id); return []; }
    files = decode(r.stdout).split('\0').filter(Boolean);
  }
  if (k) moves.set(task.id, { k, at, files }); else moves.delete(task.id);
  return files;
}

/**
 * [[rel, 'M'|'A'|'D']] of what the worktree changes against its SVN base as the files are on disk now (uncommitted
 * edits and untracked files included, ignored ones and build outputs not). null: git could not tell.
 * @param {string} gd the worktree's git directory (service._wtGitDir)
 */
async function list(service, scope, task, gd, BASE_REF) {
  const base = await baseOf(service, scope, task, BASE_REF);
  const w = watch.get(task.id);
  // what git diff / ls-files compare the files with, besides the files themselves (the watcher tells about those)
  const stamp = w ? [base, statKey(path.join(gd, 'index')), statKey(path.join(gd, 'HEAD')), statKey(path.join(scope.gitDir, 'info', 'exclude'))].join('|') : null;
  const hit = lists.get(task.id);
  if (stamp && hit && hit.stamp === stamp && hit.n === w.n && hit.dir === task.workPath && Date.now() - hit.at < MAX_AGE) return hit.list;
  const n = w ? w.n : 0; // a change seen while git runs: this read is old already
  const at = Date.now();
  const git = await service.git(scope);
  // GIT_OPTIONAL_LOCKS=0: must not take index.lock to save the refreshed index (a `git add` of the agent would fail)
  const o = { cwd: task.workPath, env: { GIT_OPTIONAL_LOCKS: '0' } };
  const [d, u] = await Promise.all([
    git.raw(['diff', '--name-status', '--no-renames', '-z', base, '--'], o),
    git.raw(['ls-files', '--others', '--exclude-standard', '-z'], o),
  ]);
  if (d.code !== 0 || u.code !== 0) { lists.delete(task.id); return null; }
  const isOut = service._buildOutputMatcher(scope);
  const out = new Map();
  const parts = decode(d.stdout).split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const st = parts[i];
    const rel = parts[i + 1];
    if (!st || !rel || isOut(rel)) continue;
    out.set(rel, st[0] === 'A' ? 'A' : st[0] === 'D' ? 'D' : 'M');
  }
  for (const rel of decode(u.stdout).split('\0').filter(Boolean)) if (!isOut(rel)) out.set(rel, 'A');
  const res = [...out];
  if (stamp) lists.set(task.id, { stamp, n, at, dir: task.workPath, list: res }); else lists.delete(task.id);
  return res;
}

module.exports = { list, baseOf, moved, watched, touched, MAX_AGE };
