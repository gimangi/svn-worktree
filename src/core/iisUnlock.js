'use strict';
/**
 * IIS holding the build output. w3wp.exe (an ASP.NET Core app hosted in-process, ASP.NET with shadow copying off)
 * keeps the site's DLLs open, so MSBuild cannot copy over them: MSB3026 (retrying), then MSB3027 / MSB3021, and the
 * build fails. Recycling the app pool needs admin rights; app_offline.htm does not: put in the site folder (the one
 * with its web.config) it makes the ASP.NET Core Module / ASP.NET shut the app down, which lets the files go.
 * Removed after the build, the next request starts the app with the new DLLs.
 *
 * Every app_offline.htm svnwt puts is marked (MARK) and listed in <scope home>/app-offline-<pid>-<id>.json first, so one
 * left behind by a process that died mid-build is removed later (clearLeftovers). A file the user put there is never
 * touched.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const FILE = 'app_offline.htm';
const MARK = 'svnwt-app-offline';
const HTML = '<!DOCTYPE html>\r\n<html lang="ko"><head><meta charset="utf-8"><title>빌드 중</title></head>\r\n'
  + '<body><p>빌드 중입니다. 잠시 뒤 새로 고치세요.</p></body></html>\r\n'
  + `<!-- ${MARK}: svnwt가 빌드하는 동안 둔 파일입니다. 빌드가 끝나면 지웁니다. -->\r\n`;
/** Restart Manager names MSBuild prints for IIS ("IIS Worker Process (123)", "w3wp.exe (123)", ".NET Host (123)"). */
const IIS_NAME = /w3wp|iisexpress|IIS Worker|IIS Express|\.NET Host|^dotnet(\.exe)?$/i;
const IIS_IMAGE = /^(w3wp|iisexpress|dotnet)\.exe$/i;

const active = new Set(); // records of builds running in this process

const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '');
const key = (p) => norm(p).toLowerCase();
const inside = (child, parent) => { const c = key(child); const p = key(parent); return c === p || c.startsWith(p + path.sep); };

/**
 * An MSBuild copy failure because of a lock (MSB3021 / MSB3026 / MSB3027), English or localized:
 * { dest (absolute), project, lockers: [{ name, pid }] } or null. The second double-quoted path of the message is the
 * destination ("copy "A" to "B"", Korean too), else the single-quoted one of "cannot access the file 'B'".
 */
function parseLock(line, cwd) {
  const m = /\b(?:error|warning)\s+MSB30(?:21|26|27)\s*:/i.exec(String(line || ''));
  if (!m) return null;
  const proj = /\[([^[\]]+\.\w*proj)\]\s*$/i.exec(line);
  const body = line.slice(m.index + m[0].length, proj ? proj.index : undefined);
  const lockers = [];
  const quoted = [];
  for (const q of body.matchAll(/"([^"]+)"/g)) {
    const owners = [...q[1].matchAll(/([^,]+?) \((\d+)\)/g)];
    if (owners.length && /\(\d+\)\s*$/.test(q[1])) owners.forEach((o) => lockers.push({ name: o[1].trim(), pid: Number(o[2]) }));
    else quoted.push(q[1]);
  }
  const single = [...body.matchAll(/'([^']+)'/g)].map((x) => x[1]);
  const dest = quoted[1] || single[0];
  if (!dest) return null;
  const base = proj ? path.dirname(proj[1]) : cwd;
  return { dest: path.resolve(base, dest), project: proj ? proj[1] : null, lockers };
}

function imageOf(pid) {
  return new Promise((resolve) => {
    execFile('tasklist', ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }, (err, out) => {
      const m = !err && /^"([^"]+)"/m.exec(String(out || ''));
      resolve(m ? m[1] : null);
    });
  });
}

/** Is IIS the one holding the file? No locker named (older MSBuild, other messages): assume so. */
async function heldByIis(lock) {
  if (!lock.lockers.length || lock.lockers.some((l) => IIS_NAME.test(l.name))) return true;
  for (const l of lock.lockers) if (IIS_IMAGE.test((await imageOf(l.pid)) || '')) return true;
  return false;
}

