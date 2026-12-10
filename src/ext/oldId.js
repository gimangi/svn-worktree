'use strict';
/**
 * The extension id changed from svnwt.svn-worktree to gimangi.svn-worktree. VS Code sees two different extensions,
 * so installing the new VSIX leaves the old one in place, and both register the same commands and views.
 * On activation (before anything is registered) the old one is uninstalled and the window is reloaded once asked.
 * A proposed-API entry the old id had in argv.json is given to the new id as well.
 * Settings (svnwt.*), keybindings and %LOCALAPPDATA%\svnwt are keyed by name, not by extension id, and stay.
 */
const proposedApi = require('./proposedApi');

const OLD_IDS = ['svnwt.svn-worktree'];

/** @returns {Promise<string[]>} the old ids that were uninstalled */
async function removeOldId({ vscode, ctx, log }) {
  const removed = [];
  for (const old of OLD_IDS) {
    if (old === ctx.extension.id) continue;
    try {
      if (proposedApi.listedInArgv(old) && !proposedApi.listedInArgv(ctx.extension.id)) proposedApi.allowInArgv(ctx.extension.id);
    } catch (e) { log(`argv.json (${old} → ${ctx.extension.id}): ${e.message}`); }
    if (!vscode.extensions.getExtension(old)) continue;
    try {
      await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', old);
      removed.push(old);
      log(`이전 ID 의 확장 ${old} 를 제거함`);
    } catch (e) { log(`이전 확장 ${old} 제거 실패: ${e && e.message}`); }
  }
  if (removed.length) {
    vscode.window.showInformationMessage('SVN Worktree: 확장 ID 가 바뀌어 이전 확장을 제거했습니다. 창을 다시 로드하면 정상 동작합니다.', '다시 로드')
      .then((a) => { if (a) vscode.commands.executeCommand('workbench.action.reloadWindow'); }, () => {});
  }
  return removed;
}

module.exports = { removeOldId, OLD_IDS };
