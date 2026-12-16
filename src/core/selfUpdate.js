'use strict';
/**
 * Self-update from a folder in an SVN repository (no marketplace inside an internal network).
 *
 * The team build packs `svnwt.config.json` into the VSIX (scripts/build-vsix.js); the file is not in the public
 * repository. It names the SVN folder the team commits new VSIX files to:
 *   { "updateUrl": "https://svn.example.com/repos/tools/svnwt" }
 *   { "updateUrl": "https://svn.example.com/repos/tools/extensions", "updateName": "team.svnwt" }
 * Each release goes in a version folder named like VS Code's own extension folders, `<name>-<x.y.z>/`, holding
 * one VSIX of any file name: `<updateUrl>/team.svnwt-0.5.33/svn-worktree-0.5.33.vsix`. `<name>` is `updateName`,
 * the package name or the extension id, so other extensions' folders beside it are ignored. A VSIX directly in
 * the folder, `<name>-<x.y.z>.vsix`, counts too (the layout before version folders). The highest version wins.
 * Nothing is checked out: `svn list` and `svn export` read the URL with the credentials svn already has cached,
 * never asking for a password.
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
  if (!url) return null;
  const name = typeof j.updateName === 'string' ? j.updateName.trim() : '';
  return name ? { updateUrl: url, updateName: name } : { updateUrl: url };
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

const alternatives = (prefixes) => [].concat(prefixes).filter(Boolean).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

/** Newest `<prefix>-x.y.z.vsix` among file names for any of the prefixes: { version, file } or null. */
function newestIn(names, prefixes) {
  const re = new RegExp(`^(?:${alternatives(prefixes)})-(\\d+(?:\\.\\d+)*)\\.vsix$`, 'i');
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

/** Version folders `<prefix>-x.y.z/` (as `svn list` prints them) among the names, highest first: { version, folder }. */
function versionFolders(names, prefixes) {
  const re = new RegExp(`^(?:${alternatives(prefixes)})-(\\d+(?:\\.\\d+)*)/$`, 'i');
  return names.map((n) => re.exec(n.trim())).filter(Boolean).map((m) => ({ version: m[1], folder: m[0].slice(0, -1) }))
    .sort((a, b) => cmpVersion(b.version, a.version));
}

/** The VSIX to install from one version folder's file names: one named after the extension if there are several. */
function vsixIn(names, prefixes) {
  const files = names.map((n) => n.trim()).filter((n) => /\.vsix$/i.test(n));
  const lower = [].concat(prefixes).map((p) => p.toLowerCase());
  return files.find((f) => lower.some((p) => f.toLowerCase().startsWith(`${p}-`))) || files[0] || null;
}

const MAX_EMPTY_FOLDERS = 3; // a folder being uploaded may have no VSIX yet: look a few versions down, not all

/**
 * Newest VSIX in the update folder: { version, file } (file relative to url, `<name>-x.y.z/<file>.vsix` for a
 * version folder) or null when there is none. Throws SvnUpdateError.
 */
async function findNewest({ svnExe, url, pkgName }) {
  const names = (await svn(svnExe, ['list', url])).split(/\r?\n/);
  const flat = newestIn(names, pkgName); // pkgName: one name or several
  for (const { version, folder } of versionFolders(names, pkgName).slice(0, MAX_EMPTY_FOLDERS)) {
    if (flat && cmpVersion(flat.version, version) >= 0) break;
    const file = vsixIn((await svn(svnExe, ['list', `${url}/${encodeURIComponent(folder)}`])).split(/\r?\n/), pkgName);
    if (file) return { version, file: `${folder}/${file}` };
  }
  return flat;
}

/** Copy `<url>/<file>` to dest (file may be `folder/name`). Throws SvnUpdateError. */
async function download({ svnExe, url, file, dest }) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await svn(svnExe, ['export', '--force', `${url}/${file.split('/').map(encodeURIComponent).join('/')}`, dest]);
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

module.exports = { CONFIG_FILE, readConfig, cmpVersion, newestIn, versionFolders, vsixIn, findNewest, download, installedVersion, SvnUpdateError };
