'use strict';
require('../hide-windows');
/**
 * Self-update in a real VS Code (isolated profile, separate desktop):
 *   1) a team build 0.0.1 (svnwt.config.json → file:// SVN folder) is installed, 0.0.2 is committed to that folder;
 *      a build under the old extension id svnwt.svn-worktree is installed too (installed by hand before the id change)
 *   2) VS Code starts: the old-id extension is uninstalled, ~30 s later 0.0.1 installs 0.0.2 by itself
 *   3) VS Code starts again: 0.0.2 activates, the old id is gone
 *   Code.exe(node) test/ui/self-update-real.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-selfupdate-real');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const CLI = path.join(path.dirname(CODE), 'bin', 'code.cmd');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);

process.env.SVNWT_HOME = path.join(ROOT, 'home');
const ud = path.join(ROOT, 'ud');
const ext = path.join(ROOT, 'ext');
const env = require('../../src/core/env');
const { build } = require('../../scripts/build-vsix');

function rm(p) { spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: p }, stdio: 'ignore' }); }
function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-selfupdate-real*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}
function installed(id = 'gimangi.svn-worktree') {
  try {
    return JSON.parse(fs.readFileSync(path.join(ext, 'extensions.json'), 'utf8'))
      .filter((e) => e.identifier.id === id).map((e) => e.version);
  } catch (_) { return []; }
}
const OLD_ID = 'svnwt.svn-worktree';
function log() {
  let out = '';
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/SVN Worktree\.log$/.test(e.name)) out += fs.readFileSync(p, 'utf8');
    }
  };
  walk(path.join(ud, 'logs'));
  return out;
}
async function runUntil(folder, done, timeoutMs) {
  const e = { ...process.env };
  delete e.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${ud}`, `--extensions-dir=${ext}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  const p = process.env.SVNWT_UI_VISIBLE ? spawn(CODE, args, { env: e, stdio: 'ignore' })
    : await require('./hidden-desktop').startHidden(CODE, args, e).then((h) => ({ kill: () => { spawnSync('taskkill', ['/PID', String(h.pid), '/T', '/F'], { stdio: 'ignore' }); h.holder.kill(); } }));
  const t0 = Date.now();
  let hit = false;
  while (!hit && Date.now() - t0 < timeoutMs) { await sleep(2000); hit = done(); }
  await sleep(3000);
  killIsolated();
  try { p.kill(); } catch (_) { /* ignore */ }
  await sleep(1500);
  return hit;
}

async function main() {
  killIsolated();
  rm(ROOT);
  fs.mkdirSync(ROOT, { recursive: true });
  const t = await env.detect(true);
  const SVN = t.svn.path;
  const sh = (exe, args) => { const r = spawnSync(exe, args, { encoding: 'utf8' }); assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };
  const repo = path.join(ROOT, 'repo');
  sh(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const url = `file:///${repo.replace(/\\/g, '/')}/tools/svnwt`;
  const cfg = path.join(ROOT, 'svnwt.config.json');
  fs.writeFileSync(cfg, JSON.stringify({ updateUrl: url }));
  const oldV = build({ configFile: cfg, outDir: path.join(ROOT, 'old'), version: '0.0.1' });
  const newV = build({ configFile: cfg, outDir: path.join(ROOT, 'new'), version: '0.0.2' });
  sh(SVN, ['import', '--non-interactive', '-m', 'vsix', path.dirname(newV.out), url]);

  const oldId = build({ configFile: path.join(ROOT, 'none.json'), outDir: path.join(ROOT, 'oldid'), version: '0.5.16', publisher: 'svnwt' });
  for (const v of [oldId.out, oldV.out]) {
    const r = spawnSync('cmd.exe', ['/d', '/c', CLI, '--extensions-dir', ext, '--install-extension', v, '--force'], { encoding: 'utf8' });
    assert(/successfully installed/i.test(r.stdout + r.stderr), r.stdout + r.stderr);
  }
  assert.deepStrictEqual(installed(), ['0.0.1']);
  assert.deepStrictEqual(installed(OLD_ID), ['0.5.16']);
  ok('team build 0.0.1 and an old-id 0.5.16 installed; 0.0.2 committed to the SVN update folder');

  fs.mkdirSync(path.join(ud, 'User'), { recursive: true });
  fs.writeFileSync(path.join(ud, 'User', 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off',
    'update.mode': 'none', 'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'extensions.ignoreRecommendations': true,
  }));
  const folder = path.join(ROOT, 'folder');
  fs.mkdirSync(folder);
  const hit = await runUntil(folder, () => installed().includes('0.0.2') && /업데이트: 0\.0\.1 → 0\.0\.2 설치함/.test(log()) && !installed(OLD_ID).length, 150000);
  const out = log();
  assert.deepStrictEqual(installed(OLD_ID), [], `old id still installed\n${out.slice(-1500)}`);
  assert(/이전 ID 의 확장 svnwt\.svn-worktree 를 제거함/.test(out), out.slice(-1500));
  ok('the old-id extension was uninstalled on start');
  assert(hit, `not updated. installed: ${installed()}\n${out.split('\n').filter((l) => /업데이트|update/i.test(l)).join('\n') || out.slice(-1500)}`);
  ok(`0.0.1 installed 0.0.2 by itself: ${out.split('\n').find((l) => /업데이트: 0\.0\.1/.test(l)).trim()}`);

  const activated = /활성화됨 \(MCP: .*svn-worktree-0\.0\.2/;
  await runUntil(folder, () => activated.test(log()), 60000);
  const l2 = log();
  assert(activated.test(l2), l2.slice(-1500));
  assert.deepStrictEqual(installed(OLD_ID), []);
  ok('after restart 0.0.2 activates, the old id stays gone');
  console.log(`\n# all ${n} self-update checks passed`);
  rm(ROOT);
}

main().catch((e) => { console.error('FAILED:', e && e.stack); killIsolated(); process.exitCode = 1; });
