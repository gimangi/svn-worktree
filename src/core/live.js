'use strict';
/**
 * 자동 반영 (live): what an agent changes in a task's worktree goes straight onto the SVN working copy as plain local
 * changes, for every active task at once. Uncommitted worktree edits go along (the working copy follows the worktree
 * as it is). A file belongs to one task at a time: when a task changes a file another task already has there (or a
 * file the user changed locally), only that file waits and the rest of the task goes in. The user picks which task has
 * a contested file (`pick`, `win`), or has one task alone on the working copy (`setSolo`).
 *
 * Record: <scope home>/live.json
 *   tasks: { <id>: { no, since, put, files: { <rel>: { op: 'M'|'A'|'D', hash, at } }, dirs: [<rel>], adds: [<rel>], held: [<rel>], wait: { <rel>: <id>|'local' } } }
 *          hash: what was written, at: when
 *          dirs: folders it made for a new file, adds: folders of the user's (there, not versioned) that svn add put
 *                under version control along with a new file
 *          put: when the user last put it in (switchTo)
 *          chk: { wc, off } the last look at svn for reverted files: wc.db then (wcStamp) and the live files that were
 *               not what was written; while both are the same, svn is not asked again
 *          held: files the user reverted in the working copy (svn revert): not put again until the user picks them
 *          cl: the SVN changelist its live files are in (svnwt-<no>): one group per task in a commit dialog
 *          svn: live files that are in SVN BASE as the task has them (committed with any client)
 *          wait: files it changes that are not its own on the working copy, and who has them (a task, or the user's
 *                local change)
 *   out:   { <id>: { no, files: [<rel>], by: 'user'|'solo', at } }   taken out whole: by the user, or while another task is alone
 *   pick:  { <rel, lower case>: <id> }   the user's choice for a contested file (else: who had it first)
 *   local: { <rel, lower case>: { rel, item, stash, copy, by, at } }   the user's local change a picked task replaced:
 *          a copy in the 보관본 list, put back when the task leaves the file
 *   solo:  <id>   the one task on the working copy (the others are out by 'solo')
 *   dirs, adds: [<rel>]   such folders of tasks that went while a file of another task was still in them (tidy)
 *   notified: { <signature>: at }   one notice per collision, whichever window syncs first
 *
 * 로컬 반영 / 커밋 준비 of a scope without 자동 반영 (the commit marker) pause it: they set the live files aside and
 * put them back as they were.
 *
 * Commit: every task's live files are in its own changelist, so several tasks can wait for their commit at once and
 * nothing is set aside. 커밋 준비됨 (task.prepared) is not asked for: every sync gives it to the tasks whose changelist
 * is what should be committed (whole on the working copy, no file of it changed in SVN since its base, none edited by
 * hand there) and takes it from the others. `prepare` is what the user does about a task that did not get it: the
 * files another task or a local change has are picked for it. A task whose live files are all in SVN BASE is
 * committed, whoever committed them.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const { decode } = require('./proc');
const { peg } = require('./svn');

const CHANGED = ['modified', 'added', 'deleted', 'replaced', 'conflicted', 'missing', 'merged', 'unversioned', 'obstructed', 'incomplete'];
const key = (p) => path.resolve(p).toLowerCase();
const hash = (b) => (b === null ? null : crypto.createHash('sha1').update(b).digest('hex'));
const readOrNull = (p) => { try { return fs.readFileSync(p); } catch (_) { return null; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
/** The folders a file is in, deepest first ('a/b/c.cs' -> ['a/b', 'a']). */
const parents = (rel) => { const out = []; for (let d = path.posix.dirname(rel); d && d !== '.' && d !== '/'; d = path.posix.dirname(d)) out.push(d); return out; };
const NOT_VERSIONED = ['unversioned', 'ignored', 'none'];
const now = () => new Date().toISOString();
const lk = (rel) => String(rel).toLowerCase();

/**
 * live.json as the code reads it. Records of 0.5.27 and before kept a colliding task out whole (out by 'conflict' /
 * 'switched'): such a task waits for the contested files now and the rest of it goes in with the next sync.
 */
function normalize(r) {
  const rec = { tasks: r.tasks || {}, out: r.out || {}, notified: r.notified || {}, pick: r.pick || {}, local: r.local || {}, solo: r.solo || null, dirs: r.dirs || [], adds: r.adds || [] };
  for (const [id, o] of Object.entries(rec.out)) {
    if (o.by === 'user' || o.by === 'solo') continue;
    delete rec.out[id];
    if (!rec.tasks[id]) rec.tasks[id] = { no: o.no, since: o.at || now(), files: {}, dirs: [], wait: Object.fromEntries((o.files || []).map((f) => [f, (o.with || [])[0] || 'local'])) };
  }
  return rec;
}
/** Every file the task changes, as the record knows it: on the working copy, waiting, or reverted by the user. */
const wanted = (e) => (e ? [...Object.keys(e.files || {}), ...Object.keys(e.wait || {}), ...(e.held || [])] : []);
/** Live files of a record entry that the user edited in the working copy since (as the last sync saw them). */
const editedOf = (e) => (e && e.chk && e.chk.off ? String(e.chk.off).split('|').filter(Boolean).map((x) => x.slice(0, x.lastIndexOf(':'))) : []);
/**
 * Why the changelist of a live task is not what should be committed (null: it is, 커밋 준비됨):
 * 'part' (files of it wait for another task or a local change, or the user reverted them), 'behind' (a file of it
 * changed in SVN since its base: the commit would put the old content back), 'edited' (a live file edited by hand).
 */
const notReady = (e) => (!e || !Object.keys(e.files || {}).length || e.wait || (e.held || []).length ? 'part' : (e.behind || []).length ? 'behind' : editedOf(e).length ? 'edited' : null);

