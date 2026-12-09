'use strict';
/**
 * VS Code's Agents window (checked with 1.148).
 *
 * It runs the extensions that declare `capabilities.agentsWindow` in package.json, but shows no extension views
 * (no task tree) and has no status bar; chat sessions there belong to a folder and are started with the window's own
 * command. What svnwt does differently in that window:
 * - the task list is a quick pick (svnwt.showTasks, rows from taskListRows below); the review panel, diffs and
 *   notifications work as in an editor window
 * - a chat request about a task goes into the session on screen (toShownSession below; the review and the diffs are
 *   tabs of that session), any other request starts a new session of the window (newSession below)
 * - worktree folders are not added to the workspace: the window owns its folder list (one folder per session)
 * - the title bar of a session shows a button for the session's task (menu agents/changes/actions/primary in
 *   package.json, context key svnwt.sessionTask from sessionTarget / sessionContext below): VS Code draws the first
 *   item as the button and puts the rest in its dropdown. The menu is proposed API (chatSessionsProvider): without
 *   it in argv.json (src/ext/proposedApi.js) VS Code leaves the button out
 *
 * No `vscode` required here; the caller passes it (test/agents-window.js).
 */
const path = require('path');
const { scopeWcState, taskRow } = require('./taskRow');

/** The window's workspace is this file in the user data folder, whatever folder the shown session has. */
const WORKSPACE_FILE = 'agent-sessions.code-workspace';
/** "New Session": args { prompt, prefillPrompt } start it in the folder and session type of the shown session. */
const NEW_SESSION_CMD = 'workbench.action.sessions.newChat';
/** Types into (or sends to) the chat of the session on screen: { query, isPartialQuery }. */
const SHOWN_SESSION_CMD = 'workbench.action.chat.open';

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
function taskListRows(service, { offerButtons = false } = {}) {
  const rows = [];
  const scopes = service.listScopes();
  if (!scopes.length) {
    return [
      { kind: 'action', command: 'svnwt.initScope', label: '폴더를 scope로 등록', description: '등록한 폴더는 작업마다 worktree를 따로 만들어 고칩니다', icon: ['root-folder'] },
      { kind: 'action', command: 'svnwt.checkEnvironment', label: '환경 점검 (Git / SVN)', icon: ['tools'] },
    ];
  }
  let archived = 0;
  let live = 0;
  for (const s of scopes) {
    rows.push({ kind: 'separator', label: `${s.id} · SVN r${s.revision}` });
    const tasks = service.listTasks({ scope: s.id });
    live += tasks.length;
    const wc = scopeWcState(service, s.id);
    for (const t of tasks.slice().reverse()) {
      const r = taskRow(service, s, t, tasks, wc);
      rows.push({ kind: 'task', task: t, label: `#${t.no} ${t.title}`, description: r.description, icon: r.icon });
    }
    const one = { scope: s }; // what the tree passes for a scope node
    if (!tasks.length) rows.push({ kind: 'action', command: 'svnwt.agent.newTask', args: [one], label: '작업 없음. 새 작업 만들기', icon: ['info'] });
    try { archived += service.listArchived({ scope: s.id }).length; } catch (_) { /* none */ }
  }
  const only = scopes.length === 1 ? [{ scope: scopes[0] }] : []; // several scopes: the command asks which
  rows.push({ kind: 'separator', label: '' });
  rows.push({ kind: 'action', command: 'svnwt.agent.newTask', args: only, label: '에이전트에게 새 작업 맡기기', icon: ['sparkle'] });
  rows.push({ kind: 'action', command: 'svnwt.createTask', args: only, label: '새 작업 만들기', icon: ['add'] });
  rows.push({ kind: 'action', command: 'svnwt.checkSvn', label: 'SVN 지금 확인', description: '서버 새 커밋 · 기준 갱신 · 커밋 완료', icon: ['cloud-download'] });
  if (live) rows.push({ kind: 'action', command: 'svnwt.archiveTasks', label: '여러 작업 보관…', icon: ['checklist'] });
  if (archived) rows.push({ kind: 'action', command: 'svnwt.showArchived', label: '보관된 작업 검색…', description: `${archived}개`, icon: ['history'] });
  let rules = 0;
  try { rules = service.listRules().length; } catch (_) { /* none */ }
  rows.push({ kind: 'action', command: 'svnwt.openRulesFile', label: '규칙 지침 파일 열기', description: `규칙 ${rules}개`, icon: ['law'] });
  if (offerButtons) rows.push({ kind: 'action', command: 'svnwt.agent.enableAgentsButtons', label: '제목 표시줄에 svnwt 버튼 표시 (실험)', description: '리뷰 열기 · 로컬에 반영 · 커밋 준비', icon: ['beaker'] });
  return rows;
}