/**
 * Site folders for a locked file: the folders with a web.config from the file's folder up to its project's folder
 * (ASP.NET: the project folder; ASP.NET Core with IIS pointed at bin\Debug\net8.0: that folder, where its web.config
 * is). Without a project: the nearest one. Never above `stop` (the working copy).
 */
function siteDirs(dest, project, stop) {
  if (!inside(dest, stop)) return [];
  const top = project && inside(project, stop) && inside(dest, path.dirname(project)) ? path.dirname(project) : null;
  const dirs = [];
  for (let d = path.dirname(dest); inside(d, stop); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'web.config'))) { dirs.push(norm(d)); if (!top) break; }
    if ((top && key(d) === key(top)) || key(d) === key(stop) || path.dirname(d) === d) break;
  }
  return dirs;
}

const hasMark = (file) => { try { return fs.readFileSync(file, 'utf8').includes(MARK); } catch (_) { return false; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The app_offline.htm files one build put, recorded in <home>/app-offline-<pid>.json until they are gone. */
class Offline {
  constructor(home) {
    this.home = home;
    this.record = path.join(home, `app-offline-${process.pid}-${Date.now()}${Math.random().toString(36).slice(2, 6)}.json`);
    this.files = [];
    active.add(this.record);
  }

  _save() {
    try {
      if (this.files.length) { fs.mkdirSync(this.home, { recursive: true }); fs.writeFileSync(this.record, JSON.stringify({ pid: process.pid, files: this.files })); }
      else fs.rmSync(this.record, { force: true });
    } catch (_) { /* the files themselves still go in remove() */ }
  }

  /** Take the site in `dir` down. false: already down (a file of the user's or of another build) or not possible. */
  put(dir) {
    const file = path.join(dir, FILE);
    if (this.files.some((f) => key(f) === key(file)) || fs.existsSync(file)) return false;
    this.files.push(file);
    this._save(); // listed before it exists: a crash right after still leaves it findable
    try { fs.writeFileSync(file, HTML, { flag: 'wx' }); return true; } catch (_) {
      this.files = this.files.filter((f) => f !== file);
      this._save();
      return false;
    }
  }

  /** Bring the sites back up. Returns the folders it could not (kept in the record for clearLeftovers). */
  remove() {
    const left = [];
    for (const f of this.files) {
      try { if (hasMark(f)) fs.rmSync(f, { force: true }); } catch (_) { left.push(f); }
    }
    this.files = left;
    this._save();
    active.delete(this.record); // what is left is a leftover now
    return left.map((f) => path.dirname(f));
  }
}

/** app_offline.htm left by builds of processes that are gone (VS Code closed or crashed mid-build). */
function clearLeftovers(home) {
  const removed = [];
  let names = [];
  try { names = fs.readdirSync(home).filter((n) => /^app-offline-\d+(-\w+)?\.json$/.test(n)); } catch (_) { return removed; }
  for (const n of names) {
    const rec = path.join(home, n);
    const pid = Number(/\d+/.exec(n)[0]);
    if (active.has(rec) || (pid !== process.pid && alive(pid))) continue;
    let files = [];
    try { files = JSON.parse(fs.readFileSync(rec, 'utf8')).files || []; } catch (_) { /* unreadable: drop it */ }
    const left = [];
    for (const f of files) {
      try { if (hasMark(f)) { fs.rmSync(f, { force: true }); removed.push(f); } } catch (_) { left.push(f); }
    }
    try { if (left.length) fs.writeFileSync(rec, JSON.stringify({ pid, files: left })); else fs.rmSync(rec, { force: true }); } catch (_) { /* next time */ }
  }
  return removed;
}

/** Wait until the files can be written again (IIS let them go). true: all free. */
async function waitFree(files, { ms = 30000, token } = {}) {
  const t0 = Date.now();
  const busy = (f) => {
    try { fs.closeSync(fs.openSync(f, 'r+')); return false; } catch (e) { return e.code !== 'ENOENT'; }
  };
  for (;;) {
    const left = files.filter(busy);
    if (!left.length) return true;
    if (Date.now() - t0 > ms || (token && token.cancelled)) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}

module.exports = { FILE, MARK, parseLock, heldByIis, siteDirs, Offline, clearLeftovers, waitFree };