function createLive(service) {
  const s = service;
  const liveRead = require('./liveRead');
  /**
   * A task some sync found committed (this window's, another window's, the MCP server's): one small file each, taken
   * by the first window that looks (a rename: one window tells the user, once).
   */
  const toldDir = (scope) => path.join(scope.home, 'live-committed');
  function noteCommitted(scope, c) {
    try { fs.mkdirSync(toldDir(scope), { recursive: true }); fs.writeFileSync(path.join(toldDir(scope), `${c.id}.json`), JSON.stringify(c)); } catch (_) { /* the task row says it */ }
  }
  function takeCommitted() {
    const out = [];
    for (const sc of s.listScopes()) {
      let names = [];
      try { names = fs.readdirSync(toldDir(sc)).filter((n) => n.endsWith('.json')); } catch (_) { continue; }
      for (const n of names) {
        const from = path.join(toldDir(sc), n);
        const mine = `${from}.${process.pid}`;
        try { fs.renameSync(from, mine); out.push(JSON.parse(fs.readFileSync(mine, 'utf8'))); } catch (_) { continue; } finally { try { fs.unlinkSync(mine); } catch (_) { /* taken by another window */ } }
      }
    }
    return out;
  }
  const { relPosix, fromPosix, BASE_REF } = require('./service');
  const file = (scope) => path.join(scope.home, 'live.json');
  const read = (scope) => normalize(store.readJson(file(scope), null) || {});
  const write = (scope, rec) => {
    const day = Date.now() - 24 * 3600 * 1000;
    for (const [k, at] of Object.entries(rec.notified)) if (Date.parse(at) < day) delete rec.notified[k];
    const out = Object.assign({}, rec);
    for (const k of ['pick', 'local', 'dirs', 'adds']) if (!Object.keys(out[k]).length) delete out[k];
    if (!out.solo) delete out.solo;
    if (!Object.keys(rec.tasks).length && !Object.keys(rec.out).length && !Object.keys(rec.notified).length && !out.pick && !out.local && !out.solo && !out.dirs && !out.adds) fs.rmSync(file(scope), { force: true });
    else store.writeJson(file(scope), out);
  };

  /**
   * What the task's worktree changes against its SVN base, as the files are on disk now (uncommitted edits and
   * untracked files included, ignored ones and build outputs not). null: the worktree cannot be read now (rebase).
   */
  async function desired(scope, task) {
    if (!task.workPath || !fs.existsSync(task.workPath)) return null;
    const gd = s._wtGitDir(task.workPath);
    if (!gd || ['rebase-merge', 'rebase-apply', 'MERGE_HEAD'].some((f) => fs.existsSync(path.join(gd, f)))) return null;
    // git only when the worktree or its refs changed since the last read (src/core/liveRead.js)
    const list = await liveRead.list(s, scope, task, gd, BASE_REF);
    if (!list) return null;
    const out = new Map(list.map(([rel, op]) => [rel, { op, src: path.join(task.workPath, ...rel.split('/')) }]));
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

  /** The changelist of a task's live files: one group per task in TortoiseSVN's commit dialog. */
  const clOf = (task) => task.changelist || `svnwt-${task.no}`;

  /**
   * Take a task's live files back out of the working copy: each goes back to its SVN BASE, unless it is not what was
   * put there any more (the user edited it, or svn update merged into it): then a copy goes to the 보관본 list first.
   * The folders it made are left to tidy() (another task may have a file in them).
   */
  async function takeOut(scope, svn, task, ent) {
    const root = scope.svnPath;
    const files = Object.entries(ent.files || {});
    const st = await statusOf(svn, files.map(([rel]) => fromPosix(root, rel)));
    const saved = savedSet(scope, task);
    const revert = [];
    const unlink = [];
    const unlist = []; // svn revert leaves a file in its changelist (an added one is not versioned any more: out by itself)
    for (const [rel, f] of files) {
      const abs = fromPosix(root, rel);
      const e = st.get(key(abs));
      const item = e ? e.item : 'normal';
      const cur = readOrNull(abs);
      if (hash(cur) !== f.hash && cur !== null) saved.add(rel, abs);
      if (item === 'added') { revert.push(abs); unlink.push(abs); } else if (item === 'unversioned') { if (f.op === 'A') unlink.push(abs); } else if (CHANGED.includes(item)) revert.push(abs);
      // listed without being changed: in a changelist (reverted by hand)
      if (e && !['added', 'unversioned', 'none'].includes(item)) unlist.push(abs);
    }
    if (unlist.length) await svn.withTargets(['changelist', '--remove'], unlist, { okCodes: [1] });
    if (revert.length) await svn.withTargets(['revert', '--depth', 'empty'], revert, { okCodes: [1] });
    for (const p of unlink) { try { fs.unlinkSync(p); } catch (_) { /* gone */ } }
    return saved.done();
  }

  /** A task's record goes: the folders it made or versioned stay known (rec.dirs, rec.adds) until tidy() takes them back. */
  const keep = (rec, ent) => { for (const k of ['dirs', 'adds']) rec[k] = [...new Set([...rec[k], ...((ent && ent[k]) || [])])]; };

  /**
   * The folders 자동 반영 left its mark on, of every live task and of the tasks that went (rec.dirs, rec.adds),
   * whichever task the last file in them was of:
   *   dirs (made for a new file): reverted and removed once no file is left in them
   *   adds (the user's, versioned along by svn add): not versioned again once no task has a file in them; the folder
   *        and what the user has in it stay (svn refuses while the user added something in it: it is the user's then)
   * Run after files were taken out. Asks svn (one status) only when there is such a folder; a folder that is in the
   * repository meanwhile (committed by hand) is left alone and forgotten.
   */
  async function tidy(scope, svn, rec) {
    const abs = (d) => fromPosix(scope.svnPath, d);
    const hasFile = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return false; }
      return ents.some((x) => (x.isDirectory() ? hasFile(path.join(d, x.name)) : true));
    };
    const liveIn = (d) => Object.values(rec.tasks).some((e) => Object.keys(e.files || {}).some((rel) => lk(rel).startsWith(`${lk(d)}/`)));
    const every = (k) => [...new Set([...rec[k], ...Object.values(rec.tasks).flatMap((e) => e[k] || [])])].filter((d) => fs.existsSync(abs(d)));
    const deepest = (a, b) => b.length - a.length;
    const made = every('dirs').filter((d) => !hasFile(abs(d))).sort(deepest);
    const adds = every('adds').filter((d) => !liveIn(d)).sort(deepest);
    // of a task that went, with files of someone else in it and none of a task: the user's now, or committed
    const left = rec.dirs.filter((d) => fs.existsSync(abs(d)) && !made.includes(d) && !liveIn(d));
    const done = { dirs: new Set(), adds: new Set(adds.map(lk)) };
    if (made.length || adds.length || left.length) {
      const st = await statusOf(svn, [...new Set([...made, ...adds, ...left])].map(abs), { verbose: true });
      const item = (d) => { const e = st.get(key(abs(d))); return e ? e.item : 'none'; };
      for (const d of made) {
        const it = item(d);
        if (it !== 'added' && !NOT_VERSIONED.includes(it)) { done.dirs.add(lk(d)); continue; }
        if (it === 'added') await svn.raw(['revert', '--depth', 'infinity', peg(abs(d))]);
        try { fs.rmSync(abs(d), { recursive: true, force: true }); } catch (_) { /* in use: next time */ }
      }
      for (const d of adds) if (item(d) === 'added') await svn.raw(['revert', '--depth', 'empty', peg(abs(d))]);
      for (const d of left) if (item(d) !== 'added' && !NOT_VERSIONED.includes(item(d))) done.dirs.add(lk(d));
    }
    const still = (k) => (d) => fs.existsSync(abs(d)) && !done[k].has(lk(d));
    for (const e of [rec, ...Object.values(rec.tasks)]) {
      for (const k of ['dirs', 'adds']) if (e[k]) e[k] = e[k].filter(still(k));
      if (e !== rec && e.adds && !e.adds.length) delete e.adds;
    }
  }

  /**
   * Put the task's desired files on the working copy (it collides with nothing). `prev`: its record so far.
   * A live file the user edited in the working copy is left alone (copied to 보관본 when the task takes it back).
   * A live file the user reverted there (svn revert: back at SVN BASE, an added file unversioned or gone) is held: left
   * as it is and not put again, until `reput` (로컬에 반영 of the task). svn is asked about the live files only when
   * it wrote to the working copy since the last look (`stamp`: wcStamp when the sync began) or other files differ
   * from what was written than then (prev.chk), or with `look` (asked for by the user).
   * `over` (커밋 준비, the user said so): a live file edited in the working copy is the task's again (a copy of the
   * edit goes to the 보관본 list).
   * Its files go into the task's changelist as they are put (all of them once for a record made before 0.5.32).
   * ent.svn: the files that are in SVN BASE as the task has them (svn says unchanged, and they are what was written).
   */
  async function putIn(scope, svn, task, want, prev, skip, { look = false, reput = false, over = false, stamp = null } = {}) {
    const root = scope.svnPath;
    const cl = clOf(task);
    const ent = { no: task.no, since: (prev && prev.since) || now(), files: {}, dirs: [...((prev && prev.dirs) || [])], adds: [...((prev && prev.adds) || [])] };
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
    // every live file: one that svn says is unchanged was reverted (not what was written) or committed (what was written)
    if (!known) for (const [rel] of kept) check.add(rel);
    // the folders of its new files that are there: one that is not versioned (the user's) is versioned along by svn add
    const there = [...new Set(fresh.filter((rel) => want.get(rel).op === 'A').flatMap(parents))].filter((d) => isDir(fromPosix(root, d)));
    const st = await statusOf(svn, [...fresh, ...check, ...there].map((rel) => fromPosix(root, rel)), { verbose: true });
    const users = new Set(there.filter((d) => { const e = st.get(key(fromPosix(root, d))); return !e || NOT_VERSIONED.includes(e.item); }));
    const offNow = []; // live files left as they are, not what was written (the user's edits)
    const reverted = (rel, f, cur) => {
      if (!check.has(rel)) return false;
      const e = st.get(key(fromPosix(root, rel)));
      if (f.op === 'A') return !e || e.item === 'unversioned' || e.item === 'none';
      return cur !== null && !!e && e.item === 'normal' && (f.op === 'D' || hash(cur) !== f.hash);
    };
    const add = [];
    const del = [];
    const touched = new Set(); // written, added or deleted now: a local change, whatever svn said before
    const again = new Set(); // reverted or edited by the user, put again now
    const unlist = [];
    let wrote = 0;
    let heldNow = 0;
    for (const [rel, w] of want) {
      const abs = fromPosix(root, rel);
      let f = had[rel] && !drop[rel] ? had[rel] : null;
      const cur = readOrNull(abs);
      if (held.has(rel)) continue; // reverted in the working copy: stays out
      // not what was written, but what the task wants now (svn update merged the same change in, a rebase): in step again
      if (f && w.op !== 'D' && f.op !== 'D' && hash(cur) !== f.hash && bufEq(cur, w.buf)) f = Object.assign({}, f, { hash: hash(cur) });
      if (skip.has(key(abs))) { if (f) { ent.files[rel] = f; if (offRel.has(rel)) offNow.push(`${rel}:unsaved`); } continue; } // unsaved in an editor: next time (svn is asked again then)
      if (f && reverted(rel, f, cur)) {
        if (f.op !== 'A') unlist.push(abs); // svn revert left it in the changelist
        if (!reput) {
          held.add(rel);
          heldNow++;
          // svn revert leaves an added file there, unversioned: it goes when it is still what was written
          if (f.op === 'A' && cur !== null && hash(cur) === f.hash) { try { fs.unlinkSync(abs); } catch (_) { /* in use */ } }
          continue;
        }
        f = null; // put again like a new file
        again.add(rel);
      }
      if (f && hash(cur) !== f.hash) {
        if (!over) { ent.files[rel] = f; offNow.push(`${rel}:${hash(cur)}`); continue; } // edited in the working copy: the user's now
        if (cur !== null) saved.add(rel, abs);
        f = null;
        again.add(rel);
      }
      if (w.op === 'D') {
        if (cur !== null) touched.add(rel);
        if (cur !== null || !f) del.push(abs);
        ent.files[rel] = { op: 'D', hash: null, at: (f && cur === null && f.at) || now() };
        continue;
      }
      let at = (f && f.at) || now();
      if (!bufEq(cur, w.buf)) {
        at = now();
        if (!fs.existsSync(path.dirname(abs))) {
          let d = path.dirname(abs);
          const made = [];
          while (!fs.existsSync(d) && key(d) !== key(root)) { made.push(relPosix(root, d)); d = path.dirname(d); }
          for (const m of made) if (!ent.dirs.includes(m)) ent.dirs.push(m);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
        }
        fs.writeFileSync(abs, w.buf);
        touched.add(rel);
        wrote++;
      }
      if (w.op === 'A' && !f) {
        const e = st.get(key(abs));
        if (!e || e.item === 'unversioned' || e.item === 'none') {
          add.push(abs);
          touched.add(rel);
          for (const d of parents(rel)) if (users.has(d) && !ent.adds.includes(d)) ent.adds.push(d);
        }
      }
      ent.files[rel] = { op: w.op, hash: hash(w.buf), at };
    }
    if (add.length) await svn.withTargets(['add', '--force', '--parents', '--depth', 'empty'], add, { okCodes: [1] });
    if (del.length) await svn.withTargets(['delete', '--force'], del.filter((p) => fs.existsSync(p)), { okCodes: [1] });
    // in SVN BASE as the task has it: kept from the last look while nothing changed, else from what svn said now
    const inSvn = new Set(known ? ((prev && prev.svn) || []).filter((rel) => ent.files[rel]) : []);
    for (const [rel, f] of Object.entries(ent.files)) {
      const isNew = !had[rel] || !!drop[rel];
      if (known && !isNew) continue;
      inSvn.delete(rel);
      if (touched.has(rel) || skip.has(key(fromPosix(root, rel)))) continue;
      const e = st.get(key(fromPosix(root, rel)));
      const cur = readOrNull(fromPosix(root, rel));
      if (f.op === 'D' ? cur === null && (!e || NOT_VERSIONED.includes(e.item)) : !!e && e.item === 'normal' && hash(cur) === f.hash) inSvn.add(rel);
    }
    if (inSvn.size) ent.svn = [...inSvn].sort();
    // its changelist: the files put now; every file when the record has none yet (made before 0.5.32) or another name
    const all = !(prev && prev.cl === cl);
    const tag = Object.keys(ent.files).filter((rel) => (all || !had[rel] || drop[rel] || again.has(rel)) && !inSvn.has(rel)).map((rel) => fromPosix(root, rel));
    const untag = unlist.filter((p) => !tag.some((t) => key(t) === key(p)));
    if (untag.length) await svn.withTargets(['changelist', '--remove'], untag, { okCodes: [1] });
    if (tag.length) await svn.withTargets(['changelist', cl], tag, { okCodes: [1] });
    ent.cl = cl;
    if (!ent.adds.length) delete ent.adds;
    if (held.size) ent.held = [...held].sort();
    if (known) ent.chk = chk || { wc: stamp, off: '' }; else if (stamp !== null) ent.chk = { wc: stamp, off: offNow.sort().join('|') };
    saved.done();
    // tidy: files went, a folder it made may be empty now (the caller runs tidy() once it has the record)
    return { ent, changed: wrote + add.length + del.length + dropped.length + heldNow, tidy: !!(dropped.length || heldNow) };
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

  /**
   * Which of the files the task changes it may have on the working copy now, and who has the others. Changes nothing.
   * A file another task has there stays with that task (who came first), unless the user picked this task for it
   * (`take`: it moves over). A file the user picked for another task that changes it is left to that task. A file no
   * task has, changed locally by the user, stays the user's ('local'), unless the user picked this task for it
   * (`localTake`: the user's version goes to the 보관본 list first).
   * @returns {Promise<{mine: Map, wait: Object<string, string>, take: Array<{from: string, rel: string}>, localTake: Array<{rel: string, item: string}>}>}
   */
  async function claim(scope, svn, rec, id, want) {
    const owner = new Map(); // lower rel -> [task that has it there, rel as that task has it]
    const waits = new Map(); // lower rel -> Set(tasks waiting for it)
    for (const [tid, e] of Object.entries(rec.tasks)) {
      if (tid === id) continue;
      for (const rel of Object.keys(e.files || {})) owner.set(lk(rel), [tid, rel]);
      for (const rel of Object.keys(e.wait || {})) { if (!waits.has(lk(rel))) waits.set(lk(rel), new Set()); waits.get(lk(rel)).add(tid); }
    }
    // its own live files, and the ones the user reverted (held: not put, so nothing collides)
    const me = rec.tasks[id];
    const mineNow = new Set([...Object.keys((me && me.files) || {}), ...((me && me.held) || [])].map(lk));
    const mine = new Map();
    const wait = {};
    const take = [];
    const unknown = [];
    for (const [rel, w] of want) {
      const k = lk(rel);
      const pk = rec.pick[k];
      const o = owner.get(k);
      if (pk !== id) {
        if (pk && ((o && o[0] === pk) || (waits.has(k) && waits.get(k).has(pk)))) { wait[rel] = pk; continue; }
        if (o) { wait[rel] = o[0]; continue; }
      } else if (o) take.push({ from: o[0], rel: o[1] });
      mine.set(rel, w);
      if (!o && !mineNow.has(k)) unknown.push(rel);
    }
    // a file no live task has there yet: changed locally by the user? (an add over an unversioned file too)
    // a task that waits is looked at again with every sync: svn is asked only when it wrote since, or a file changed
    const stamp = wcStamp(scope);
    const sig = stamp === null ? null : `${stamp}|${unknown.map((rel) => `${rel}:${fileStamp(fromPosix(scope.svnPath, rel))}`).join('|')}`;
    const was = collSeen.get(`${scope.id}:${id}`);
    const st = sig !== null && was && was.sig === sig ? was.st : await statusOf(svn, unknown.map((rel) => fromPosix(scope.svnPath, rel)));
    if (sig !== null) collSeen.set(`${scope.id}:${id}`, { sig, stamp, rest: sig.slice(stamp.length), st }); else collSeen.delete(`${scope.id}:${id}`);
    const localTake = [];
    for (const rel of unknown) {
      const e = st.get(key(fromPosix(scope.svnPath, rel)));
      if (!e || !CHANGED.includes(e.item)) continue;
      const w = want.get(rel);
      // already exactly what the task wants (put there by hand, or left by an earlier record): take it over
      if (w.op !== 'D' && e.item !== 'deleted' && bufEq(readOrNull(fromPosix(scope.svnPath, rel)), w.buf)) continue;
      if (rec.pick[lk(rel)] === id) { localTake.push({ rel, item: e.item }); continue; }
      mine.delete(rel);
      wait[rel] = 'local';
    }
    return { mine, wait, take, localTake };
  }

  const bufEq = (a, b) => (a === null ? b === null : b !== null && Buffer.compare(a, b) === 0);

  /**
   * The user's local change of a file, before a task the user picked for it replaces it: a copy goes to the 보관본
   * list and the file back to SVN BASE. What comes back is kept in rec.local, for restoreLocal.
   */
  async function setLocalAside(scope, svn, task, rel, item) {
    const abs = fromPosix(scope.svnPath, rel);
    const saved = savedSet(scope, task);
    saved.add(rel, abs);
    const dir = saved.done();
    if (item !== 'unversioned') await svn.withTargets(['revert', '--depth', 'empty'], [abs], { okCodes: [1] });
    if (item === 'unversioned' || item === 'added') { try { fs.unlinkSync(abs); } catch (_) { /* gone */ } }
    return { rel, item, stash: dir ? path.basename(dir) : null, copy: dir ? path.join(dir, 'edited-during-test', ...rel.split('/')) : null, by: task.id, at: now() };
  }

  /**
   * Put such a local change back, only onto a file that is at SVN BASE again; its copy leaves the 보관본 list then.
   * false: the file changed again meanwhile, the copy stays in the list.
   */
  async function restoreLocal(scope, svn, l) {
    const abs = fromPosix(scope.svnPath, l.rel);
    const e = (await statusOf(svn, [abs], { verbose: true })).get(key(abs));
    if (e && CHANGED.includes(e.item) && !(e.item === 'unversioned' && !fs.existsSync(abs))) return false; // changed again meanwhile
    if (l.item === 'deleted') await svn.withTargets(['delete', '--force'], [abs], { okCodes: [1] });
    else if (l.item === 'missing') { try { fs.unlinkSync(abs); } catch (_) { /* gone */ } } else {
      const buf = l.copy ? readOrNull(l.copy) : null;
      if (buf === null) return false;
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buf);
      if (l.item === 'added') await svn.withTargets(['add', '--force', '--parents', '--depth', 'empty'], [abs], { okCodes: [1] });
    }
    if (l.stash) { try { s.deleteSaved(scope.id, `stash/${l.stash}`); } catch (_) { /* stays in the list */ } }
    return true;
  }

  /**
   * Bring the working copy in line with the worktrees: `tasks` (ids) are read again, null = every active task.
   * The tasks that wait for a file are read with every sync (the file may be free now).
   * `force`: the task the user asked for whole; every file another task has moves to it, and the files of it the user
   * reverted in the working copy are put again. (Not the user's own local changes: those are picked file by file,
   * or all of them with `takeLocal`, which the user was asked about: their versions go to the 보관본 list.)
   * `deep`: ask svn about the live files even when nothing seems to have changed (the user asked for the task).
   * A task whose files were all reverted is out like one the user took out (by 'user'), until it is put back.
   * `over` (a task id, 커밋 준비): its live files the user edited in the working copy are the task's again.
   * A task whose live files are all in SVN BASE as it has them was committed (TortoiseSVN, any client): it is marked
   * so, and the SVN base is read again. A task marked 커밋 준비됨 that changed or is not whole any more loses the mark.
   * @returns {Promise<{paused?: boolean, live: Array, out: Array, notify: Array, took: Array, solo: string|null, changed: number, committed: Array, prepared: Array, unprepared: Array}>}
   *   took: tasks that gave files up to the task the user picked, [{ id, no, title, files }]
   *   aside: the user's local changes a picked task replaced in this sync, [{ rel, stash }] (in the 보관본 list)
   *   committed: tasks found committed now, [{ id, no, title }]; prepared / unprepared: tasks that got / lost 커밋 준비됨, [{ id, no, title }]
   */
  async function sync(scopeRef, { tasks = null, force = null, deep = false, over = null, takeLocal = false } = {}) {
    const scope = s.resolveScope(scopeRef);
    const paused = { paused: true, live: [], out: [], notify: [], took: [], aside: [], solo: null, changed: 0, committed: [], prepared: [], unprepared: [] };
    if (s._commitMarker(scope)) return paused;
    return s._scopeLock(scope, `${scope.id}: 자동 반영`, async () => {
      if (s._commitMarker(scope)) return paused;
      const svn = await s.svn();
      const rec = read(scope);
      const stamp = wcStamp(scope);
      const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
      const active = (t) => t && t.status === 'active' && t.workPath && fs.existsSync(t.workPath);
      const ghost = (id, ent) => all.get(id) || { id, no: ent.no, title: '' };
      let changed = 0;
      let went = false; // files were taken out: folders may be empty now (tidy)
      let every = !tasks;
      // tasks that are no longer active: committed ones are SVN BASE now, the others go back out
      for (const [id, ent] of Object.entries(rec.tasks)) {
        const t = all.get(id);
        if (active(t)) continue;
        if (!t || t.status !== 'committed') { await takeOut(scope, svn, ghost(id, ent), ent); keep(rec, ent); went = true; }
        // committed: SVN BASE is the task's version now, the user's older one stays in the 보관본 list
        else for (const rel of Object.keys(ent.files || {})) delete rec.local[lk(rel)];
        delete rec.tasks[id];
        changed++;
      }
      for (const id of Object.keys(rec.out)) if (!active(all.get(id))) delete rec.out[id];
      if (force) {
        if (!active(all.get(force))) throw new Error('진행 중인 작업만 로컬에 반영할 수 있습니다.');
        if (rec.solo && rec.solo !== force) rec.solo = null; // another task was asked for: no task is alone any more
        delete rec.out[force];
        if (rec.tasks[force]) delete rec.tasks[force].held;
      }
      // one task alone: over when it is gone; while it lasts every other task is out
      if (rec.solo && !active(all.get(rec.solo))) rec.solo = null;
      if (!rec.solo) {
        for (const [id, o] of Object.entries(rec.out)) if (o.by === 'solo') { delete rec.out[id]; every = true; }
      } else {
        for (const [id, ent] of Object.entries(rec.tasks)) {
          if (id === rec.solo) continue;
          await takeOut(scope, svn, ghost(id, ent), ent);
          rec.out[id] = { no: ent.no, files: wanted(ent).sort(), by: 'solo', at: now() };
          delete rec.tasks[id];
          keep(rec, ent);
          went = true;
          changed++;
        }
      }
      const eligible = (id) => active(all.get(id)) && !rec.out[id] && (!rec.solo || rec.solo === id);
      const ids = new Set(every ? [...all.values()].filter(active).map((t) => t.id) : tasks);
      for (const [id, e] of Object.entries(rec.tasks)) if (e.wait && Object.keys(e.wait).length) ids.add(id);
      if (force) ids.add(force);
      // order: the task asked for, the live ones (oldest first), then the others by number
      const queue = [...ids].filter(eligible).sort((a, b) => {
        if (a === force) return -1;
        if (b === force) return 1;
        const la = rec.tasks[a];
        const lb = rec.tasks[b];
        if (la && lb) return String(la.since).localeCompare(String(lb.since));
        if (la || lb) return la ? -1 : 1;
        return all.get(a).no - all.get(b).no;
      });
      const runs = new Map();
      const notify = [];
      const aside = []; // the user's local changes a picked task replaced now
      const committed = [];
      const prepared = [];
      const unprepared = [];
      // 커밋 준비됨 is not asked for: a task has it while its changelist is what should be committed (notReady)
      const marks = async (sc) => {
        for (const [id, t] of all) {
          const e = rec.tasks[id];
          if (e && t.status === 'active') {
            const mine = wanted(e).map(lk);
            const b = (await liveRead.moved(s, sc, t, BASE_REF)).filter((rel) => mine.includes(lk(rel))).sort();
            if (b.length) e.behind = b; else delete e.behind;
          }
          const ok = t.status === 'active' && !notReady(e);
          const n = ok ? Object.keys(e.files).length : 0;
          if (ok ? t.prepared && t.prepared.files === n : !t.prepared) continue;
          if (!ok && t.status !== 'active') continue; // a mark of the commit that sets changes aside is not this one
          all.set(id, s._setPrepared(scope, id, ok ? { at: (t.prepared && t.prepared.at) || now(), files: n } : null));
          (ok ? prepared : unprepared).push({ id, no: t.no, title: t.title });
        }
      };
      const took = new Map(); // task -> files it gave up to the task the user picked
      const unsaved = new Set(store.unsavedFiles().map(key));
      // a file went back to SVN BASE: whoever waits for it is read (again)
      const free = (rel, by) => {
        for (const [tid, e] of Object.entries(rec.tasks)) if (tid !== by && Object.keys(e.wait || {}).some((r) => lk(r) === lk(rel))) queue.push(tid);
      };
      while (queue.length) {
        const id = queue.shift();
        if (!eligible(id) || (runs.get(id) || 0) >= 2) continue;
        runs.set(id, (runs.get(id) || 0) + 1);
        const t = all.get(id);
        const want = await desired(scope, t);
        if (!want) continue; // rebasing: as it is
        const prev = rec.tasks[id] || null;
        if (!want.size) {
          if (prev) {
            await takeOut(scope, svn, t, prev);
            delete rec.tasks[id];
            keep(rec, prev);
            went = true;
            for (const rel of Object.keys(prev.files || {})) free(rel, id);
            changed++;
          }
          continue;
        }
        let c = await claim(scope, svn, rec, id, want);
        if (force === id && Object.values(c.wait).some((o) => takeLocal || o !== 'local')) {
          for (const [rel, o] of Object.entries(c.wait)) if (takeLocal || o !== 'local') rec.pick[lk(rel)] = id;
          c = await claim(scope, svn, rec, id, want);
        }
        // files the user picked this task for: out of the task that has them (a hand edit of it goes to the 보관본 list)
        for (const x of c.take) {
          const oe = rec.tasks[x.from];
          await takeOut(scope, svn, ghost(x.from, oe), { files: { [x.rel]: oe.files[x.rel] }, dirs: [] });
          delete oe.files[x.rel];
          oe.wait = Object.assign(oe.wait || {}, { [x.rel]: id });
          if (!took.has(x.from)) took.set(x.from, []);
          took.get(x.from).push(x.rel);
          went = true;
          changed++;
        }
        for (const x of c.localTake) {
          const l = await setLocalAside(scope, svn, t, x.rel, x.item);
          rec.local[lk(x.rel)] = l;
          aside.push({ rel: x.rel, stash: l.stash });
          changed++;
        }
        const r = await putIn(scope, svn, t, c.mine, prev, unsaved, { look: deep || force === id || (stamp === null && !tasks), reput: force === id, over: over === id, stamp });
        changed += r.changed;
        if (r.tidy) went = true;
        const ent = r.ent;
        const mine = Object.keys(ent.files);
        if (mine.length && !Object.keys(c.wait).length && !ent.held && ent.svn && mine.every((rel) => ent.svn.includes(rel))) {
          // every file of it is in SVN BASE as the task has it: committed. Its record goes like that of any committed task
          all.set(id, await s._liveCommitted(scope, t, mine));
          for (const rel of mine) delete rec.local[lk(rel)];
          delete rec.tasks[id];
          keep(rec, ent);
          went = true;
          changed++;
          committed.push({ id, no: t.no, title: t.title });
          noteCommitted(scope, { id, no: t.no, title: t.title });
          for (const rel of mine) free(rel, id);
          continue;
        }
        if (Object.keys(c.wait).length) ent.wait = c.wait;
        if (!Object.keys(ent.files).length && !ent.wait) {
          delete rec.tasks[id];
          keep(rec, ent);
          // every file reverted by the user: out until the user puts the task in again
          if (ent.held) rec.out[id] = { no: t.no, files: ent.held, by: 'user', at: now() };
        } else rec.tasks[id] = ent;
        for (const rel of Object.keys((prev && prev.files) || {})) if (!ent.files[rel]) free(rel, id);
        // told once per collision, and not when the user chose it (picked the other task for the file)
        const fresh = Object.keys(c.wait).filter((rel) => !(prev && prev.wait && prev.wait[rel] !== undefined) && rec.pick[lk(rel)] !== c.wait[rel]).sort();
        if (fresh.length) {
          const withIds = [...new Set(fresh.map((rel) => c.wait[rel]))].sort();
          const sig = `${id}:${withIds.join(',')}:${fresh.join(',')}`;
          if (!rec.notified[sig]) {
            rec.notified[sig] = now();
            notify.push({ task: id, no: t.no, title: t.title, with: withIds.map((x) => (x === 'local' ? { local: true } : { id: x, no: all.get(x) ? all.get(x).no : null })), files: fresh });
          }
        }
      }
      const has = (k) => Object.values(rec.tasks).some((e) => Object.keys(e.files || {}).some((r) => lk(r) === k));
      // the user's local changes a picked task replaced: back once no task has the file any more
      for (const [k, l] of Object.entries(rec.local)) {
        if (has(k)) continue;
        delete rec.local[k];
        delete rec.pick[k]; // the file is the user's again: a task put back later waits for it like any other
        if (await restoreLocal(scope, svn, l)) changed++;
      }
      // a choice lasts while the picked task is there and still changes the file
      for (const [k, pid] of Object.entries(rec.pick)) {
        if (rec.out[pid] ? !active(all.get(pid)) : !wanted(rec.tasks[pid]).some((r) => lk(r) === k)) delete rec.pick[k];
      }
      if (went) await tidy(scope, svn, rec);
      sameWc(scope, rec, stamp);
      await marks(s.resolveScope(scope.id));
      write(scope, rec);
      // the SVN base moved with the commit: read it again (the other tasks are behind it now, svnWatch asks about a rebase)
      if (committed.length) {
        try { await s._snapshot(s.resolveScope(scope.id), {}); } catch (_) { /* read again by the next SVN check */ }
        await marks(s.resolveScope(scope.id));
        write(scope, rec);
      }
      if (changed) store.touchEvents({ scope: scope.id, live: changed });
      const title = (id) => (all.get(id) ? all.get(id).title : '');
      return {
        live: liveList(scope, rec, all), out: outList(rec, all), notify, solo: rec.solo, changed, committed, prepared, unprepared, aside,
        took: [...took].map(([id, files]) => ({ id, no: all.get(id) ? all.get(id).no : null, title: title(id), files: files.sort() })),
      };
    });
  }

  function liveList(scope, rec, all) {
    return Object.entries(rec.tasks).map(([id, e]) => ({ id, no: e.no, title: all.get(id) ? all.get(id).title : '', files: Object.keys(e.files || {}).length, held: (e.held || []).length, wait: Object.keys(e.wait || {}).length, since: e.since, prepared: !!(all.get(id) && all.get(id).prepared), behind: (e.behind || []).length }))
      .sort((a, b) => a.no - b.no);
  }
  function outList(rec, all) {
    return Object.entries(rec.out).map(([id, e]) => ({ id, no: e.no, title: all.get(id) ? all.get(id).title : '', with: e.with || [], files: e.files || [], by: e.by }))
      .sort((a, b) => a.no - b.no);
  }

  /** What is live in the scope now (reads one small file). live[].wait: files of the task that wait for another task or a local change. */
  function state(scopeRef) {
    const scope = s.resolveScope(scopeRef);
    const rec = read(scope);
    const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
    return { scope: scope.id, svnPath: scope.svnPath, paused: !!s._commitMarker(scope), solo: rec.solo, live: liveList(scope, rec, all), out: outList(rec, all) };
  }

  /** One task's place: 'live' (files / wait / held counts, waiting: { rel: who has it }) | 'out' (by 'user' | 'solo') | null. */
  function taskState(ref) {
    const { scope, task } = s.resolveTask(ref);
    const rec = read(scope);
    const e = rec.tasks[task.id];
    if (e) return { state: 'live', files: Object.keys(e.files || {}).length, held: (e.held || []).length, wait: Object.keys(e.wait || {}).length, waiting: e.wait || {} };
    if (rec.out[task.id]) return Object.assign({ state: 'out' }, rec.out[task.id]);
    return null;
  }

  /**
   * The working copy as 자동 반영 has it, for the 로컬 반영 screen: every file a task changes with who has it, and
   * the tasks. From the record alone (no process; a live file is read only when its time or size changed).
   * files[].cells: { <task id>: 'in' | 'edited' (in, edited by hand in the working copy since) | 'wait' | 'held'
   *   (reverted by the user) | 'out' }, owner: the task that has it | 'local' | null,
   * local: 'in' (the user's local change is there, tasks wait) | 'saved' (a picked task replaced it: in the 보관본 list)
   */
  function board(scopeRef) {
    const scope = s.resolveScope(scopeRef);
    const rec = read(scope);
    const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
    const rows = new Map();
    const row = (rel) => {
      if (!rows.has(lk(rel))) rows.set(lk(rel), { rel, cells: {}, owner: null, local: null, op: null, at: null });
      return rows.get(lk(rel));
    };
    const tasks = [];
    const info = (id, no) => ({ id, no, title: all.get(id) ? all.get(id).title : '', agent: all.get(id) && all.get(id).agent ? all.get(id).agent.state || null : null, prepared: !!(all.get(id) && all.get(id).prepared) });
    for (const [id, e] of Object.entries(rec.tasks)) {
      let n = 0;
      for (const [rel, f] of Object.entries(e.files || {})) {
        const h = hashOf(fromPosix(scope.svnPath, rel));
        const r = row(rel);
        r.cells[id] = (f.op === 'D' ? h !== null : h !== f.hash) ? 'edited' : 'in';
        Object.assign(r, { owner: id, op: f.op, at: f.at || null });
        n++;
      }
      for (const [rel, o] of Object.entries(e.wait || {})) {
        const r = row(rel);
        r.cells[id] = 'wait';
        if (o === 'local') Object.assign(r, { owner: 'local', local: 'in' });
      }
      for (const rel of e.held || []) row(rel).cells[id] = 'held';
      const total = wanted(e).length;
      tasks.push(Object.assign(info(id, e.no), { state: n === total ? 'live' : n ? 'part' : 'wait', in: n, total, wait: Object.keys(e.wait || {}).length, held: (e.held || []).length, behind: (e.behind || []).length, changelist: clOf(all.get(id) || { no: e.no }) }));
    }
    for (const [id, o] of Object.entries(rec.out)) {
      for (const rel of o.files || []) row(rel).cells[id] = 'out';
      tasks.push(Object.assign(info(id, o.no), { state: 'out', by: o.by, in: 0, total: (o.files || []).length, wait: 0, held: 0 }));
    }
    for (const k of Object.keys(rec.local)) if (rows.has(k)) rows.get(k).local = 'saved';
    const files = [...rows.values()].map((r) => Object.assign(r, { contested: Object.values(r.cells).filter((c) => c !== 'out').length + (r.local ? 1 : 0) > 1 }))
      .sort((a, b) => a.rel.localeCompare(b.rel));
    return { scope: scope.id, svnPath: scope.svnPath, paused: !!s._commitMarker(scope), solo: rec.solo, tasks: tasks.sort((a, b) => a.no - b.no), files };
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
        // with when it was written: the same file reverted again after it was put again is news
        if (f.op === 'D' ? h !== null : h !== f.hash) off.push(`${rel}:${h}:${f.at || ''}`);
      }
      if (off.length) out.push({ id, sig: `${e.put || ''}|${off.join('|')}` });
    }
    return out;
  }

  const busyError = () => new Error('로컬 반영 또는 커밋 준비 중에는 변경할 수 없습니다.');

  /**
   * The task whole (an agent's request, a task put in again): every file another task has moves to it. With a local
   * change of the user in the way it cannot be whole, so nothing is taken from the other tasks either (blockedBy),
   * unless the user said yes to that too (`local`): their versions of those files go to the 보관본 list (r.aside)
   * and come back when the task leaves the file.
   */
  async function switchTo(ref, { local = false } = {}) {
    const { scope, task } = s.resolveTask(ref);
    const p = await plan(task.id);
    if (p.state === 'local' && !local) {
      const st = state(scope.id);
      return { live: st.live, out: st.out, notify: [], took: [], aside: [], solo: st.solo, changed: 0, ok: false, blockedBy: { with: p.with.map((x) => (x.local ? 'local' : x.id)), files: p.files } };
    }
    const r = await sync(scope.id, { tasks: [task.id], force: task.id, takeLocal: local });
    const me = r.live.find((x) => x.id === task.id);
    const ok = !r.paused && !!me && !me.wait && !me.held;
    const w = !ok && me ? taskState(task.id).waiting || {} : {};
    return Object.assign(r, { ok, blockedBy: ok || !me ? null : { with: [...new Set(Object.values(w))].sort(), files: Object.keys(w).sort() } });
  }

  /** The user picks this task for one file: it moves over from the task (or the user's local change) that has it. */
  async function pick(ref, rel) {
    const { scope, task } = s.resolveTask(ref);
    if (s._commitMarker(scope)) throw busyError();
    await s._scopeLock(scope, `${scope.id}: 자동 반영 선택`, async () => {
      const rec = read(scope);
      const e = rec.tasks[task.id];
      if (!wanted(e).some((r) => lk(r) === lk(rel))) throw new Error('이 작업이 변경한 파일이 아닙니다.');
      rec.pick[lk(rel)] = task.id;
      if (e.held) { e.held = e.held.filter((r) => lk(r) !== lk(rel)); if (!e.held.length) delete e.held; }
      write(scope, rec);
    });
    return sync(scope.id, { tasks: [task.id], deep: true });
  }

  /** The user picks this task for every file it waits for (and the ones reverted by hand are put again). */
  async function win(ref) {
    const { scope, task } = s.resolveTask(ref);
    if (s._commitMarker(scope)) throw busyError();
    await s._scopeLock(scope, `${scope.id}: 자동 반영 선택`, async () => {
      const rec = read(scope);
      const e = rec.tasks[task.id];
      if (!e) return;
      for (const rel of Object.keys(e.wait || {})) rec.pick[lk(rel)] = task.id;
      delete e.held;
      write(scope, rec);
    });
    return sync(scope.id, { tasks: [task.id], deep: true });
  }

  /** The user wants their own local change of the file back (a picked task replaced it): the task waits for it again. */
  async function pickLocal(scopeRef, rel) {
    const scope = s.resolveScope(scopeRef);
    if (s._commitMarker(scope)) throw busyError();
    return s._scopeLock(scope, `${scope.id}: 자동 반영 선택`, async () => {
      const rec = read(scope);
      const k = lk(rel);
      const l = rec.local[k];
      if (!l) throw new Error('보관한 로컬 변경이 없습니다.');
      const svn = await s.svn();
      const stamp = wcStamp(scope);
      const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
      for (const [id, e] of Object.entries(rec.tasks)) {
        const mine = Object.keys(e.files || {}).find((r) => lk(r) === k);
        if (mine) {
          await takeOut(scope, svn, all.get(id) || { id, no: e.no, title: '' }, { files: { [mine]: e.files[mine] }, dirs: [] });
          delete e.files[mine];
          e.wait = Object.assign(e.wait || {}, { [mine]: 'local' });
        } else for (const r of Object.keys(e.wait || {})) if (lk(r) === k) e.wait[r] = 'local';
      }
      delete rec.pick[k];
      delete rec.local[k];
      const restored = await restoreLocal(scope, svn, l);
      sameWc(scope, rec, stamp);
      write(scope, rec);
      store.touchEvents({ scope: scope.id, live: 'local' });
      return { restored };
    });
  }

  /** The user takes this task out of the working copy; it stays out until they put it in again (putBack, switchTo). */
  async function takeBack(ref) {
    const { scope, task } = s.resolveTask(ref);
    if (s._commitMarker(scope)) throw new Error('로컬 반영 또는 커밋 준비 중에는 뺄 수 없습니다.');
    const r = await s._scopeLock(scope, `${scope.id}: 자동 반영 빼기`, async () => {
      const rec = read(scope);
      const stamp = wcStamp(scope);
      let stash = null;
      const files = rec.tasks[task.id] ? wanted(rec.tasks[task.id]).sort() : (rec.out[task.id] && rec.out[task.id].files) || [];
      if (rec.tasks[task.id]) {
        const svn = await s.svn();
        const ent = rec.tasks[task.id];
        stash = await takeOut(scope, svn, task, ent);
        delete rec.tasks[task.id];
        keep(rec, ent);
        await tidy(scope, svn, rec);
      }
      rec.out[task.id] = { no: task.no, files, by: 'user', at: now() };
      if (rec.solo === task.id) rec.solo = null;
      if (task.prepared) s._setPrepared(scope, task.id, null);
      sameWc(scope, rec, stamp);
      write(scope, rec);
      store.touchEvents({ scope: scope.id, task: task.id, live: 'out' });
      return { task: task.id, stash };
    });
    await sync(scope.id, { tasks: [] }); // the tasks that waited for its files; the user's local changes it had replaced
    return r;
  }

  /**
   * A task the user took out goes in again, like any other task (files another task has wait); the files of a live
   * task the user reverted in the working copy are put again.
   */
  async function putBack(ref) {
    const { scope, task } = s.resolveTask(ref);
    if (s._commitMarker(scope)) throw busyError();
    await s._scopeLock(scope, `${scope.id}: 자동 반영`, async () => {
      const rec = read(scope);
      const e = rec.tasks[task.id];
      if (rec.out[task.id] && rec.out[task.id].by === 'user') delete rec.out[task.id];
      else if (e && e.held) delete e.held;
      else return;
      write(scope, rec);
    });
    return sync(scope.id, { tasks: [task.id], deep: true });
  }

  /** One task alone on the working copy (every other task is out while it lasts); null: every task again. */
  async function setSolo(ref, scopeRef = null) {
    const scope = ref ? s.resolveTask(ref).scope : s.resolveScope(scopeRef);
    if (s._commitMarker(scope)) throw busyError();
    await s._scopeLock(scope, `${scope.id}: 자동 반영`, async () => {
      const rec = read(scope);
      if (ref) {
        const { task } = s.resolveTask(ref);
        if (task.status !== 'active') throw new Error('진행 중인 작업만 로컬에 반영할 수 있습니다.');
        rec.solo = task.id;
        delete rec.out[task.id];
      } else rec.solo = null;
      write(scope, rec);
    });
    return sync(scope.id, { deep: true });
  }

  /**
   * 커밋 준비됨 comes by itself (sync: `marks`). This is what the user does when it did not: files of the task that
   * are not its own on the working copy (another task has them, the user changed them locally, reverted them, or
   * edited the live file there) become the task's with `take` (the other task waits for them, the user's version
   * goes to the 보관본 list; a local change comes back by itself when the task leaves the file).
   *   - behind the SVN base, and a file of it changed in SVN since: { ok: false, reason: 'behind', files } (rebase)
   *   - such files, without `take`: { ok: false, reason: 'overlap', wait, held, edited }
   *   - ok: { ok: true, changelist, files } (the task has the mark now), done: found committed instead
   * Nothing is committed to git here: worktree changes not in git are on the working copy like the others, and go
   * into git when the SVN commit is found (service._liveCommitted).
   */
  async function prepare(ref, { take = false } = {}) {
    const { scope, task } = s.resolveTask(ref);
    if (task.status !== 'active') throw new Error('진행 중인 작업만 커밋할 수 있습니다.');
    if (s._commitMarker(scope)) throw busyError();
    s._assertNoUnsavedWcOfTask(task.id, '작업 파일을 반영하지');
    // the working copy was updated since svnwt read it (svn update in TortoiseSVN): read the SVN base again first
    if ((await s.wcRevision(scope.id)).changed) await s.refreshScope(scope.id);
    // behind the SVN base, and a file of it changed in SVN since: nothing is taken for it before the rebase (the file
    // would get the task's content, made from the old one)
    const mine = wanted(read(scope).tasks[task.id]).map(lk);
    const behind = (await liveRead.moved(s, s.resolveScope(scope.id), task, BASE_REF)).filter((rel) => mine.includes(lk(rel))).sort();
    if (behind.length) return { ok: false, reason: 'behind', files: behind, committed: [] };
    if (take) {
      await s._scopeLock(scope, `${scope.id}: 자동 반영 선택`, async () => {
        const rec = read(scope);
        const e = rec.tasks[task.id];
        if (!e) return;
        for (const rel of Object.keys(e.wait || {})) rec.pick[lk(rel)] = task.id;
        write(scope, rec);
      });
    }
    const r = await sync(scope.id, { tasks: [task.id], deep: true, force: take ? task.id : null, over: take ? task.id : null });
    if (r.paused) throw busyError();
    // committed: every task the sync found committed (the window tells them); done: this one is among them
    if (r.committed.some((x) => x.id === task.id)) return { ok: true, done: true, task: task.id, committed: r.committed };
    const rec = read(scope);
    const e = rec.tasks[task.id];
    const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
    const named = (x) => (x === 'local' ? { local: true } : { id: x, no: all.get(x) ? all.get(x).no : null, title: all.get(x) ? all.get(x).title : '' });
    if (!e) {
      const o = rec.out[task.id];
      if (!o) throw new Error('커밋할 변경이 없습니다.');
      return { ok: false, reason: 'overlap', wait: [], held: o.files || [], edited: [], out: o.by, solo: o.by === 'solo' && rec.solo ? named(rec.solo) : null, committed: r.committed };
    }
    if ((e.behind || []).length) return { ok: false, reason: 'behind', files: e.behind, committed: r.committed };
    const wait = Object.entries(e.wait || {}).map(([rel, o]) => ({ rel, with: named(o) })).sort((x, y) => x.rel.localeCompare(y.rel));
    const edited = Object.entries(e.files || {}).filter(([rel, f]) => { const h = hash(readOrNull(fromPosix(scope.svnPath, rel))); return f.op === 'D' ? h !== null : h !== f.hash; }).map(([rel]) => rel).sort();
    if (wait.length || (e.held || []).length || edited.length) return { ok: false, reason: 'overlap', wait, held: e.held || [], edited, committed: r.committed };
    const files = Object.keys(e.files).sort();
    return { ok: true, task: task.id, changelist: e.cl || clOf(all.get(task.id) || task), files, took: r.took, local: files.filter((rel) => rec.local[lk(rel)]), committed: r.committed };
  }

  /** Take every live task out (the feature turned off); the user's local changes that tasks had replaced come back. */
  async function clear(scopeRef) {
    const scope = s.resolveScope(scopeRef);
    if (s._commitMarker(scope)) return { paused: true };
    return s._scopeLock(scope, `${scope.id}: 자동 반영 끄기`, async () => {
      const rec = read(scope);
      const svn = await s.svn();
      const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
      const cleared = Object.keys(rec.tasks).length;
      for (const [id, ent] of Object.entries(rec.tasks)) { await takeOut(scope, svn, all.get(id) || { id, no: ent.no, title: '' }, ent); keep(rec, ent); }
      rec.tasks = {};
      for (const t of all.values()) if (t.prepared) s._setPrepared(scope, t.id, null);
      await tidy(scope, svn, rec);
      for (const l of Object.values(rec.local)) await restoreLocal(scope, svn, l);
      fs.rmSync(file(scope), { force: true });
      store.touchEvents({ scope: scope.id, live: 'cleared' });
      return { cleared };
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
  async function request({ kind, on = null, task = null, why = null, with: withList = [], files = [], localFiles = [] }) {
    const t = task ? s.resolveTask(task).task : null;
    return editControl((c) => {
      const same = (x) => OPEN.includes(x.status) && x.kind === kind && (kind === 'set' ? true : x.task === t.id);
      let it = c.items.find((x) => same(x) && (kind !== 'set' || x.on === !!on));
      // the other way round, still waiting: the newer wish wins
      for (const x of c.items.filter((y) => same(y) && y !== it)) Object.assign(x, { status: 'cancelled', reason: '새 요청으로 바뀜', endedAt: now() });
      if (!it) {
        it = { id: `${Date.now().toString(36)}-${kind}${t ? `-${t.no}` : ''}`, kind, status: 'queued', at: now() };
        if (kind === 'set') it.on = !!on;
        else Object.assign(it, { task: t.id, scope: t.scopeId, no: t.no, title: t.title, why, with: withList, files, ...(localFiles.length ? { localFiles } : {}) });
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
   * What having the task whole on the working copy would take, with nothing changed:
   *   live (it is there, every file) | free (nothing in the way) | tasks (other tasks have files it changes: those
   *   files would move to it; or another task is alone there: `solo`) | local (the user's own local change is in
   *   the way of some files: it cannot be whole) | excluded (the user took it out, or reverted files of it) |
   *   paused (로컬 반영 / 커밋 준비 holds the working copy) | unreadable (the worktree is in a rebase) |
   *   empty (the task changes nothing yet)
   * with / files: who has which of its files (localFiles: the ones the user's local change has). The rest of the
   * task is on the working copy already.
   */
  async function plan(ref) {
    const { scope, task } = s.resolveTask(ref);
    if (task.status !== 'active') throw new Error('진행 중인 작업만 로컬에 반영할 수 있습니다.');
    if (s._commitMarker(scope)) return { state: 'paused' };
    const rec = read(scope);
    const want = await desired(scope, task);
    if (!want) return { state: 'unreadable' };
    if (!want.size) return { state: 'empty' };
    const all = new Map(s._listTaskFiles(scope).map((t) => [t.id, t]));
    const named = (x) => (x === 'local' ? { local: true } : { id: x, no: all.get(x) ? all.get(x).no : null, title: all.get(x) ? all.get(x).title : '' });
    if (rec.solo && rec.solo !== task.id) return { state: 'tasks', solo: true, with: [named(rec.solo)], files: [] };
    const c = await claim(scope, await s.svn(), rec, task.id, want);
    const owners = [...new Set(Object.values(c.wait))].sort();
    const files = Object.keys(c.wait).sort();
    if (owners.includes('local')) return { state: 'local', with: owners.map(named), files, localFiles: files.filter((rel) => c.wait[rel] === 'local') };
    if (owners.length) return { state: 'tasks', with: owners.map(named), files };
    if (rec.out[task.id]) return { state: 'excluded', with: [], files: [] };
    // files of it the user reverted in the working copy: putting them again is the user's to allow, like a task taken out
    const held = (rec.tasks[task.id] && rec.tasks[task.id].held) || [];
    if (held.length) return { state: 'excluded', with: [], files: held };
    return { state: rec.tasks[task.id] ? 'live' : 'free', with: [], files: [] };
  }

  /**
   * An agent wants the task on the working copy. Nothing in the way, or the user told it to (`asked`): done here.
   * Else a switch that takes other tasks out (or puts back a task the user took out) is the user's to allow: a window
   * asks, and this waits. The user's own local changes in the way are replaced only after the user said yes in a
   * window, whatever the agent was told (setAside: their copies in the 보관본 list).
   * state: live | off | paused | unreadable | empty | local | queued | asking | rejected | failed
   */
  async function applyFor(ref, { asked = false, timeoutSec = 60 } = {}) {
    const { scope, task } = s.resolveTask(ref);
    if (!enabled()) return { ok: false, state: 'off' };
    const p = await plan(task.id);
    if (['paused', 'unreadable', 'empty'].includes(p.state)) return Object.assign({ ok: false }, p);
    if (p.state !== 'local' && (asked || p.state === 'live' || p.state === 'free')) {
      const r = await switchTo(task.id);
      if (r.paused) return { ok: false, state: 'paused' };
      if (!r.ok) return { ok: false, state: r.blockedBy && r.blockedBy.with.includes('local') ? 'local' : 'failed', with: r.blockedBy ? r.blockedBy.with : [], files: r.blockedBy ? r.blockedBy.files : [] };
      const me = r.live.find((x) => x.id === task.id);
      return { ok: true, state: 'live', files: me.files, tookOut: r.took.map((x) => ({ id: x.id, no: x.no, title: x.title, files: x.files })), setAside: [] };
    }
    const it = await request({ kind: 'apply', task: task.id, why: p.state, with: p.with, files: p.files, localFiles: p.localFiles || [] });
    const done = await waitRequest(it.id, { timeoutSec });
    if (done.status === 'done') return { ok: true, state: 'live', files: done.liveFiles, tookOut: done.tookOut || [], setAside: done.setAside || [], request: done.id };
    return { ok: false, state: done.status, request: done.id, reason: done.reason || null, with: p.with, files: p.files, ...(p.localFiles ? { localFiles: p.localFiles } : {}) };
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
    sync, state, taskState, board, switchTo, pick, pickLocal, win, takeBack, putBack, setSolo, clear, desired, offInWc, prepare, wcStamp, clOf, _read: read, BASE_REF,
    takeCommitted,
    enabled, setEnabled, request, requestItem, claimRequest, finishRequest, waitRequest, plan, applyFor, setFor,
  };
}

/** The scope's live.json as it is (one small file; null when nothing is live). */
function liveRecord(scope) { const r = store.readJson(path.join(scope.home, 'live.json'), null); return r ? normalize(r) : null; }

module.exports = { createLive, liveRecord, wanted, notReady, editedOf };
