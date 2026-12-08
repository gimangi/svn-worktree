'use strict';
/**
 * Visual Studio on the same PC (src/core/visualStudio.js), from the VS Code side:
 *  - svnwt's entry in %USERPROFILE%\.mcp.json is kept pointing at this version's server, silently, once it is there
 *    (an entry written by an older version, changed git / svn paths),
 *  - when Visual Studio is installed and there is no entry yet, the user is asked once whether to add it,
 *  - a task's worktree can be opened in Visual Studio.
 * Nothing is installed into Visual Studio: its Copilot uses the same MCP server and the same task data.
 */
const fs = require('fs');
const path = require('path');
const vsCore = require('../core/visualStudio');
const vsTools = require('../mcp/vsTools');
const store = require('../core/store');

const ASK_AGAIN_MS = 7 * 24 * 3600 * 1000; // an offer left unanswered comes back after a week
const HOW = 'Visual Studio를 다시 시작한 뒤 Copilot Chat 에이전트 모드의 도구 목록에서 svnwt를 켜세요.';

function createVisualStudio({ vscode, service, log, entry, pickTask }) {
  // shared by every VS Code window (globalState is not): one window asks, the others see that it did
  const stateFile = () => path.join(store.appHome(), 'visualstudio.json');
  const state = () => store.readJson(stateFile(), null) || {};
  const saveState = (o) => { try { store.writeJson(stateFile(), Object.assign(state(), o)); } catch (e) { log(`visualstudio.json: ${e.message}`); } };

  /** An entry that is there but differs (older version, another path, changed git / svn settings): rewritten, silently. */
  function refresh() {
    let st;
    try { st = vsCore.mcpState(entry()); } catch (e) { log(`Visual Studio MCP 설정 확인 실패: ${e.message}`); return null; }
    if (st.state !== 'differs') return st;
    const r = vsCore.registerMcp(entry());
    log(r.error ? `Visual Studio MCP 설정 갱신 실패: ${r.error}` : `Visual Studio MCP 설정 갱신: ${r.file}`);
    return Object.assign({}, st, r);
  }

  /** Add (or rewrite) the entry and say what is left to do in Visual Studio. */
  async function register() {
    const r = vsCore.registerMcp(entry());
    if (r.skipped) { vscode.window.showInformationMessage('이 svnwt 홈(SVNWT_HOME)에서는 Visual Studio 설정을 쓰지 않습니다.'); return r; }
    if (r.error) { vscode.window.showErrorMessage(`Visual Studio 등록 실패: ${r.error}`); return r; }
    log(`Visual Studio MCP 설정 ${r.changed ? '기록' : '확인'}: ${r.file}`);
    const a = await vscode.window.showInformationMessage(`Visual Studio Copilot Chat에 svnwt를 등록했습니다. ${HOW}`, '설정 파일 열기');
    if (a === '설정 파일 열기') vscode.window.showTextDocument(vscode.Uri.file(r.file));
    return r;
  }

  /** Visual Studio is here, svnwt is in use and not registered there: ask once (again after a week when unanswered). */
  async function offer() {
    if (!vsCore.mcpFile()) return null;
    const st = state();
    if (st.declined || (st.offeredAt && Date.now() - st.offeredAt < ASK_AGAIN_MS)) return null;
    if (vsCore.mcpState(entry()).state !== 'none') return null;
    if (!service.listScopes().length) return null; // nothing to work on yet: asked once there is
    if (!vsCore.maybeInstalled()) return null;
    const list = await vsCore.installs();
    if (!list.length) return null;
    saveState({ offeredAt: Date.now() });
    const a = await vscode.window.showInformationMessage(
      `${list[0].name}의 Copilot Chat에도 svnwt를 등록할까요? 사용자 폴더의 .mcp.json에 svnwt 서버를 추가합니다.`,
      '등록', '다시 묻지 않음');
    if (a === '다시 묻지 않음') { saveState({ declined: true }); return null; }
    if (a !== '등록') return null;
    return register();
  }

  /** Is opening in Visual Studio worth offering (no process started)? */
  function available() {
    try { return vsCore.maybeInstalled(); } catch (_) { return false; }
  }

  /** Open a task's worktree in a new Visual Studio window: its solution (asked when there are several), else the folder. */
  async function openTask(arg) {
    const t = await pickTask(arg, (x) => x.status !== 'archived');
    const tool = vsTools.TOOLS.find((x) => x.name === 'svnwt_task_open');
    let r = await tool.handler(service, { task: t.id });
    if (!r.opened && r.candidates) {
      const pick = await vscode.window.showQuickPick(r.candidates, { placeHolder: `#${t.no} ${t.title}: Visual Studio에서 열 솔루션` });
      if (!pick) return null;
      r = await tool.handler(service, { task: t.id, solution: pick });
    }
    vscode.window.setStatusBarMessage(`#${t.no} Visual Studio에서 여는 중 (${fs.existsSync(r.target) && fs.statSync(r.target).isDirectory() ? '폴더' : path.basename(r.target)})`, 6000);
    return r;
  }

  function start(ctx, { delayMs = 20000 } = {}) {
    refresh();
    vscode.commands.executeCommand('setContext', 'svnwt.visualStudio', available()); // the tree's "Visual Studio에서 열기"
    const timer = setTimeout(() => { offer().catch((e) => log(`Visual Studio 등록 확인: ${e.message}`)); }, delayMs);
    ctx.subscriptions.push({ dispose: () => clearTimeout(timer) });
  }

  return { start, refresh, register, offer, available, openTask };
}

module.exports = { createVisualStudio, HOW };
