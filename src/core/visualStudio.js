'use strict';
/**
 * Visual Studio (2022 17.14+ / 2026) next to VS Code on the same PC.
 *
 * There is no Visual Studio extension: Visual Studio has no API for an extension to add an MCP server or to talk to
 * Copilot Chat, so its Copilot reaches svnwt through the MCP server alone. This module holds what that needs:
 *  - where Visual Studio is (vswhere, else the usual folders),
 *  - svnwt's entry in %USERPROFILE%\.mcp.json, the MCP config Visual Studio reads for every solution,
 *  - opening a solution / folder and a file comparison in it (devenv.exe; `/Diff` shows the comparison in the
 *    instance that is already open).
 * Scope and task data are the same files VS Code uses (%LOCALAPPDATA%\svnwt), so both programs see the same tasks.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SKIP_DIRS = /^(\.svn|\.git|\.vs|\.idea|bin|obj|node_modules|packages|bower_components|TestResults)$/i;

function vswherePath() {
  if (process.env.SVNWT_VSWHERE) return process.env.SVNWT_VSWHERE;
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  return path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
}

const verKey = (v) => String(v || '').split('.').map((n) => String(parseInt(n, 10) || 0).padStart(6, '0')).join('.');

function execFile(file, args, opts) {
  return new Promise((resolve) => {
    cp.execFile(file, args, Object.assign({ windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, opts), (err, stdout) => resolve(err ? null : stdout));
  });
}

/** Installs found by looking at the usual folders (no vswhere: an offline layout, a broken installer). */
function scanFolders() {
  const out = [];
  for (const base of [process.env.ProgramFiles || 'C:\\Program Files', process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)']) {
    const vs = path.join(base, 'Microsoft Visual Studio');
    let vers = [];
    try { vers = fs.readdirSync(vs); } catch (_) { continue; }
    for (const v of vers) {
      let eds = [];
      try { eds = fs.readdirSync(path.join(vs, v)); } catch (_) { continue; }
      for (const e of eds) {
        const devenv = path.join(vs, v, e, 'Common7', 'IDE', 'devenv.exe');
        // the folder is the product line ("2022", "18"): enough to order them
        if (fs.existsSync(devenv)) out.push({ name: `Visual Studio ${e} ${v}`, version: /^\d{4}$/.test(v) ? (v === '2022' ? '17' : v === '2019' ? '16' : '15') : v, path: path.join(vs, v, e), devenv });
      }
    }
  }
  return out;
}

let cache = null;
/**
 * Visual Studio installs with an IDE (not Build Tools), newest first: [{ name, version, path, devenv }].
 * SVNWT_DEVENV names the program to use instead (another install, a test stand-in).
 */
async function installs({ force = false } = {}) {
  if (process.env.SVNWT_DEVENV) {
    const d = process.env.SVNWT_DEVENV;
    return fs.existsSync(d) ? [{ name: 'Visual Studio', version: '', path: path.dirname(d), devenv: d }] : [];
  }
  if (cache && !force && Date.now() - cache.at < 5 * 60 * 1000) return cache.list;
  let list = [];
  const vswhere = vswherePath();
  if (fs.existsSync(vswhere)) {
    const out = await execFile(vswhere, ['-all', '-prerelease', '-products', '*', '-format', 'json', '-utf8'], { encoding: 'utf8' });
    try {
      for (const i of JSON.parse(out || '[]')) {
        const devenv = i.productPath && /devenv\.exe$/i.test(i.productPath) ? i.productPath : path.join(i.installationPath || '', 'Common7', 'IDE', 'devenv.exe');
        if (i.installationPath && fs.existsSync(devenv)) list.push({ name: i.displayName || 'Visual Studio', version: i.installationVersion || '', path: i.installationPath, devenv });
      }
    } catch (_) { /* fall back to the folders */ }
  }
  if (!list.length) list = scanFolders();
  list.sort((a, b) => (verKey(a.version) < verKey(b.version) ? 1 : verKey(a.version) > verKey(b.version) ? -1 : 0));
  cache = { at: Date.now(), list };
  return list;
}

