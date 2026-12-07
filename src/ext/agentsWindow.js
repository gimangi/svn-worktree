'use strict';
/**
 * VS Code's Agents window (checked with 1.148).
 *
 * It runs the extensions that declare `capabilities.agentsWindow` in package.json, but shows no extension views
 * (no task tree) and has no status bar; chat sessions there belong to a folder and are started with the window's own
 * command. What svnwt does differently in that window:
 * - the task list is a quick pick (svnwt.showTasks, rows from taskListRows below); the review panel, diffs and
 *   notifications work as in an editor window
 * - a chat request starts a new session of the window (newSession below)
 * - worktree folders are not added to the workspace: the window owns its folder list (one folder per session)
 *
 * No `vscode` required here; the caller passes it (test/agents-window.js).
 */
const path = require('path');
const { scopeWcState, taskRow } = require('./taskRow');

/** The window's workspace is this file in the user data folder, whatever folder the shown session has. */
const WORKSPACE_FILE = 'agent-sessions.code-workspace';
/** "New Session": args { prompt, prefillPrompt } start it in the folder and session type of the shown session. */
const NEW_SESSION_CMD = 'workbench.action.sessions.newChat';

function isAgentsWindow(vscode) {
  const f = vscode.workspace.workspaceFile;
  if (!f || f.scheme !== 'file') return false;
  return path.basename(f.fsPath || f.path || '').toLowerCase() === WORKSPACE_FILE;
}

/**
 * A new session with the request; `prefill` leaves it in the input box for the user to finish.
 * @returns {Promise<boolean>} false: not the Agents window, or the command is not there (another VS Code version)
 */
async function newSession(vscode, prompt, { prefill = false } = {}) {
  if (!isAgentsWindow(vscode)) return false;
  if (!(await vscode.commands.getCommands(true)).includes(NEW_SESSION_CMD)) return false;
  await vscode.commands.executeCommand(NEW_SESSION_CMD, prefill ? { prompt, prefillPrompt: true } : { prompt });
  return true;
}

/**
 * Rows of the task list: per scope its tasks (newest first, as in the tree), then what the tree's title bar offers.
 * @returns {Array<{kind:'separator', label:string}
 *   | {kind:'task', task:object, label:string, description:string, icon:string[]}
 *   | {kind:'action', command:string, args?:any[], label:string, description?:string, icon:string[]}>}
 */
function taskListRows(service) {
  const rows = [];
  const scopes = service.listScopes();
  if (!scopes.length) {
    return [
      { kind: 'action', command: 'svnwt.initScope', label: '폴더를 scope로 등록', description: 'SVN working copy 안의 폴더를 등록하면 작업마다 별도 worktree 에서 작업합니다', icon: ['root-folder'] },
      { kind: 'action', command: 'svnwt.checkEnvironment', label: '환경 점검 (Git / SVN)', icon: ['tools'] },
    ];
  }
  let archived = 0;
  for (const s of scopes) {
    rows.push({ kind: 'separator', label: `${s.id} · SVN r${s.revision}` });
    const tasks = service.listTasks({ scope: s.id });
    const wc = scopeWcState(service, s.id);
    for (const t of tasks.slice().reverse()) {
      const r = taskRow(service, s, t, tasks, wc);
      rows.push({ kind: 'task', task: t, label: `#${t.no} ${t.title}`, description: r.description, icon: r.icon });
    }
    const one = { scope: s }; // what the tree passes for a scope node
    if (!tasks.length) rows.push({ kind: 'action', command: 'svnwt.agent.newTask', args: [one], label: '작업 없음 — 새 작업 만들기', icon: ['info'] });
    try { archived += service.listArchived({ scope: s.id }).length; } catch (_) { /* none */ }
  }
  const only = scopes.length === 1 ? [{ scope: scopes[0] }] : []; // several scopes: the command asks which
  rows.push({ kind: 'separator', label: '' });
  rows.push({ kind: 'action', command: 'svnwt.agent.newTask', args: only, label: '새 작업 (에이전트에게 맡기기)', icon: ['sparkle'] });
  rows.push({ kind: 'action', command: 'svnwt.createTask', args: only, label: '새 작업 (직접)', icon: ['add'] });
  rows.push({ kind: 'action', command: 'svnwt.checkSvn', label: 'SVN 지금 확인', description: '서버 새 커밋 · 기준 갱신 · 커밋 완료', icon: ['cloud-download'] });
  if (archived) rows.push({ kind: 'action', command: 'svnwt.showArchived', label: '보관된 작업 검색…', description: `${archived}개`, icon: ['history'] });
  let rules = 0;
  try { rules = service.listRules().length; } catch (_) { /* none */ }
  rows.push({ kind: 'action', command: 'svnwt.openRulesFile', label: '규칙 지침 파일 열기', description: `규칙 ${rules}개`, icon: ['law'] });
  return rows;
}

module.exports = { WORKSPACE_FILE, NEW_SESSION_CMD, isAgentsWindow, newSession, taskListRows };
