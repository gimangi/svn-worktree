'use strict';
/**
 * 자동 반영 (live): what an agent changes in a task's worktree goes straight onto the SVN working copy as plain local
 * changes, for every active task at once. A task that changes a file another live task already has there (or a file
 * the user changed locally) stays out, and only then does the user switch: `switchTo` takes out the live tasks it
 * collides with and puts it in. Uncommitted worktree edits go along (the working copy follows the worktree as it is).
 *
 * Record: <scope home>/live.json
 *   tasks: { <id>: { no, since, put, files: { <rel>: { op: 'M'|'A'|'D', hash } }, dirs: [<rel>], held: [<rel>] } }   hash: what was written
 *          put: when the user last put it in (switchTo)
 *          chk: { wc, off } the last look at svn for reverted files: wc.db then (wcStamp) and the live files that were
 *               not what was written; while both are the same, svn is not asked again
 *          held: files the user reverted in the working copy (svn revert): not put again until 로컬에 반영 (switchTo)
 *   out:   { <id>: { no, with: [<id>|'local'], files: [<rel>], by: 'conflict'|'switched'|'user', at } }
 *   notified: { <signature>: at }   one notice per collision, whichever window syncs first
 *
 * 로컬 반영 / 커밋 준비 (the commit marker) pause it: they set the live files aside and put them back as they were.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const { decode } = require('./proc');

const CHANGED = ['modified', 'added', 'deleted', 'replaced', 'conflicted', 'missing', 'merged', 'unversioned', 'obstructed', 'incomplete'];
const key = (p) => path.resolve(p).toLowerCase();
const hash = (b) => (b === null ? null : crypto.createHash('sha1').update(b).digest('hex'));
const readOrNull = (p) => { try { return fs.readFileSync(p); } catch (_) { return null; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } };
const now = () => new Date().toISOString();

function createLive(service) {
  const s = service;
  const { relPosix, fromPosix, BASE_REF } = require('./service');
  const file = (scope) => path.join(scope.home, 'live.json');
  const read = (scope) => {
    const r = store.readJson(file(scope), null) || {};
    return { tasks: r.tasks || {}, out: r.out || {}, notified: r.notified || {} };
  };
  const write = (scope, rec) => {
    const day = Date.now() - 24 * 3600 * 1000;
    for (const [k, at] of Object.entries(rec.notified)) if (Date.parse(at) < day) delete rec.notified[k];
    if (!Object.keys(rec.tasks).length && !Object.keys(rec.out).length && !Object.keys(rec.notified).length) fs.rmSync(file(scope), { force: true });
    else store.writeJson(file(scope), rec);
  };

  /**
   * What the task's worktree changes against its SVN base, as the files are on disk now (uncommitted edits and
   * untracked files included, ignored ones and build outputs not). null: the worktree cannot be read now (rebase).
   */
  async function desired(scope, task) {
    if (!task.workPath || !fs.existsSync(task.workPath)) return null;
    const gd = s._wtGitDir(task.workPath);
    if (!gd || ['rebase-merge', 'rebase-apply', 'MERGE_HEAD'].some((f) => fs.existsSync(path.join(gd, f)))) return null;
    const git = await s.git(scope);
    const { base } = await s._range(scope, task);
    const o = { cwd: task.workPath, env: { GIT_OPTIONAL_LOCKS: '0' } };
    const [d, u] = await Promise.all([
      git.raw(['diff', '--name-status', '--no-renames', '-z', base, '--'], o),
      git.raw(['ls-files', '--others', '--exclude-standard', '-z'], o),
    ]);
    if (d.code !== 0 || u.code !== 0) return null;
    const isOut = s._buildOutputMatcher(scope);
    const out = new Map();
    const parts = decode(d.stdout).split('\0');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const st = parts[i];
      const rel = parts[i + 1];
      if (!st || !rel || isOut(rel)) continue;
      out.set(rel, { op: st[0] === 'A' ? 'A' : st[0] === 'D' ? 'D' : 'M', src: path.join(task.workPath, ...rel.split('/')) });
    }
    for (const rel of decode(u.stdout).split('\0').filter(Boolean)) {
      if (!isOut(rel)) out.set(rel, { op: 'A', src: path.join(task.workPath, ...rel.split('/')) });
    }
    // a worktree file that cannot be read (being written): left as it is this time
    for (const [rel, e] of out) {
      if (e.op === 'D') continue;
      e.buf = readOrNull(e.src);
      if (e.buf === null) out.delete(rel);
    }
    return out;
  }

  /**
   * Changes whenever svn writes to the working copy (revert, add, delete, commit, update…): .svn/wc.db. null: not found.
   * What svn would say about a file can only change when this or the file itself does, so svn status is not started
   * again while both are the same (a process costs ~100 ms here, and a sync runs after every edit of an agent).
   */
  function wcStamp(scope) {
    try { const st = fs.statSync(path.join(scope.wcRoot || scope.svnPath, '.svn', 'wc.db')); return `${st.mtimeMs}:${st.size}`; } catch (_) { return null; }
  }
  const fileStamp = (abs) => { try { const st = fs.statSync(abs); return `${st.mtimeMs}:${st.size}`; } catch (_) { return '-'; } };

  /**
   * svn status of these working-copy files, by key (a file not listed is unchanged).
   * `verbose`: unchanged files are listed too ('normal'); not listed = not versioned (not there, or in an unversioned folder).
   */
  async function statusOf(svn, abs, { verbose = false } = {}) {
    const m = new Map();
    if (!abs.length) return m;
    const xmlish = await svn.withTargets(['status', '--xml', '--ignore-externals', '--depth', 'empty', ...(verbose ? ['-v'] : [])], abs, { okCodes: [1] });
    for (const e of parseStatus(xmlish)) m.set(key(e.path), e);
    return m;
  }
  function parseStatus(xml) {
    const out = [];
    const re = /<entry\s+path="([^"]*)"\s*>([\s\S]*?)<\/entry>/g;
    let m;
    while ((m = re.exec(xml))) {
      const a = /<wc-status\s[^>]*?item="([^"]*)"/.exec(m[2]);
      const p = m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
      out.push({ path: path.normalize(p), item: a ? a[1] : 'none' });
    }
    return out;
  }

  /** Copies of live files the user edited in the working copy, for the 보관본 list (one set per sync). */
  function savedSet(scope, task) {
    let dir = null;
    const files = [];
    return {
      add(rel, abs) {
        const b = readOrNull(abs);
        if (b === null) return;
        if (!dir) dir = store.ensureDir(path.join(scope.home, 'stash', `${now().replace(/[:.]/g, '-')}-${task.id}`));
        const copy = path.join('edited-during-test', ...rel.split('/'));
        store.ensureDir(path.dirname(path.join(dir, copy)));
        fs.writeFileSync(path.join(dir, copy), b);
        files.push({ path: rel, item: 'modified', copy, edited: true });
      },
      done() {
        if (dir) store.writeJson(path.join(dir, 'manifest.json'), { kind: 'live', at: now(), endedAt: now(), task: { id: task.id, no: task.no, title: task.title }, svnPath: scope.svnPath, files });
        return dir;
      },
    };
  }

  /**
   * Take a task's live files back out of the working copy: each goes back to its SVN BASE, unless it is not what was
   * put there any more (the user edited it, or svn update merged into it): then a copy goes to the 보관본 list first.
   * Folders the task created go when nothing else is left in them.
   */
  async function takeOut(scope, svn, task, ent) {
    const root = scope.svnPath;
    const files = Object.entries(ent.files || {});
    const st = await statusOf(svn, files.map(([rel]) => fromPosix(root, rel)));
    const saved = savedSet(scope, task);
    const revert = [];
    const unlink = [];
    for (const [rel, f] of files) {
      const abs = fromPosix(root, rel);
      const e = st.get(key(abs));
      const item = e ? e.item : 'normal';
      const cur = readOrNull(abs);
      if (hash(cur) !== f.hash && cur !== null) saved.add(rel, abs);
      if (item === 'added') { revert.push(abs); unlink.push(abs); } else if (item === 'unversioned') { if (f.op === 'A') unlink.push(abs); } else if (CHANGED.includes(item)) revert.push(abs);
    }
    if (revert.length) await svn.withTargets(['revert', '--depth', 'empty'], revert, { okCodes: [1] });
    for (const p of unlink) { try { fs.unlinkSync(p); } catch (_) { /* gone */ } }
    await dropDirs(scope, svn, ent.dirs || []);
    return saved.done();
  }

  /** Folders a live task created: reverted and removed once no file is left in them (deepest first). */
  async function dropDirs(scope, svn, dirs) {
    const hasFile = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return false; }
      return ents.some((x) => (x.isDirectory() ? hasFile(path.join(d, x.name)) : true));
    };
    for (const rel of [...dirs].sort((a, b) => b.length - a.length)) {
      const abs = fromPosix(scope.svnPath, rel);
      if (!fs.existsSync(abs) || hasFile(abs)) continue;
      await svn.raw(['revert', '--depth', 'infinity', abs]);
      try { fs.rmSync(abs, { recursive: true, force: true }); } catch (_) { /* in use */ }
    }
  }

  /**
   * Put the task's desired files on the working copy (it collides with nothing). `prev`: its record so far.
   * A live file the user edited in the working copy is left alone (copied to 보관본 when the task takes it back).
   * A live file the user reverted there (svn revert: back at SVN BASE, an added file unversioned or gone) is held: left
   * as it is and not put again, until `reput` (로컬에 반영 of the task). svn is asked about the live files only when
   * it wrote to the working copy since the last look (`stamp`: wcStamp when the sync began) or other files differ
   * from what was written than then (prev.chk), or with `look` (asked for by the user).
   */
  async function putIn(scope, svn, task, want, prev, skip, { look = false, reput = false, stamp = null } = {}) {
    const root = scope.svnPath;
    const ent = { no: task.no, since: (prev && prev.since) || now(), files: {}, dirs: [...((prev && prev.dirs) || [])] };
    const had = (prev && prev.files) || {};
    const held = new Set(reput ? [] : ((prev && prev.held) || []).filter((rel) => want.has(rel)));
    if (reput) ent.put = now(); else if (prev && prev.put) ent.put = prev.put;
    const saved = savedSet(scope, task);
    // what was live and is not wanted any more (or changes kind: added ↔ deleted): back to BASE first
    const drop = {};
    for (const [rel, f] of Object.entries(had)) {
      const w = want.get(rel);
      if (!w || (w.op === 'D') !== (f.op === 'D') || (w.op === 'A') !== (f.op === 'A')) drop[rel] = f;
    }
    const dropped = Object.keys(drop);
    if (dropped.length) await takeOut(scope, svn, task, { files: drop, dirs: [] });
    const fresh = [...want.keys()].filter((rel) => (!had[rel] || drop[rel]) && !held.has(rel));
    // live files that are not what was written (edited, or reverted), and the added ones (reverted: unversioned)
    const kept = Object.entries(had).filter(([rel]) => !drop[rel]);
    const off = [];
    const offRel = new Set();
    for (const [rel, f] of kept) { const h = hash(readOrNull(fromPosix(root, rel))); if (f.op === 'D' ? h !== null : h !== f.hash) { off.push(`${rel}:${h}`); offRel.add(rel); } }
    const chk = prev && prev.chk;
    const known = !look && !reput && (stamp === null ? !off.length : !!chk && chk.wc === stamp && chk.off === off.sort().join('|'));
    const check = new Set();
    if (!known) for (const [rel, f] of kept) if (f.op === 'A' || offRel.has(rel)) check.add(rel);
    const st = await statusOf(svn, [...fresh, ...check].map((rel) => fromPosix(root, rel)), { verbose: true });
    const offNow = []; // live files left as they are, not what was written (the user's edits)
    const reverted = (rel, f, cur) => {
      if (!check.has(rel)) return false;
      const e = st.get(key(fromPosix(root, rel)));
      if (f.op === 'A') return !e || e.item === 'unversioned' || e.item === 'none';
      return cur !== null && !!e && e.item === 'normal' && (f.op === 'D' || hash(cur) !== f.hash);
    };
    const add = [];
    const del = [];
    let wrote = 0;
    let heldNow = 0;
    for (const [rel, w] of want) {
      const abs = fromPosix(root, rel);
      let f = had[rel] && !drop[rel] ? had[rel] : null;
      const cur = readOrNull(abs);
      if (held.has(rel)) continue; // reverted in the working copy: stays out
      if (skip.has(key(abs))) { if (f) { ent.files[rel] = f; if (offRel.has(rel)) offNow.push(`${rel}:unsaved`); } continue; } // unsaved in an editor: next time (svn is asked again then)
      if (f && reverted(rel, f, cur)) {
        if (!reput) {
          held.add(rel);
          heldNow++;
          // svn revert leaves an added file there, unversioned: it goes when it is still what was written
          if (f.op === 'A' && cur !== null && hash(cur) === f.hash) { try { fs.unlinkSync(abs); } catch (_) { /* in use */ } }
          continue;
        }
        f = null; // put again like a new file
      }
      if (f && hash(cur) !== f.hash) { ent.files[rel] = f; offNow.push(`${rel}:${hash(cur)}`); continue; } // edited in the working copy: the user's now
      if (w.op === 'D') {
        if (cur !== null || !f) del.push(abs);
        ent.files[rel] = { op: 'D', hash: null };
        continue;
      }
      if (!bufEq(cur, w.buf)) {
        if (!fs.existsSync(path.dirname(abs))) {
          let d = path.dirname(abs);
          const made = [];
          while (!fs.existsSync(d) && key(d) !== key(root)) { made.push(relPosix(root, d)); d = path.dirname(d); }
          for (const m of made) if (!ent.dirs.includes(m)) ent.dirs.push(m);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
        }
        fs.writeFileSync(abs, w.buf);
        wrote++;
      }
      if (w.op === 'A' && !f) { const e = st.get(key(abs)); if (!e || e.item === 'unversioned' || e.item === 'none') add.push(abs); }
      ent.files[rel] = { op: w.op, hash: hash(w.buf) };
    }
    if (add.length) await svn.withTargets(['add', '--force', '--parents', '--depth', 'empty'], add, { okCodes: [1] });
    if (del.length) await svn.withTargets(['delete', '--force'], del.filter((p) => fs.existsSync(p)), { okCodes: [1] });
    if (dropped.length || heldNow) { // a folder it made whose last file went
      await dropDirs(scope, svn, ent.dirs);
      ent.dirs = ent.dirs.filter((d) => fs.existsSync(fromPosix(root, d)));
    }
    if (held.size) ent.held = [...held].sort();
    if (known) ent.chk = chk || { wc: stamp, off: '' }; else if (stamp !== null) ent.chk = { wc: stamp, off: offNow.sort().join('|') };
    saved.done();
    return { ent, changed: wrote + add.length + del.length + dropped.length + heldNow };
  }

  const collSeen = new Map(); // scope:task -> { sig, stamp, rest, st } the last svn status of collisions()
  /**
   * What the sync itself wrote with svn (add, delete, revert of live files) is no news: everything that was looked at
   * with wc.db as it was when the sync began (`from`) counts as looked at with wc.db as it is now.
   * (svn used by someone else in that same moment is missed until svn writes again; a reverted edit is still seen
   * by its content.)
   */
  function sameWc(scope, rec, from) {
    const to = wcStamp(scope);
    if (from === null || to === null || from === to) return;
    for (const e of Object.values(rec.tasks)) if (e.chk && e.chk.wc === from) e.chk.wc = to;
    for (const [k, c] of collSeen) if (k.startsWith(`${scope.id}:`) && c.stamp === from) collSeen.set(k, { ...c, stamp: to, sig: `${to}${c.rest}` });
  }

  /** Live files of other tasks and local changes of the user among `want`: why the task cannot go in. */
  async function collisions(scope, svn, rec, id, want, stamp = wcStamp(scope)) {
    const owner = new Map();
    for (const [tid, t] of Object.entries(rec.tasks)) if (tid !== id) for (const rel of Object.keys(t.files || {})) owner.set(rel.toLowerCase(), tid);
    // its own live files, and the ones the user reverted (held: not put, so nothing collides)
    const mine = new Set([...Object.keys((rec.tasks[id] && rec.tasks[id].files) || {}), ...((rec.tasks[id] && rec.tasks[id].held) || [])].map((r) => r.toLowerCase()));
    const withIds = new Set();
    const files = [];
    const unknown = [];
    for (const rel of want.keys()) {
      const o = owner.get(rel.toLowerCase());
      if (o) { withIds.add(o); files.push(rel); } else if (!mine.has(rel.toLowerCase())) unknown.push(rel);
    }
    // a file no live task has there yet: changed locally by the user? (an add over an unversioned file too)
    // a task kept out is looked at again with every sync: svn is asked only when it wrote since, or a file changed
    // (`stamp`: wc.db when the sync began, so that what the sync wrote before it got here is no news either)
    const sig = stamp === null ? null : `${stamp}|${unknown.map((rel) => `${rel}:${fileStamp(fromPosix(scope.svnPath, rel))}`).join('|')}`;
    const was = collSeen.get(`${scope.id}:${id}`);
    const st = sig !== null && was && was.sig === sig ? was.st : await statusOf(svn, unknown.map((rel) => fromPosix(scope.svnPath, rel)));
    if (sig !== null) collSeen.set(`${scope.id}:${id}`, { sig, stamp, rest: sig.slice(stamp.length), st }); else collSeen.delete(`${scope.id}:${id}`);
    for (const rel of unknown) {
      const e = st.get(key(fromPosix(scope.svnPath, rel)));
      if (!e || !CHANGED.includes(e.item)) continue;
      const w = want.get(rel);
      // already exactly what the task wants (put there by hand, or left by an earlier record): take it over
      if (w.op !== 'D' && e.item !== 'deleted' && bufEq(readOrNull(fromPosix(scope.svnPath, rel)), w.buf)) continue;
      withIds.add('local');
      files.push(rel);
    }
    return { with: [...withIds].sort(), files: files.sort() };
  }

  const bufEq = (a, b) => (a === null ? b === null : b !== null && Buffer.compare(a, b) === 0);

  /**
   * Bring the working copy in line with the worktrees: `tasks` (ids) are read again, null = every active task.
   * `force`: the task the user switches to; the live tasks it collides with are taken out first, and the files of it
   * the user reverted in the working copy are put again.
   * `deep`: ask svn about the live files even when nothing seems to have changed (the user asked for the task).
   * A task whose files were all reverted is out like one the user took out (by 'user'), until switchTo.
   * @returns {Promise<{paused?: boolean, live: Array, out: Array, notify: Array, changed: number}>}
   */
  async function sync(scopeRef, { tasks = null, force = null, deep = false } = {}) {
    const scope = s.resolveScope(scopeRef);
    if (s._commitMarker(scope)) return { paused: true, live: [], out: [], notify: [], changed: 0 };
    return s._scopeLock(scope, `${scope.id}: 자동 반영`, async () => {
      if (s._commitMarker(scope)) return { paused: true, live: [], out: [], notify: [], changed: 0 };
      const svn = await s.svn();
      const rec = read(scope);
      const stamp = wcStamp(scope);
      const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
      const active = (t) => t && t.status === 'active' && t.workPath && fs.existsSync(t.workPath);
      let changed = 0;
      // tasks that are no longer active: committed ones are SVN BASE now, the others go back out
      for (const [id, ent] of Object.entries(rec.tasks)) {
        const t = all.get(id);
        if (active(t)) continue;
        if (!t || t.status !== 'committed') await takeOut(scope, svn, t || { id, no: ent.no, title: '' }, ent);
        delete rec.tasks[id];
        changed++;
      }
      for (const id of Object.keys(rec.out)) if (!active(all.get(id))) delete rec.out[id];
      if (force) {
        const t = all.get(force);
        if (!active(t)) throw new Error('진행 중인 작업만 로컬에 반영할 수 있습니다.');
        delete rec.out[force];
        if (rec.tasks[force]) delete rec.tasks[force].held;
      }
      // order: the switched-to task, the live ones (oldest first), then the others by number
      // `tasks` given (their worktrees changed): those, and the ones kept out, which may fit in now (few)
      const ids = new Set(tasks || [...all.values()].filter(active).map((t) => t.id));
      if (tasks) for (const id of Object.keys(rec.out)) ids.add(id);
      if (force) ids.add(force);
      const order = [...ids].filter((id) => active(all.get(id)) && !(rec.out[id] && rec.out[id].by === 'user')).sort((a, b) => {
        if (a === force) return -1;
        if (b === force) return 1;
        const la = rec.tasks[a];
        const lb = rec.tasks[b];
        if (la && lb) return String(la.since).localeCompare(String(lb.since));
        if (la || lb) return la ? -1 : 1;
        return all.get(a).no - all.get(b).no;
      });
      const notify = [];
      for (const id of order) {
        const t = all.get(id);
        const want = await desired(scope, t);
        if (!want) continue; // rebasing: as it is
        if (force === id) {
          // the user picked this one: the live tasks it collides with go out (not when the user's own change is in
          // the way too: it could not go in anyway)
          const c = await collisions(scope, svn, rec, id, want, stamp);
          for (const o of c.with.includes('local') ? [] : c.with) {
            const files = Object.keys(rec.tasks[o].files || {}).filter((f) => want.has(f)).sort();
            await takeOut(scope, svn, all.get(o) || { id: o, no: rec.tasks[o].no, title: '' }, rec.tasks[o]);
            delete rec.tasks[o];
            rec.out[o] = { no: all.get(o) ? all.get(o).no : null, with: [id], files, by: 'switched', at: now() };
            changed++;
          }
        }
        const c = await collisions(scope, svn, rec, id, want, stamp);
        if (c.with.length) {
          if (rec.tasks[id]) { await takeOut(scope, svn, t, rec.tasks[id]); delete rec.tasks[id]; changed++; }
          const was = rec.out[id];
          const by = was && was.by === 'switched' && c.with.every((x) => was.with.includes(x)) ? 'switched' : 'conflict';
          rec.out[id] = { no: t.no, with: c.with, files: c.files, by, at: (was && was.at) || now() };
          const sig = `${id}:${c.with.join(',')}:${c.files.join(',')}`;
          if (by === 'conflict' && !rec.notified[sig]) { rec.notified[sig] = now(); notify.push({ task: id, no: t.no, title: t.title, with: c.with.map((x) => (x === 'local' ? { local: true } : { id: x, no: all.get(x) ? all.get(x).no : null })), files: c.files }); }
          continue;
        }
        delete rec.out[id];
        if (!want.size) {
          if (rec.tasks[id]) { await takeOut(scope, svn, t, rec.tasks[id]); delete rec.tasks[id]; changed++; }
          continue;
        }
        const r = await putIn(scope, svn, t, want, rec.tasks[id] || null, new Set(store.unsavedFiles().map(key)), { look: deep || force === id || (stamp === null && !tasks), reput: force === id, stamp });
        changed += r.changed;
        if (!Object.keys(r.ent.files).length && r.ent.held) { // every file reverted by the user: out until 로컬에 반영
          delete rec.tasks[id];
          rec.out[id] = { no: t.no, with: [], files: [], by: 'user', at: now() };
          continue;
        }
        rec.tasks[id] = r.ent;
      }
      sameWc(scope, rec, stamp);
      write(scope, rec);
      if (changed) store.touchEvents({ scope: scope.id, live: changed });
      return { live: liveList(scope, rec, all), out: outList(rec, all), notify, changed };
    });
  }

  function liveList(scope, rec, all) {
    return Object.entries(rec.tasks).map(([id, e]) => ({ id, no: e.no, title: all.get(id) ? all.get(id).title : '', files: Object.keys(e.files || {}).length, held: (e.held || []).length, since: e.since }))
      .sort((a, b) => a.no - b.no);
  }
  function outList(rec, all) {
    return Object.entries(rec.out).map(([id, e]) => ({ id, no: e.no, title: all.get(id) ? all.get(id).title : '', with: e.with, files: e.files, by: e.by }))
      .sort((a, b) => a.no - b.no);
  }

  /** What is live in the scope now (reads one small file). */
  function state(scopeRef) {
    const scope = s.resolveScope(scopeRef);
    const rec = read(scope);
    const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
    return { scope: scope.id, svnPath: scope.svnPath, paused: !!s._commitMarker(scope), live: liveList(scope, rec, all), out: outList(rec, all) };
  }

  /** One task's place: 'live' | 'out' (with whom) | null. */
  function taskState(ref) {
    const { scope, task } = s.resolveTask(ref);
    const rec = read(scope);
    if (rec.tasks[task.id]) return { state: 'live', files: Object.keys(rec.tasks[task.id].files || {}).length, held: (rec.tasks[task.id].held || []).length };
    if (rec.out[task.id]) return Object.assign({ state: 'out' }, rec.out[task.id]);
    return null;
  }

  /**
   * Live tasks with a file in the working copy that is not what was written (reverted or edited there), with what
   * differs as one string: for the window to sync them when it changes. No process; a live file is read only when its
   * time or size changed since the last call (polled by the window).
   */
  const seen = new Map(); // working-copy file -> { m, size, h }
  function hashOf(abs) {
    let st = null;
    try { st = fs.statSync(abs); } catch (_) { /* not there */ }
    if (!st || !st.isFile()) { seen.delete(abs); return null; }
    const c = seen.get(abs);
    if (c && c.m === st.mtimeMs && c.size === st.size) return c.h;
    const h = hash(readOrNull(abs));
    seen.set(abs, { m: st.mtimeMs, size: st.size, h });
    return h;
  }
  function offInWc(scopeRef) {
    const scope = s.resolveScope(scopeRef);
    if (s._commitMarker(scope)) return [];
    const out = [];
    for (const [id, e] of Object.entries(read(scope).tasks)) {
      const off = [];
      for (const [rel, f] of Object.entries(e.files || {})) {
        const h = hashOf(fromPosix(scope.svnPath, rel));
        if (f.op === 'D' ? h !== null : h !== f.hash) off.push(`${rel}:${h}`);
      }
      if (off.length) out.push({ id, sig: `${e.put || ''}|${off.join('|')}` });
    }
    return out;
  }

  /** The user picks this task: the live tasks it collides with go out, it goes in (files reverted by hand too). */
  async function switchTo(ref) {
    const { scope, task } = s.resolveTask(ref);
    const r = await sync(scope.id, { tasks: [task.id], force: task.id });
    const me = r.out.find((x) => x.id === task.id);
    return Object.assign(r, { ok: !r.paused && !me && r.live.some((x) => x.id === task.id), blockedBy: me || null });
  }

  /** The user takes this task out of the working copy; it stays out until they put it in again (switchTo). */
  async function takeBack(ref) {
    const { scope, task } = s.resolveTask(ref);
    if (s._commitMarker(scope)) throw new Error('로컬 반영 또는 커밋 준비 중에는 뺄 수 없습니다.');
    return s._scopeLock(scope, `${scope.id}: 자동 반영 빼기`, async () => {
      const rec = read(scope);
      const stamp = wcStamp(scope);
      let stash = null;
      if (rec.tasks[task.id]) { stash = await takeOut(scope, await s.svn(), task, rec.tasks[task.id]); delete rec.tasks[task.id]; }
      rec.out[task.id] = { no: task.no, with: [], files: [], by: 'user', at: now() };
      sameWc(scope, rec, stamp);
      write(scope, rec);
      store.touchEvents({ scope: scope.id, task: task.id, live: 'out' });
      return { task: task.id, stash };
    });
  }

  /** Take every live task out (the feature turned off). */
  async function clear(scopeRef) {
    const scope = s.resolveScope(scopeRef);
    if (s._commitMarker(scope)) return { paused: true };
    return s._scopeLock(scope, `${scope.id}: 자동 반영 끄기`, async () => {
      const rec = read(scope);
      const svn = await s.svn();
      const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
      for (const [id, ent] of Object.entries(rec.tasks)) await takeOut(scope, svn, all.get(id) || { id, no: ent.no, title: '' }, ent);
      fs.rmSync(file(scope), { force: true });
      store.touchEvents({ scope: scope.id, live: 'cleared' });
      return { cleared: Object.keys(rec.tasks).length };
    });
  }

  // ---- what an agent asks for through the MCP server (a process of its own: it has no settings and shows nothing) ----
  // <svnwt home>/live-control.json
  //   enabled: the setting svnwt.localApply.live as a window last wrote it here
  //   items: [{ id, kind: 'set'|'apply', on, task, no, title, why, with, files, status, pid, at, ... }]
  //     status: queued -> asking (a window took it) -> done | rejected | failed | cancelled
  const controlFile = () => path.join(store.appHome(), 'live-control.json');
  const OPEN = ['queued', 'asking'];
  const readControl = () => {
    const c = store.readJson(controlFile(), null) || {};
    return { enabled: c.enabled !== false, items: Array.isArray(c.items) ? c.items : [] };
  };
  async function editControl(fn) {
    return store.withLock(path.join(store.appHome(), 'live-control.lock'), async () => {
      const c = readControl();
      const before = JSON.stringify(c);
      const r = await fn(c);
      const done = c.items.filter((x) => !OPEN.includes(x.status)).slice(-20);
      c.items = c.items.filter((x) => OPEN.includes(x.status) || done.includes(x));
      if (JSON.stringify(c) !== before) store.writeJson(controlFile(), c);
      return r;
    }, { op: '자동 반영 요청', timeoutMs: 30000 });
  }

  /** Is 자동 반영 on (as the window last said; on when no window ever said). */
  const enabled = () => readControl().enabled;

  /** The window: its setting, for the MCP server to read. Writes only on a change. */
  async function setEnabled(on) {
    if (readControl().enabled === !!on) return;
    await editControl((c) => { c.enabled = !!on; });
  }

  /** Something only a window can do: change the setting ('set'), or ask the user before a switch ('apply'). */
  async function request({ kind, on = null, task = null, why = null, with: withList = [], files = [] }) {
    const t = task ? s.resolveTask(task).task : null;
    return editControl((c) => {
      const same = (x) => OPEN.includes(x.status) && x.kind === kind && (kind === 'set' ? true : x.task === t.id);
      let it = c.items.find((x) => same(x) && (kind !== 'set' || x.on === !!on));
      // the other way round, still waiting: the newer wish wins
      for (const x of c.items.filter((y) => same(y) && y !== it)) Object.assign(x, { status: 'cancelled', reason: '새 요청으로 바뀜', endedAt: now() });
      if (!it) {
        it = { id: `${Date.now().toString(36)}-${kind}${t ? `-${t.no}` : ''}`, kind, status: 'queued', at: now() };
        if (kind === 'set') it.on = !!on;
        else Object.assign(it, { task: t.id, scope: t.scopeId, no: t.no, title: t.title, why, with: withList, files });
        c.items.push(it);
      }
      return Object.assign({}, it);
    });
  }

  function requestItem(id) {
    const it = readControl().items.find((x) => x.id === id);
    if (!it) throw new Error(`자동 반영 요청을 찾을 수 없습니다: ${id}`);
    return it;
  }

  /** The window: the next request to handle, marked "asking" (one window gets it). A request whose window is gone waits again. */
  async function claimRequest({ minAgeMs = 0 } = {}) {
    const alive = (x) => x.status !== 'asking' || store.pidAlive(x.pid);
    // minAgeMs: a window the user is not looking at leaves a fresh request to the one in front
    const mine = (x) => x.status === 'queued' && Date.now() - Date.parse(x.at) >= minAgeMs;
    if (!readControl().items.some((x) => mine(x) || !alive(x))) return null; // polled: no lock, no write
    return editControl((c) => {
      for (const x of c.items) if (!alive(x)) { x.status = 'queued'; delete x.pid; }
      const it = c.items.find(mine);
      if (!it) return null;
      Object.assign(it, { status: 'asking', pid: process.pid, askedAt: now() });
      return Object.assign({}, it);
    });
  }

  async function finishRequest(id, patch) {
    return editControl((c) => {
      const it = c.items.find((x) => x.id === id);
      if (!it) return null;
      Object.assign(it, patch, { endedAt: now() });
      delete it.pid;
      return Object.assign({}, it);
    });
  }

  /** Wait until a window has dealt with the request (or the time is up: the item as it is, still queued / asking). */
  async function waitRequest(id, { timeoutSec = 60 } = {}) {
    const end = Date.now() + Math.max(1, Math.min(600, timeoutSec)) * 1000;
    for (;;) {
      const it = requestItem(id);
      if (!OPEN.includes(it.status) || Date.now() >= end) return it;
      await store.sleep(500);
    }
  }

  /**
   * What putting the task on the working copy would take, with nothing changed:
   *   live (it is there) | free (nothing in the way) | tasks (live tasks change the same files: they would go out) |
   *   local (the user's own local change is in the way: it cannot go in) | excluded (the user took it out) |
   *   paused (로컬 반영 / 커밋 준비 holds the working copy) | unreadable (the worktree is in a rebase) |
   *   empty (the task changes nothing yet)
   */
  async function plan(ref) {
    const { scope, task } = s.resolveTask(ref);
    if (task.status !== 'active') throw new Error('진행 중인 작업만 로컬에 반영할 수 있습니다.');
    if (s._commitMarker(scope)) return { state: 'paused' };
    const rec = read(scope);
    const want = await desired(scope, task);
    if (!want) return { state: 'unreadable' };
    if (!want.size) return { state: 'empty' };
    const c = await collisions(scope, await s.svn(), rec, task.id, want);
    const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
    const withList = c.with.map((x) => (x === 'local' ? { local: true } : { id: x, no: all.get(x) ? all.get(x).no : null, title: all.get(x) ? all.get(x).title : '' }));
    if (c.with.includes('local')) return { state: 'local', with: withList, files: c.files };
    if (c.with.length) return { state: 'tasks', with: withList, files: c.files };
    if (rec.out[task.id] && rec.out[task.id].by === 'user') return { state: 'excluded', with: [], files: [] };
    // files of it the user reverted in the working copy: putting them again is the user's to allow, like a task taken out
    const held = (rec.tasks[task.id] && rec.tasks[task.id].held) || [];
    if (held.length) return { state: 'excluded', with: [], files: held };
    return { state: rec.tasks[task.id] ? 'live' : 'free', with: [], files: [] };
  }

  /**
   * An agent wants the task on the working copy. Nothing in the way, or the user told it to (`asked`): done here.
   * Else a switch that takes other tasks out (or puts back a task the user took out) is the user's to allow: a window
   * asks, and this waits. state: live | off | paused | unreadable | empty | local | queued | asking | rejected | failed
   */
  async function applyFor(ref, { asked = false, timeoutSec = 60 } = {}) {
    const { scope, task } = s.resolveTask(ref);
    if (!enabled()) return { ok: false, state: 'off' };
    const p = await plan(task.id);
    if (['paused', 'unreadable', 'empty', 'local'].includes(p.state)) return Object.assign({ ok: false }, p);
    if (asked || p.state === 'live' || p.state === 'free') {
      const wasOut = new Set(Object.keys(read(scope).out));
      const r = await switchTo(task.id);
      if (r.paused) return { ok: false, state: 'paused' };
      if (!r.ok) return { ok: false, state: r.blockedBy && r.blockedBy.with.includes('local') ? 'local' : 'failed', with: r.blockedBy ? r.blockedBy.with : [], files: r.blockedBy ? r.blockedBy.files : [] };
      const me = r.live.find((x) => x.id === task.id);
      return { ok: true, state: 'live', files: me.files, tookOut: r.out.filter((x) => x.by === 'switched' && x.with.includes(task.id) && !wasOut.has(x.id)).map((x) => ({ id: x.id, no: x.no, title: x.title })) };
    }
    const it = await request({ kind: 'apply', task: task.id, why: p.state, with: p.with, files: p.files });
    const done = await waitRequest(it.id, { timeoutSec });
    if (done.status === 'done') return { ok: true, state: 'live', files: done.liveFiles, tookOut: done.tookOut || [], request: done.id };
    return { ok: false, state: done.status, request: done.id, reason: done.reason || null, with: p.with, files: p.files };
  }

  /** An agent turns 자동 반영 on or off: a window changes the setting (and takes every task out when off). */
  async function setFor(on, { timeoutSec = 30 } = {}) {
    if (enabled() === !!on) return { ok: true, enabled: !!on, changed: false };
    const it = await request({ kind: 'set', on });
    const done = await waitRequest(it.id, { timeoutSec });
    if (done.status === 'done') return { ok: true, enabled: !!on, changed: true };
    return { ok: false, enabled: enabled(), state: done.status, request: done.id, reason: done.reason || null };
  }

  return {
    sync, state, taskState, switchTo, takeBack, clear, desired, offInWc, _read: read, BASE_REF,
    enabled, setEnabled, request, requestItem, claimRequest, finishRequest, waitRequest, plan, applyFor, setFor,
  };
}

/** The scope's live.json as it is (one small file; null when nothing is live). */
function liveRecord(scope) { return store.readJson(path.join(scope.home, 'live.json'), null); }

module.exports = { createLive, liveRecord };