/** Cheap first look (no process): is there anything that could be a Visual Studio install? */
function maybeInstalled() {
  if (process.env.SVNWT_DEVENV) return fs.existsSync(process.env.SVNWT_DEVENV);
  if (fs.existsSync(vswherePath())) return true;
  return scanFolders().length > 0;
}

async function devenv() {
  const list = await installs();
  if (!list.length) throw new Error('Visual Studio를 찾지 못했습니다 (vswhere, Program Files\\Microsoft Visual Studio). 다른 위치에 있으면 환경 변수 SVNWT_DEVENV에 devenv.exe 경로를 지정하세요.');
  return list[0].devenv;
}

// ------------------------------------------------------------------ %USERPROFILE%\.mcp.json
/**
 * The MCP config Visual Studio reads for every solution. SVNWT_MCP_JSON names another file; an svnwt home moved with
 * SVNWT_HOME (tests, the demo) keeps out of the real user profile unless SVNWT_MCP_JSON says where to write.
 */
function mcpFile() {
  if (process.env.SVNWT_MCP_JSON) return process.env.SVNWT_MCP_JSON;
  if (process.env.SVNWT_HOME) return null;
  return path.join(os.homedir(), '.mcp.json');
}

/**
 * svnwt's server entry. SVNWT_CLIENT tells the server it talks to Visual Studio (its Copilot edits only files of the
 * open solution, and the review screen is not there): see src/mcp/server.js.
 */
function mcpEntry({ node, serverJs, env = {} }) {
  return { type: 'stdio', command: node, args: [serverJs], env: Object.assign({ ELECTRON_RUN_AS_NODE: '1', SVNWT_CLIENT: 'visualstudio' }, env) };
}

function readMcp(file) {
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return { raw: null, cfg: {} }; }
  if (!raw.replace(/^\uFEFF/, '').trim()) return { raw, cfg: {} };
  try {
    const cfg = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('JSON 객체가 아닙니다');
    return { raw, cfg };
  } catch (e) {
    return { raw, cfg: null, error: e.message };
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** 'none' (no svnwt entry), 'same', 'differs' (an entry from another version / place), 'unreadable', 'off' (no file to write). */
function mcpState(entry) {
  const file = mcpFile();
  if (!file) return { file: null, state: 'off' };
  const r = readMcp(file);
  if (!r.cfg) return { file, state: 'unreadable', error: r.error };
  const cur = r.cfg.servers && r.cfg.servers.svnwt;
  return { file, state: !cur ? 'none' : same(cur, entry) ? 'same' : 'differs' };
}

/** Put svnwt's entry into the file; every other server and setting in it stays. A file that is not JSON is left alone. */
function registerMcp(entry) {
  const file = mcpFile();
  if (!file) return { file: null, changed: false, skipped: true };
  const r = readMcp(file);
  if (!r.cfg) return { file, changed: false, error: `파일을 읽을 수 없습니다: ${file} (${r.error})` };
  if (r.cfg.servers && same(r.cfg.servers.svnwt, entry)) return { file, changed: false };
  const cfg = r.cfg;
  if (!cfg.servers || typeof cfg.servers !== 'object' || Array.isArray(cfg.servers)) cfg.servers = {};
  cfg.servers.svnwt = entry;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  } catch (e) {
    return { file, changed: false, error: `파일에 쓰지 못했습니다: ${file} (${e.message})` };
  }
  return { file, changed: true };
}

