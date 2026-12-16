'use strict';
/**
 * Background self-update (see src/core/selfUpdate.js): shortly after start and every few hours, look at the SVN
 * folder packed into this build; when it holds a newer VSIX, install it and ask once to reload the window.
 * - Public build (no svnwt.config.json), extension development / tests: nothing runs.
 * - No folder, SVN missing or the folder not reachable (a test PC may have no SVN): fails quietly, only the output
 *   log says why. The palette command "업데이트 확인" always says what happened.
 * - Several windows: a cross-process lock lets one install; the others see it in extensions.json and only ask to
 *   reload.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const env = require('../core/env');
const store = require('../core/store');
const core = require('../core/selfUpdate');

const FIRST_CHECK_MS = 30 * 1000;
const EVERY_MS = 4 * 60 * 60 * 1000;

function createSelfUpdate({ vscode, ctx, log }) {
  const ext = ctx.extension || {};
  const pkg = ext.packageJSON || {};
  const id = ext.id || `${pkg.publisher}.${pkg.name}`;
  const current = pkg.version || '0.0.0';
  const label = 'SVN Worktree';
  let installed = null; // version installed (or found installed) in this window, waiting for a reload
  let running = null;

  const config = () => core.readConfig(ctx.extensionPath);

  /** Background checks fail quietly (log only); the palette command shows it. */
  function fail(msg, detail, manual) {
    log(`업데이트 실패: ${detail}`);
    if (manual) vscode.window.showWarningMessage(`${label} 업데이트 실패: ${msg}`);
  }

  function askReload(version) {
    installed = version;
    vscode.window.showInformationMessage(`${label} ${version} 설치 완료. 창을 다시 로드하면 적용됩니다.`, '다시 로드')
      .then((a) => { if (a) vscode.commands.executeCommand('workbench.action.reloadWindow'); }, () => {});
  }

  async function checkOnce(manual) {
    const cfg = config();
    if (!cfg) {
      if (manual) vscode.window.showInformationMessage(`이 빌드에는 업데이트 위치(${core.CONFIG_FILE})가 없습니다.`);
      return { skipped: true };
    }
    if (cfg.error) { fail(cfg.error, cfg.error, manual); return { error: cfg.error }; }
    const url = cfg.updateUrl;
    const svnFail = (detail) => { fail(`SVN 경로가 올바르지 않거나 접근할 수 없습니다 (${url})`, detail, manual); return { error: detail }; };
    if (installed) {
      if (manual) askReload(installed);
      return { installed };
    }

    const tools = await env.detect();
    if (!tools.svn) return svnFail('svn.exe 를 찾을 수 없음');

    return store.withLock(path.join(store.appHome(), 'update.lock'), async () => {
      let newest;
      try { newest = await core.findNewest({ svnExe: tools.svn.path, url, pkgName: [cfg.updateName, pkg.name, id] }); } catch (e) { return svnFail(`svn list ${url}: ${e.message}`); }
      if (!newest || core.cmpVersion(newest.version, current) <= 0) {
        log(`업데이트 확인: 최신 버전 (${current}${newest ? `, SVN ${newest.version}` : ', SVN 에 VSIX 없음'})`);
        if (manual) vscode.window.showInformationMessage(`최신 버전입니다 (${current}).`);
        return { latest: true };
      }
      const already = core.installedVersion(path.dirname(ctx.extensionPath), id);
      if (already && core.cmpVersion(already, newest.version) >= 0) {
        log(`업데이트 확인: ${already} 가 이미 설치됨 (다시 로드 필요)`);
        askReload(already);
        return { installed: already };
      }
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svnwt-update-'));
      try {
        const dest = path.join(dir, path.basename(newest.file));
        try { await core.download({ svnExe: tools.svn.path, url, file: newest.file, dest }); } catch (e) { return svnFail(`svn export ${url}/${newest.file}: ${e.message}`); }
        try {
          await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(dest));
        } catch (e) {
          fail(`${newest.version} 설치 중 오류가 났습니다.`, `install ${dest}: ${e && e.message}`, manual);
          return { error: e && e.message };
        }
        log(`업데이트: ${current} → ${newest.version} 설치함 (${url}/${newest.file})`);
        askReload(newest.version);
        return { installed: newest.version };
      } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* temp */ }
      }
    }, { op: `${label} 업데이트`, timeoutMs: 5 * 60 * 1000 });
  }

  /** One check at a time; a check never throws. */
  function check(manual = false) {
    if (!running) {
      running = checkOnce(manual)
        .catch((e) => { fail('알 수 없는 오류가 났습니다.', e && e.stack, manual); return { error: e && e.message }; })
        .finally(() => { running = null; });
    }
    return running;
  }

  function start() {
    const off = (vscode.ExtensionMode && ctx.extensionMode !== undefined && ctx.extensionMode !== vscode.ExtensionMode.Production) ||
      process.env.SVNWT_NO_UPDATE;
    if (off || !config()) return false;
    const first = setTimeout(() => check(false), FIRST_CHECK_MS);
    const every = setInterval(() => check(false), EVERY_MS);
    ctx.subscriptions.push({ dispose() { clearTimeout(first); clearInterval(every); } });
    return true;
  }

  return { start, check };
}

module.exports = { createSelfUpdate };
