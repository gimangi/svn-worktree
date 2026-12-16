'use strict';
/**
 * Testing a task on the local site (the site / app that runs from the SVN working copy) while 자동 반영 has it there.
 * Before 자동 반영 an agent had to reserve the working copy (svnwt_test_request / _wait / _release); now the task's
 * files are there as its worktree has them, so a test needs no step of svnwt's. What is here:
 *   - before a test (`before`, in the results of svnwt_live_state and svnwt_test_request): the site's address, what
 *     changed on the working copy since the last build svnwt ran, which other tasks are there, where one-off test
 *     files go. An agent had to ask for or guess each of these.
 *   - with a run (`snapshot`, kept by service.attachArtifacts): where it was tested, the address, the other tasks that
 *     were on the working copy, the files of the task that were not, and the task's content (`state`).
 *   - `isStale`: a run is about the task as it is now while the content is the same. The commit does not tell with
 *     자동 반영: a test sees uncommitted edits, and committing what was tested changes nothing.
 *
 * The address comes from IIS's own configuration when a site there runs from this working copy (iisSites), else from
 * what the user told an agent (svnwt_local_site_set) or the project files name.
 *
 * Scope data: scope.localSite (the address, saved by an agent once the user gave it: svnwt_local_site_set),
 * <scope home>/builds/last.json (the last build of the working copy), <scope home>/tasks/<id>.test (test files).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const liveRead = require('./liveRead');
const { decode } = require('./proc');
const { liveRecord, wanted } = require('./live');

const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');
const lk = (s) => String(s).toLowerCase();
const statKey = (p) => { try { const s = fs.statSync(p); return `${s.mtimeMs}:${s.size}`; } catch (_) { return '-'; } };
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; } };
const MEDIA = /\.(png|jpe?g|gif|webp|webm|mp4)$/i;

// ------------------------------------------------------------ the site's address

/** http(s)://host[:port][/path], no query; null when it is not such an address. */
function cleanUrl(u) {
  const s = String(u || '').trim();
  if (!/^https?:\/\/[^\s/?#]+/i.test(s)) return null;
  return s.replace(/[?#].*$/, '');
}

const SKIP = /^(\.svn|\.git|\.vs|\.idea|bin|obj|node_modules|packages|bower_components|TestResults|PrecompiledWeb)$/i;
const found = new Map(); // scope id -> { at, list }

// ---- IIS's own configuration: which site runs from which folder, and where it listens

/** %windir%\System32\inetsrv\config\applicationHost.config (SVNWT_IIS_CONFIG: another file, for tests). */
const iisConfigFile = () => process.env.SVNWT_IIS_CONFIG || path.join(process.env.windir || process.env.SystemRoot || 'C:\\Windows', 'System32', 'inetsrv', 'config', 'applicationHost.config');
const xmlText = (s) => String(s).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attrs = (s) => { const o = {}; const re = /([\w:.-]+)\s*=\s*"([^"]*)"/g; for (let m = re.exec(s); m; m = re.exec(s)) o[m[1]] = xmlText(m[2]); return o; };
const expandEnv = (p) => String(p).replace(/%([^%]+)%/g, (all, n) => { const k = Object.keys(process.env).find((x) => lk(x) === lk(n)); return k ? process.env[k] : all; });
/** A folder as one string to compare: links resolved when it exists, lower case, no trailing separator. */
const realDir = (p) => { let r = path.resolve(p); try { r = fs.realpathSync.native(r); } catch (_) { /* not there: as written */ } return lk(r).replace(/[\\/]+$/, ''); };
const below = (child, parent) => child === parent || child.startsWith(parent + path.sep);
const joinUrl = (...parts) => '/' + parts.map((x) => String(x || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');

/** http://host[:port] of an IIS binding ("ip:port:host header"); null for another protocol (net.tcp …). */
function bindingUrl(protocol, info) {
  const proto = lk(protocol);
  if (proto !== 'http' && proto !== 'https') return null;
  const m = /^(.*):(\d+):([^:]*)$/.exec(String(info || ''));
  if (!m) return null;
  const ip = m[1].replace(/^\[|\]$/g, '');
  // a host header: only requests with that name reach the site; else any name does, so this PC's own
  const host = m[3] || (!ip || ip === '*' || ip === '0.0.0.0' || ip === '127.0.0.1' || ip === '::' || ip === '::1' ? 'localhost' : ip.includes(':') ? `[${ip}]` : ip);
  const port = Number(m[2]);
  return `${proto}://${host}${port === (proto === 'http' ? 80 : 443) ? '' : `:${port}`}`;
}

let iisRead = null; // { key, value }
/**
 * Every folder an IIS site serves: [{ site, path (application + virtual directory), dir, base (http://host[:port]) }].
 * state: 'ok' | 'none' (no IIS on this PC) | 'unreadable' (the file is there but this process may not read it: it is
 * readable by administrators only on a default installation). Read again only when the file changed.
 */
function iisSites() {
  const file = iisConfigFile();
  const key = `${file}|${statKey(file)}`;
  if (iisRead && iisRead.key === key) return iisRead.value;
  let text = null;
  let state = 'ok';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { state = e && e.code === 'ENOENT' ? 'none' : 'unreadable'; }
  const list = [];
  if (text !== null) {
    const body = text.replace(/<!--[\s\S]*?-->/g, '');
    const siteRe = /<site\b([^>]*)>([\s\S]*?)<\/site>/gi;
    for (let sm = siteRe.exec(body); sm; sm = siteRe.exec(body)) {
      const name = attrs(sm[1]).name || '';
      const bases = [];
      const bRe = /<binding\b([^>]*?)\/?>/gi;
      for (let b = bRe.exec(sm[2]); b; b = bRe.exec(sm[2])) { const a = attrs(b[1]); const u = bindingUrl(a.protocol, a.bindingInformation); if (u) bases.push(u); }
      // a site that has https is used through https (the user, 2026-12-16)
      const base = bases.find((u) => u.startsWith('https://')) || bases[0];
      if (!base) continue;
      const appRe = /<application\b([^>]*)>([\s\S]*?)<\/application>/gi;
      for (let am = appRe.exec(sm[2]); am; am = appRe.exec(sm[2])) {
        const app = attrs(am[1]).path || '/';
        const vRe = /<virtualDirectory\b([^>]*?)\/?>/gi;
        for (let v = vRe.exec(am[2]); v; v = vRe.exec(am[2])) {
          const a = attrs(v[1]);
          if (a.physicalPath) list.push({ site: name, path: joinUrl(app, a.path), dir: expandEnv(a.physicalPath), base });
        }
      }
    }
  }
  iisRead = { key, value: { state, list } };
  return iisRead.value;
}

/**
 * The IIS sites that run from the scope's working copy: the folder a site (an application, a virtual directory of it)
 * serves is the scope folder or one below it, or the scope folder is below it (then the address goes down to it).
 * A folder inside another one of the same site is a part of it (an application under it) and is left out.
 * @returns {{state: string, list: Array<{url:string, kind:'iisSite', from:string}>}}
 */
function iisFor(scope) {
  const { state, list } = iisSites();
  const wc = realDir(scope.svnPath);
  const hits = [];
  for (const x of list) {
    const dir = realDir(x.dir);
    if (below(dir, wc)) hits.push({ dir, url: x.base + (x.path === '/' ? '' : x.path), x });
    else if (below(wc, dir)) hits.push({ dir: wc, url: x.base + joinUrl(x.path, path.relative(dir, wc)), x });
  }
  const top = hits.filter((h) => !hits.some((o) => o !== h && o.x.site === h.x.site && o.dir !== h.dir && below(h.dir, o.dir)));
  const out = [];
  for (const h of top) if (!out.some((o) => lk(o.url) === lk(h.url))) out.push({ url: h.url, kind: 'iisSite', from: `IIS site "${h.x.site}"${h.x.path === '/' ? '' : ` ${h.x.path}`} (${h.x.dir})` });
  return { state, list: out };
}

/**
 * Addresses the project files name for the site, IIS first: a web application project's IISUrl (*.csproj / *.vbproj
 * and their .user files), a web site project listed in a .sln by its address, launchSettings.json of an ASP.NET Core
 * project. Looked for in the scope folder (6 levels, 4000 folders) and the folders above it up to the working copy
 * root; asked for by an agent before a test, kept for 10 minutes.
 * @returns {Promise<Array<{url:string, kind:'iis'|'iisExpress'|'project', from:string}>>} from: the file, relative to the scope folder
 */
async function detectSites(service, scopeRef) {
  const scope = service.resolveScope(scopeRef);
  const hit = found.get(scope.id);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
  const out = [];
  const add = (url, kind, file) => {
    const u = cleanUrl(url);
    if (u && !out.some((x) => lk(x.url) === lk(u))) out.push({ url: u, kind, from: path.relative(scope.svnPath, file) });
  };
  const project = (file) => {
    const text = readText(file);
    if (!text) return;
    const m = /<IISUrl>\s*([^<\s]+)\s*<\/IISUrl>/i.exec(text);
    const custom = /<UseCustomServer>\s*true\s*<\/UseCustomServer>/i.test(text) && /<CustomServerUrl>\s*([^<\s]+)\s*<\/CustomServerUrl>/i.exec(text);
    if (custom) add(custom[1], 'iis', file);
    if (m) add(m[1], /<UseIISExpress>\s*true\s*<\/UseIISExpress>/i.test(text) ? 'iisExpress' : 'iis', file);
  };
  const solution = (file) => {
    const text = readText(file);
    if (!text) return;
    // a web site project on IIS: Project("{E24C65DC-…}") = "http://localhost/Site/", "http://localhost/Site", "{…}"
    const re = /^Project\("\{E24C65DC-7377-472B-9ABA-BC803B73C61A\}"\)\s*=\s*"[^"]*",\s*"(https?:\/\/[^"]+)"/gim;
    for (let m = re.exec(text); m; m = re.exec(text)) add(m[1], 'iis', file);
  };
  const launch = (file) => {
    let j = null;
    try { j = JSON.parse(String(readText(file) || '').replace(/^﻿/, '')); } catch (_) { return; }
    if (!j) return;
    const iis = j.iisSettings || {};
    if (iis.iis && iis.iis.applicationUrl) add(iis.iis.applicationUrl, 'iis', file);
    if (iis.iisExpress && iis.iisExpress.applicationUrl) add(iis.iisExpress.applicationUrl, 'iisExpress', file);
    for (const p of Object.values(j.profiles || {})) for (const u of String((p && p.applicationUrl) || '').split(';')) add(u, 'project', file);
  };
  const look = async (dir) => {
    let ents = [];
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { return []; }
    for (const e of ents) {
      if (!e.isFile()) continue;
      if (/\.(cs|vb)proj(\.user)?$/i.test(e.name)) project(path.join(dir, e.name));
      else if (/\.sln$/i.test(e.name)) solution(path.join(dir, e.name));
    }
    if (ents.some((e) => e.isDirectory() && lk(e.name) === 'properties')) launch(path.join(dir, 'Properties', 'launchSettings.json'));
    return ents.filter((e) => e.isDirectory() && !SKIP.test(e.name) && !e.name.startsWith('.')).map((e) => path.join(dir, e.name));
  };
  let level = [scope.svnPath];
  let seen = 0;
  for (let depth = 0; level.length && depth <= 6 && seen < 4000; depth++) {
    const next = [];
    for (const dir of level) { if (++seen > 4000) break; next.push(...(await look(dir))); }
    level = next;
  }
  const top = lk(path.resolve(scope.wcRoot || scope.svnPath));
  for (let d = path.dirname(scope.svnPath); lk(path.resolve(d)).startsWith(top) && path.dirname(d) !== d; d = path.dirname(d)) await look(d);
  const order = { iis: 0, iisExpress: 1, project: 2 };
  const list = out.sort((a, b) => order[a.kind] - order[b.kind]);
  found.set(scope.id, { at: Date.now(), list });
  return list;
}

/**
 * The local site's address: the one saved for the scope; else the IIS site that runs from this working copy, when
 * IIS's configuration can be read and has one (several: offered, not picked); else the one the project files name
 * when they name one IIS address (or a single address of any kind).
 * { url, source: 'saved' | <IIS site> | <file> | null, candidates?, iis: 'ok' | 'none' | 'unreadable' }
 */
async function site(service, scopeRef) {
  const scope = service.resolveScope(scopeRef);
  if (scope.localSite) return { url: scope.localSite, source: 'saved' };
  const iisCfg = iisFor(scope);
  if (iisCfg.list.length === 1) return { url: iisCfg.list[0].url, source: iisCfg.list[0].from, iis: iisCfg.state };
  if (iisCfg.list.length) return { url: null, source: null, candidates: iisCfg.list.slice(0, 8), iis: iisCfg.state };
  const r = await siteOfProject(service, scope);
  return Object.assign(r, { iis: iisCfg.state });
}

async function siteOfProject(service, scope) {
  const list = await detectSites(service, scope.id);
  const iis = list.filter((x) => x.kind === 'iis');
  const one = iis.length === 1 ? iis[0] : list.length === 1 ? list[0] : null;
  if (one) return { url: one.url, source: one.from };
  return { url: null, source: null, ...(list.length ? { candidates: list.slice(0, 8) } : {}) };
}

/** Save (or with '' / null forget) the scope's local site address. */
function setSite(service, scopeRef, url) {
  const scope = service.resolveScope(scopeRef);
  const u = url === null || url === undefined || String(url).trim() === '' ? null : cleanUrl(url);
  if (url && !u && String(url).trim()) throw new Error('url must be an http:// or https:// address.');
  if (u) scope.localSite = u; else delete scope.localSite;
  service._saveScope(scope);
  found.delete(scope.id);
  return { scope: scope.id, localSite: u };
}

// ------------------------------------------------------------ the last build of the working copy

const buildFile = (scope) => path.join(scope.home, 'builds', 'last.json');
/** service.runLocalBuild ran (whoever asked: the user's 빌드, an agent, 로컬 반영). */
function noteBuild(scope, b) {
  try { store.writeJson(buildFile(scope), { at: new Date().toISOString(), ok: !!b.ok, code: b.code, ms: b.ms }); } catch (_) { /* the next test asks for a build */ }
}
function lastBuild(scope) { return store.readJson(buildFile(scope), null); }

// ------------------------------------------------------------ the task's content

const states = new Map(); // task id -> { sig, state, at }
/**
 * What the task changes, as its worktree is now (uncommitted edits and new files too), as one hash: the same content
 * gives the same hash whatever is committed. No git while the window's watcher saw no change in the worktree
 * (src/core/liveRead.js), and a file is read only when its time or size changed. null: cannot tell now (no worktree,
 * a rebase in progress).
 * @param {{skip?: string[], maxAgeMs?: number}} opts skip: scope-relative files that do not count (a screenshot saved
 *   in the worktree); maxAgeMs: how old the answer may be (a screen that refreshes often, in a window that does not
 *   watch the worktree: git is asked at most that often)
 */
async function stateOf(service, scope, task, { skip = [], maxAgeMs = 0 } = {}) {
  if (!task || !task.workPath || !fs.existsSync(task.workPath)) return null;
  const last = states.get(task.id);
  if (maxAgeMs > 0 && !skip.length && last && Date.now() - last.at < maxAgeMs) return last.state;
  const gd = service._wtGitDir(task.workPath);
  if (!gd || ['rebase-merge', 'rebase-apply', 'MERGE_HEAD'].some((f) => fs.existsSync(path.join(gd, f)))) return null;
  const { BASE_REF } = require('./service');
  const list = await liveRead.list(service, scope, task, gd, BASE_REF);
  if (!list) return null;
  const out = new Set(skip.map(lk));
  const rows = list.filter(([rel]) => !out.has(lk(rel))).map(([rel, op]) => ({ rel, op, abs: path.join(task.workPath, ...rel.split('/')) })).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const sig = rows.map((r) => `${r.rel}:${r.op}:${r.op === 'D' ? '' : statKey(r.abs)}`).join('|');
  const hit = states.get(task.id);
  if (hit && hit.sig === sig && !skip.length) { hit.at = Date.now(); return hit.state; }
  const h = crypto.createHash('sha1');
  for (const r of rows) {
    let c = '';
    if (r.op !== 'D') { try { c = sha1(fs.readFileSync(r.abs)); } catch (_) { return null; } } // being written: ask again
    h.update(`${r.rel}\0${r.op}\0${c}\n`);
  }
  const state = h.digest('hex');
  if (!skip.length) states.set(task.id, { sig, state, at: Date.now() });
  return state;
}

/**
 * Was the task changed since this run? true / false, or null when it cannot be told (a run of a task whose worktree
 * is gone that was tested with uncommitted edits).
 * @param {object} run a run of listArtifacts
 * @param {{tip:string|null, state:string|null}} cur the task now: its branch tip and stateOf
 */
function isStale(run, { tip = null, state = null } = {}) {
  if (run.state && state) return run.state !== state;
  if (run.state && run.uncommitted) return null;
  return !!run.commit && run.commit !== tip; // runs of 0.5.32 and before: the commit is all they have
}

// ------------------------------------------------------------ a test

/** Folder for one-off test scripts and screenshots of a task: outside its worktree, where 자동 반영 does not look. */
function testDir(scope, task) { return path.join(scope.home, 'tasks', `${task.id}.test`); }

/** Images / videos in the task's test folder (what svnwt_task_attach_screenshots takes when given no paths). */
function testMedia(scope, task) {
  const out = [];
  const walk = (d, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      // not a browser profile kept there for a headless screenshot (its cache holds images too)
      if (e.isDirectory()) { if (depth < 6 && e.name !== 'node_modules' && e.name !== 'trace' && !fs.existsSync(path.join(p, 'Local State'))) walk(p, depth + 1); } else if (MEDIA.test(e.name)) out.push(p);
    }
  };
  walk(testDir(scope, task), 0);
  return out;
}

/** The tasks 자동 반영 has on the scope's working copy besides this one, and this task's files that are not there. */
function onWorkingCopy(service, scope, task) {
  const rec = liveRecord(scope);
  if (!rec || service._commitMarker(scope)) return { live: false, others: [], missing: [] };
  const titles = new Map(service._listTaskFiles(scope).map((t) => [t.id, t.title]));
  const me = rec.tasks[task.id];
  const others = Object.entries(rec.tasks).filter(([id, e]) => id !== task.id && Object.keys(e.files || {}).length)
    .map(([id, e]) => ({ no: e.no, title: titles.get(id) || '', files: Object.keys(e.files).length })).sort((a, b) => a.no - b.no);
  const missing = me ? wanted(me).filter((rel) => !(me.files || {})[rel]).sort() : [];
  return { live: !!me && Object.keys(me.files || {}).length > 0, others, missing };
}

/** Live files of any task that were written to the working copy after the last build, [{ file, task: '#n' }]. */
function changedSinceBuild(scope, last) {
  const rec = liveRecord(scope);
  if (!rec) return [];
  const t0 = last ? Date.parse(last.at) : 0;
  const out = [];
  for (const e of Object.values(rec.tasks)) for (const [rel, f] of Object.entries(e.files || {})) if (!f.at || Date.parse(f.at) > t0) out.push({ file: rel, task: `#${e.no}` });
  return out.sort((a, b) => (a.file < b.file ? -1 : 1));
}

const HOW = [
  'How to check the task on the local site (it runs from the SVN working copy, where 자동 반영 keeps this task\'s files as its worktree has them, uncommitted edits too):',
  '1. Address: `site` (`siteFrom` says where it is from: an IIS site whose folder is this working copy, the address saved for the scope, or a project file). When it is null do not guess: ask the user for the address, then save it with svnwt_local_site_set so later tests have it (`siteCandidates`, when given, are the IIS sites that run from this working copy or the addresses the project files name: ask which one).',
  '2. Build: only when a file in `build.changedSinceBuild` is compiled code (.cs, .vb, a project file …): svnwt_local_build_run, and stop when it fails. Pages, scripts and styles need none.',
  '3. Test with the browser tools you have (Playwright etc.) or a script; with no browser tool, headless Edge takes a screenshot: msedge --headless=new --user-data-dir=<testDir>\\edge --window-size=1280,900 --screenshot=<file.png> <url> (an https site with a development certificate: add --ignore-certificate-errors). Put one-off scripts and screenshots in `testDir`, NOT in the worktree: a new file there goes onto the working copy and into the task\'s changelist. (A test that is part of the task itself belongs in the worktree.) On a shared DB use only test accounts / test data and clean up what you created.',
  '4. svnwt_task_attach_screenshots with on="local", url (the page you checked), status and summary; `paths` = the screenshot files (without paths the images in testDir are taken). The user sees the run on the task\'s review.',
  'Nothing to request or release, and no commit is needed first. To fix something: edit in the worktree, it is on the working copy about a second later (call svnwt_live_state again before the next test: it waits for that).',
].join('\n');

/**
 * What an agent needs before it tests the task on the local site. `whole`: every file of the task is on the working
 * copy (else `missing` says which are not).
 */
async function before(service, ref) {
  const { scope, task } = service.resolveTask(ref);
  const st = await site(service, scope.id);
  const wc = onWorkingCopy(service, scope, task);
  const last = lastBuild(scope);
  const changed = changedSinceBuild(scope, last);
  const dir = store.ensureDir(testDir(scope, task));
  return {
    site: st.url, ...(st.url ? { siteFrom: st.source === 'saved' ? 'saved (svnwt_local_site_set)' : st.source } : {}), ...(st.candidates ? { siteCandidates: st.candidates } : {}),
    ...(!st.url && st.iis === 'unreadable' ? { siteNote: 'IIS is installed, but its configuration could not be read (administrator rights are needed for that file), so svnwt could not look up which site runs from this working copy.' } : {}),
    ...(!st.url && !st.candidates && st.iis === 'ok' ? { siteNote: 'No IIS site on this PC runs from this working copy folder (IIS\'s configuration was read).' } : {}),
    workingCopy: scope.svnPath,
    build: { last: last ? { at: last.at, ok: last.ok } : null, changedSinceBuild: changed.slice(0, 30), ...(changed.length > 30 ? { more: changed.length - 30 } : {}) },
    ...(wc.others.length ? { otherTasks: wc.others, otherTasksNote: 'These tasks are on the same working copy: the site shows their changes too. When what you check may depend on them, say so in the summary.' } : {}),
    ...(wc.missing.length ? { notOnWorkingCopy: wc.missing } : {}),
    testDir: dir,
    how: HOW,
  };
}

/**
 * What a test run records about what it saw. `on`: 'local' (the local site) | 'worktree' (run inside the worktree) |
 * null (not told). `sources`: the attached files (one inside the worktree does not count as a change of the task).
 */
async function snapshot(service, ref, { on = null, url = null, sources = [] } = {}) {
  const { scope, task } = service.resolveTask(ref);
  const inWt = sources.map((p) => path.relative(task.workPath, p)).filter((r) => r && !r.startsWith('..') && !path.isAbsolute(r)).map((r) => r.replace(/\\/g, '/'));
  let state = null;
  let uncommitted = false;
  let leaked = [];
  try {
    state = await stateOf(service, scope, task, { skip: inWt });
    if (state) {
      const git = await service.git(scope);
      const r = await git.raw(['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: task.workPath, env: { GIT_OPTIONAL_LOCKS: '0' } });
      const dirty = r.code === 0 ? decode(r.stdout).split('\0').filter(Boolean).map((l) => l.slice(3)) : [];
      leaked = inWt.filter((rel) => dirty.some((d) => lk(d) === lk(rel)));
      uncommitted = dirty.some((d) => !inWt.some((rel) => lk(rel) === lk(d)));
    }
  } catch (_) { /* a run without it is compared by its commit */ }
  const meta = {};
  if (state) Object.assign(meta, { state }, uncommitted ? { uncommitted: true } : {});
  const where = on || (url ? 'local' : null);
  if (where) meta.on = where;
  if (where === 'local') {
    const u = cleanUrl(url);
    if (u) meta.url = u;
    const wc = onWorkingCopy(service, scope, task);
    if (wc.others.length) meta.with = wc.others;
    if (wc.missing.length) meta.missing = wc.missing;
    const b = lastBuild(scope);
    if (b) meta.build = { at: b.at, ok: b.ok };
  }
  return { meta, leaked };
}

module.exports = { detectSites, iisSites, iisFor, site, setSite, noteBuild, lastBuild, stateOf, isStale, testDir, testMedia, onWorkingCopy, changedSinceBuild, before, snapshot, cleanUrl, HOW };