/** Take svnwt's entry out (the file itself when nothing else is in it). */
function unregisterMcp() {
  const file = mcpFile();
  if (!file) return { file: null, changed: false, skipped: true };
  const r = readMcp(file);
  if (!r.cfg || !r.cfg.servers || !r.cfg.servers.svnwt) return { file, changed: false };
  delete r.cfg.servers.svnwt;
  try {
    if (!Object.keys(r.cfg.servers).length && Object.keys(r.cfg).length === 1) fs.unlinkSync(file);
    else fs.writeFileSync(file, JSON.stringify(r.cfg, null, 2) + '\n', 'utf8');
  } catch (e) {
    return { file, changed: false, error: e.message };
  }
  return { file, changed: true };
}

// ------------------------------------------------------------------ opening things in Visual Studio
/**
 * Start devenv.exe and leave it running on its own. Resolves when it ended or after `waitMs`, whichever comes first:
 * `devenv /Diff` hands the comparison to the instance that is open and ends, and a devenv that became the IDE itself
 * never ends.
 */
const impl = { spawn: cp.spawn }; // tests put a recorder here: no Visual Studio is started
function launch(exe, args, { waitMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = impl.spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
    } catch (e) { reject(new Error(`Visual Studio를 실행하지 못했습니다 (${exe}): ${e.message}`)); return; }
    let done = false;
    const end = (v) => { if (done) return; done = true; clearTimeout(timer); child.unref(); resolve(v); };
    const timer = setTimeout(() => end({ exited: false }), Math.max(0, waitMs));
    child.once('error', (e) => { if (done) return; done = true; clearTimeout(timer); reject(new Error(`Visual Studio를 실행하지 못했습니다 (${exe}): ${e.message}`)); });
    child.once('exit', (code) => end({ exited: true, code }));
    if (!waitMs) end({ exited: false });
  });
}

/** Open a solution / project file or a folder in a new Visual Studio window. */
async function open(target) {
  const exe = await devenv();
  await launch(exe, [target]);
  return { devenv: exe, target };
}

/** Show left ↔ right in Visual Studio's comparison view (a tab of the open instance, else a new window). */
async function diff(left, right, leftLabel, rightLabel, { waitMs = 4000 } = {}) {
  const exe = await devenv();
  return launch(exe, ['/Diff', left, right, leftLabel || path.basename(left), rightLabel || path.basename(right)], { waitMs });
}

/**
 * Solution files for a folder: in it and below (breadth first; a folder that has one is not searched further), else in
 * the folders above it up to `top`. Same order as the build detection of a scope (Service.detectLocalBuild).
 * Asynchronous: "Visual Studio에서 열기" runs it in the extension host, and a big working copy is up to 20000 folders.
 */
async function solutions(dir, top = dir) {
  const re = /\.slnx?$/i;
  const read = async (d) => { try { return await fs.promises.readdir(d, { withFileTypes: true }); } catch (_) { return []; } };
  const hits = [];
  let level = [dir];
  let seen = 0;
  for (let depth = 0; level.length && depth <= 8 && seen < 20000; depth++) {
    const next = [];
    for (const d of level) {
      if (++seen > 20000) break;
      const ents = await read(d);
      const h = ents.filter((e) => e.isFile() && re.test(e.name)).map((e) => path.join(d, e.name)).sort();
      if (h.length) { hits.push(...h); continue; }
      for (const e of ents) if (e.isDirectory() && !SKIP_DIRS.test(e.name) && !e.name.startsWith('.')) next.push(path.join(d, e.name));
    }
    level = next;
  }
  if (hits.length) return hits;
  const inside = (p) => { const rel = path.relative(top, p); return !rel.startsWith('..') && !path.isAbsolute(rel); };
  for (let d = path.dirname(dir); d !== dir && inside(d); d = path.dirname(d)) {
    const h = (await read(d)).filter((e) => e.isFile() && re.test(e.name)).map((e) => path.join(d, e.name)).sort();
    if (h.length) return h;
    if (path.dirname(d) === d) break;
  }
  return [];
}

module.exports = { installs, maybeInstalled, devenv, mcpFile, mcpEntry, mcpState, registerMcp, unregisterMcp, open, diff, launch, solutions, _impl: impl };