/**
 * The task the shown session is about, from the session's folders (vscode.workspace.workspaceFolders in that window):
 * - a folder inside a task's worktree: that task
 * - a folder inside a scope's working copy, or one that contains it: the scope's one open task (진행 중 / 커밋 대기);
 *   with several open tasks nobody can tell which one the session works on
 * @returns {{kind:'task', scope:object, task:object} | {kind:'tasks', tasks:object[]} | {kind:'none'}}
 */
function sessionTarget(service, folders) {
  const scopes = new Map();
  for (const p of folders || []) {
    let hit;
    try { hit = service.findByPath(p); } catch (_) { continue; }
    if (hit.task) return { kind: 'task', scope: hit.scope, task: hit.task };
    if (hit.scope) scopes.set(hit.scope.id, hit.scope);
    const inside = hit.containedScopes || [];
    if (inside.length) for (const s of service.listScopes()) if (inside.includes(s.id)) scopes.set(s.id, s);
  }
  const open = [];
  for (const s of scopes.values()) {
    for (const t of service.listTasks({ scope: s.id })) if (t.status === 'active' || t.status === 'landed') open.push({ scope: s, task: t });
  }
  if (open.length === 1) return { kind: 'task', scope: open[0].scope, task: open[0].task };
  if (open.length) return { kind: 'tasks', tasks: open.map((o) => o.task) };
  return scopes.size ? { kind: 'scope' } : { kind: 'none' };
}

/**
 * Value of the context key svnwt.sessionTask, which the Agents window menus in package.json match on:
 * the task's contextValue as in the tree (task.<state>…, so the same buttons as its tree row), 'tasks' (several open
 * tasks) or 'scope' (no open task): the task list only, or '' (the folder is no scope: no button).
 */
function sessionContext(service, target) {
  if (target.kind === 'tasks' || target.kind === 'scope') return target.kind;
  if (target.kind !== 'task') return '';
  const tasks = service.listTasks({ scope: target.scope.id });
  return taskRow(service, target.scope, target.task, tasks, scopeWcState(service, target.scope.id)).contextValue;
}

/**
 * Whether a request about `task` belongs in the session on screen rather than in a new one. The review and the diffs
 * are tabs of the shown session, so a question asked from them continues that conversation. A new session only when
 * the shown one is clearly about something else: its folder is no scope at all, or it is another task's (that task's
 * worktree, or a scope whose one open task is another one).
 * @param {{kind:string, task?:object}} target sessionTarget of the shown session
 */
function requestInShownSession(target, task) {
  if (!target || target.kind === 'none') return false;
  return !(target.kind === 'task' && task && target.task.id !== task.id);
}

/**
 * The request into the session on screen (the new-session screen: it starts that session); `prefill` leaves it in
 * the input box. The Agents window registers the chat widget of the shown session for this command (checked with
 * 1.148: sessions.activeSessionChatRevealer). No mode argument: `ask` / `edit` are refused in that window.
 * @returns {Promise<boolean>} false: not the Agents window, or the command is not there
 */
async function toShownSession(vscode, prompt, { prefill = false } = {}) {
  if (!isAgentsWindow(vscode)) return false;
  if (!(await vscode.commands.getCommands(true)).includes(SHOWN_SESSION_CMD)) return false;
  await vscode.commands.executeCommand(SHOWN_SESSION_CMD, prefill ? { query: prompt, isPartialQuery: true } : { query: prompt });
  return true;
}

module.exports = { WORKSPACE_FILE, NEW_SESSION_CMD, SHOWN_SESSION_CMD, isAgentsWindow, newSession, toShownSession, requestInShownSession, taskListRows, sessionTarget, sessionContext };
