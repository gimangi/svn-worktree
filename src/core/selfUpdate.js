'use strict';
/**
 * Self-update from a folder in an SVN repository (no marketplace inside an internal network).
 *
 * The team build packs `svnwt.config.json` into the VSIX (scripts/build-vsix.js); the file is not in the public
 * repository. It names the SVN folder the team commits new VSIX files to:
 *   { "updateUrl": "https://svn.example.com/repos/tools/extensions/team.svnwt" }
 * The newest `<folder name>-<x.y.z>.vsix` (`team.svnwt-0.5.33.vsix`), `<package name>-<x.y.z>.vsix` (build output
 * name) or `<publisher>.<package name>-<x.y.z>.vsix` (extension id) in that folder is the update. Nothing is checked out: `svn list` and
 * `svn export` read the URL with the credentials svn already has cached, never asking for a password.
 */
const fs = require('fs');
const path = require('path');
const { run, decode } = require('./proc');

const CONFIG_FILE = 'svnwt.config.json';

/** The update URL packed into this build, or null (public build, or the file is unreadable). */
function readConfig(extPath) {
  let raw;
  try { raw = fs.readFileSync(path.join(extPath, CONFIG_FILE), 'utf8'); } catch (_) { return null; }
  let j;
  try { j = JSON.parse(raw.replace(/^﻿/, '')); } catch (e) { return { error: `${CONFIG_FILE} 형식 오류: ${e.message}` }; }
  const url = j && typeof j.updateUrl === 'string' ? j.updateUrl.trim().replace(/\/+$/, '') : '';
  return url ? { updateUrl: url } : null;
}

/** -1 / 0 / 1 for dotted numeric versions ("0.5.10" > "0.5.9"). */
function cmpVersion(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Newest `<prefix>-x.y.z.vsix` among file names for any of the prefixes: { version, file } or null. */
function newestIn(names, prefixes) {
  const alt = [].concat(prefixes).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`^(?:${alt})-(\\d+(?:\\.\\d+)*)\\.vsix$`, 'i');
  let best = null;
  for (const n of names) {
    const m = re.exec(n.trim());
    if (m && (!best || cmpVersion(m[1], best.version) > 0)) best = { version: m[1], file: m[0] };
  }
  return best;
}

class SvnUpdateError extends Error {}

async function svn(svnExe, args) {
  let r;
  try { r = await run(svnExe, ['--non-interactive', ...args], { timeoutMs: 60000 }); } catch (e) { throw new SvnUpdateError(e.message); }
  if (r.code !== 0) throw new SvnUpdateError(decode(r.stderr).trim() || `svn ${args[0]} exit ${r.code}`);
  return decode(r.stdout);
}

/** Newest VSIX in the update folder: { version, file } or null when there is none. Throws SvnUpdateError. */
async function findNewest({ svnExe, url, pkgName }) {
  const out = await svn(svnExe, ['list', url]);
  let folder = url.replace(/\/+$/, '').split('/').pop();
  try { folder = decodeURIComponent(folder); } catch (_) { /* keep as is */ }
  return newestIn(out.split(/\r?\n/), [folder].concat(pkgName)); // pkgName: one name or several
}

/** Copy `<url>/<file>` to dest. Throws SvnUpdateError. */
async function download({ svnExe, url, file, dest }) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await svn(svnExe, ['export', '--force', `${url}/${encodeURIComponent(file)}`, dest]);
  if (!fs.existsSync(dest)) throw new SvnUpdateError(`svn export 후 파일이 없습니다: ${dest}`);
  return dest;
}

/**
 * Highest version of extension `id` recorded in the extensions folder's extensions.json (another VS Code window
 * may have installed the update already), or null when unknown.
 */
function installedVersion(extensionsDir, id) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(extensionsDir, 'extensions.json'), 'utf8'));
    let best = null;
    for (const e of list) {
      if (e && e.identifier && String(e.identifier.id).toLowerCase() === id.toLowerCase() && e.version &&
        (!best || cmpVersion(e.version, best) > 0)) best = e.version;
    }
    return best;
  } catch (_) { return null; }
}

module.exports = { CONFIG_FILE, readConfig, cmpVersion, newestIn, findNewest, download, installedVersion, SvnUpdateError };
