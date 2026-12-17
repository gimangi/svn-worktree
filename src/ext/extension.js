'use strict';
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Service, isInside, svnWcOf } = require('../core/service');
const env = require('../core/env');
const proc = require('../core/proc');
const store = require('../core/store');
const inUse = require('../core/inUse');
const { TaskTree, stateLabel } = require('./tree');
const { GitFs, SCHEME } = require('./gitfs');
const { ReviewPanel } = require('./review');
const setup = require('./setup');
const { setupAgent } = require('./agentUi');
const { createSvnWatch } = require('./svnWatch');
const { createLocalApply } = require('./localApply');
const { createLiveUi } = require('./live');
const { createLive } = require('../core/live');
const { createSaved } = require('./saved');
const { createCappedOutput } = require('./output');
const { createMemoryGuard } = require('./memoryGuard');
const unsaved = require('./unsaved');
const { createNotify, createTaskStates } = require('./notify');
const { shortStep, shortCommand } = require('./steps');
const agentsWindow = require('./agentsWindow');
const chatAttach = require('./chatAttach');
const windowRelay = require('./windowRelay');
const { taskRequestText } = chatAttach;
const { archiveCandidates } = require('./taskRow');
const proposedApi = require('./proposedApi');
const { createSelfUpdate } = require('./selfUpdate');
const { createHousekeeping } = require('./housekeeping');
const { createVisualStudio } = require('./visualStudio');
const viewedUi = require('./viewed');
const viewedCore = require('../core/viewed');

const { unlessStale } = createNotify(vscode);
let taskState = null; // why a late answer no longer applies (src/ext/notify.js), set in activate

let service;
let svnWatch = null;
let housekeeping = null; // 남은 worktree 정리, 저장 위치 이동, 커밋 완료 작업 보관 (src/ext/housekeeping.js)
let localApply = null; // 로컬 반영 (src/ext/localApply.js)
let liveUi = null; // 자동 반영 (src/ext/live.js)
let saved = null; // 보관본 list (src/ext/saved.js)
/** The 보관본 a flow just left in `dir` (stash/…, backups/…, discarded/…). */
const showSaved = (scopeId, dir) => (saved ? saved.showFolder(scopeId, dir) : undefined);
let memoryGuard = null; // VS Code 창 메모리 (src/ext/memoryGuard.js)
let selfUpdate = null; // SVN 폴더에서 새 VSIX 설치 (src/ext/selfUpdate.js)
let visualStudio = null; // 같은 PC 의 Visual Studio: MCP 등록, worktree 열기 (src/ext/visualStudio.js)
let taskView = null;
let treeTaskId = null; // last task selected in the tree (the tree's own selection is lost when it refreshes)
let tree;
let output;
let mcpRegistered = false;
let agent = null; // { runner, runBackground }

function log(msg) { if (output) output.appendLine(`[${new Date().toLocaleTimeString()}] ${msg}`); }

/** Accept tree elements, task objects, ids or worktree paths. */
function taskIdOf(arg) {
  if (!arg) return null;
  if (typeof arg === 'string') return arg;
  if (arg.task && arg.task.id) return arg.task.id;
  if (arg.id && arg.branch) return arg.id;
  // a file or folder of a worktree. The menus of the Agents window pass the session's resource: that names no task
  if (arg instanceof vscode.Uri) {
    if (arg.scheme !== 'file') return null;
    try { const hit = service.findByPath(arg.fsPath); return hit.task ? hit.task.id : null; } catch (_) { return null; }
  }
  return null;
}

// Agents window: the task of the shown session (src/ext/agentsWindow.js sessionTarget). Its button in the title bar
// is shown on the context key svnwt.sessionTask and runs the usual commands, which then mean this task.
let sessionTgt = { kind: 'none' };
let sessionCtx = null; // the value the context key has now
function syncSessionTask() {
  if (!agentsWindow.isAgentsWindow(vscode)) return;
  let v = '';
  try {
    const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
    sessionTgt = agentsWindow.sessionTarget(service, folders);
    v = agentsWindow.sessionContext(service, sessionTgt);
  } catch (e) {
    sessionTgt = { kind: 'none' };
    log(`Agents 창: 세션의 작업을 알 수 없습니다 (${e.message})`);
  }
  if (v === sessionCtx) return;
  sessionCtx = v;
  vscode.commands.executeCommand('setContext', 'svnwt.sessionTask', v);
}
/** @returns {object|null} null in an editor window, and when the session's folder is no scope / has several open tasks */
function sessionTask() {
  syncSessionTask();
  return sessionTgt.kind === 'task' ? sessionTgt.task : null;
}

async function pickTask(arg, filter) {
  const id = taskIdOf(arg);
  if (id) return service.resolveTask(id).task;
  const tasks = service.listTasks().filter((t) => !filter || filter(t));
  const ofSession = sessionTask();
  if (ofSession) { const t = tasks.find((x) => x.id === ofSession.id); if (t) return t; }
  // Active editor inside a worktree => that task.
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document.uri.scheme === 'file') {
    const hit = service.findByPath(ed.document.uri.fsPath);
    if (hit.task && tasks.some((t) => t.id === hit.task.id)) return hit.task;
  }
  if (!tasks.length) throw new Error('이 명령을 쓸 수 있는 작업이 없습니다.');
  if (tasks.length === 1) return tasks[0];
  // a command run again after "저장하고 계속": the task picked the first time
  if (pickTask.reuse && tasks.some((t) => t.id === pickTask.reuse)) return service.resolveTask(pickTask.reuse).task;
  const pick = await vscode.window.showQuickPick(tasks.map((t) => ({ label: `#${t.no} ${t.title}`, description: stateLabel(t), detail: t.workPath, t })), { placeHolder: '작업 선택' });
  if (!pick) throw new Error('취소됨');
  pickTask.last = pick.t.id;
  return pick.t;
}

async function pickScope(arg) {
  if (arg && arg.scope && arg.scope.id) return arg.scope;
  if (arg && arg.kind === 'task') return service.resolveScope(arg.task.scopeId);
  const scopes = service.listScopes();
  if (!scopes.length) throw Object.assign(new Error('등록된 프로젝트가 없습니다.'), { code: 'NO_SCOPE' });
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document.uri.scheme === 'file') {
    const hit = service.findByPath(ed.document.uri.fsPath);
    if (hit.scope) return hit.scope;
  }
  if (scopes.length === 1) return scopes[0];
  const pick = await vscode.window.showQuickPick(scopes.map((s) => ({ label: s.id, description: `r${s.revision}`, detail: s.svnPath, s })), { placeHolder: '프로젝트 선택' });
  if (!pick) throw new Error('취소됨');
  return pick.s;
}

function refreshAll() {
  if (tree) tree.refresh();
  ReviewPanel.refreshAll();
  viewedUi.follow();
  syncWelcome();
  syncSessionTask();
}

/**
 * The tree's welcome text ("폴더를 프로젝트로 등록") is shown on the context key svnwt.noScope, which only this code
 * sets. An empty tree alone showed it too: while the extension was still starting (a window start, the extension
 * host restarting when the window becomes a workspace) it looked as if every scope and task was gone.
 */
let noScope = null;
let manyScopes = null;
function syncWelcome() {
  let none = false;
  let many = false;
  try { const n = service.listScopes().length; none = !n; many = n > 1; } catch (_) { /* unreadable: not "no scope" */ }
  // the 로컬 반영 screen of one scope offers every scope in its title bar
  if (many !== manyScopes) { manyScopes = many; vscode.commands.executeCommand('setContext', 'svnwt.manyScopes', many); }
  if (none === noScope) return;
  vscode.commands.executeCommand('setContext', 'svnwt.hasScope', !none);
  noScope = none;
  vscode.commands.executeCommand('setContext', 'svnwt.noScope', none);
}

async function withProgress(title, fn) {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, fn);
}

/** Like withProgress, with a cancel button: cancelling sets token.cancelled and kills the running svn/git command. */
async function withCancel(title, fn) {
  return withSteps(title, true, fn);
}

/**
 * Progress notification that shows the current step and, when one runs over 2 s, the svn/git command it waits on
 * ("svn status 12초째"). Steps come from service._step; commands from proc.inFlight.
 */
function withSteps(title, cancellable, fn) {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable }, (progress, ct) => {
    const token = { cancelled: false };
    const t0 = Date.now();
    let step = '';
    const prev = service.onProgress;
    // the step's name only (src/ext/steps.js): counts, file lists and folders are in the output panel
    service.onProgress = (m) => { step = shortStep(m) || step; show(); };
    const show = () => {
      const slow = proc.inFlight().sort((a, b) => b.ms - a.ms)[0];
      const cmd = slow && slow.ms > 2000 ? ` · ${shortCommand(slow.line)} ${Math.round(slow.ms / 1000)}초째` : '';
      progress.report({ message: `${Math.round((Date.now() - t0) / 1000)}초 · ${step || '시작'}${cmd}` });
    };
    const tick = setInterval(show, 1000);
    if (cancellable) {
      ct.onCancellationRequested(() => {
        token.cancelled = true;
        log(`${title} 취소 요청: 실행 중인 명령 ${proc.killAll()}개 중지, 원래 상태로 되돌리는 중`);
        vscode.window.showInformationMessage('취소하는 중입니다. 빼 둔 변경을 되돌린 뒤 끝납니다.');
      });
    }
    return Promise.resolve().then(() => fn(token)).finally(() => { clearInterval(tick); service.onProgress = prev; });
  });
}

// ------------------------------------------------------------------ workspace folders
function workspaceHas(p) {
  return (vscode.workspace.workspaceFolders || []).findIndex((f) => f.uri.fsPath.toLowerCase() === path.resolve(p).toLowerCase());
}

function addToWorkspace(task) {
  if (workspaceHas(task.workPath) >= 0) return false;
  const n = (vscode.workspace.workspaceFolders || []).length;
  return vscode.workspace.updateWorkspaceFolders(n, 0, { uri: vscode.Uri.file(task.workPath), name: `[svnwt] #${task.no} ${task.title}` });
}

/**
 * Adding a folder to a window that has a single folder (or none) open turns the window into an "Untitled (Workspace)"
 * and VS Code restarts the extension host for it: whatever this code was about to do next (open the review, ask
 * "채팅에 첨부", start the agent) never happens, and notifications already shown lose their buttons.
 * A window that already is a workspace (workspaceFile set) just gets the folder.
 */
const RESUME_KEY = 'svnwt.resumeAfterRestart';
const RESUME_MAX_MS = 2 * 60 * 1000;
const addRestartsHost = () => !vscode.workspace.workspaceFile;

/**
 * Add the task's worktree folder. `then` says what follows ({ kind: 'created' | 'agent' | 'chat', prompt?, ... });
 * when the extension host restarts, the new one finds it and carries on (resumeAfterRestart).
 * @returns {Promise<boolean>} added (when this returns at all: not when the host restarts)
 */
async function addToWorkspaceThen(task, then) {
  if (workspaceHas(task.workPath) >= 0) return true;
  // the Agents window owns its folder list (the folder of the shown session): a folder added here is gone again with
  // the next session, and the sessions there do not need it to work in the worktree
  if (agentsWindow.isAgentsWindow(vscode)) return false;
  if (!then || !extCtx || !addRestartsHost()) return !!addToWorkspace(task);
  const rec = Object.assign({ task: task.id, workPath: task.workPath, at: Date.now() }, then);
  const fresh = () => extCtx.globalState.get(RESUME_KEY, []).filter((r) => Date.now() - r.at < RESUME_MAX_MS);
  await extCtx.globalState.update(RESUME_KEY, [...fresh(), rec]);
  const forget = () => extCtx.globalState.update(RESUME_KEY, fresh().filter((r) => !(r.task === rec.task && r.at === rec.at)));
  if (!addToWorkspace(task)) { await forget(); return false; }
  // The host that restarts never sees the folder arrive (it is stopped first). Seeing it: no restart, go on here.
  const here = await new Promise((r) => {
    const d = vscode.workspace.onDidChangeWorkspaceFolders(() => { d.dispose(); r(true); });
    setTimeout(() => { d.dispose(); r(workspaceHas(task.workPath) >= 0); }, 15000);
  });
  await forget();
  return here;
}

/** "작업 #N 을 만들었습니다" with what to do next (also shown again after the restart above). */
function offerCreated(t, { added, title, description }) {
  const agents = agentsWindow.isAgentsWindow(vscode); // no worktree folders in that window's workspace
  const actions = ['채팅에 첨부', ...(added || agents ? [] : ['작업 영역에 추가']), '새 창에서 열기'];
  unlessStale(vscode.window.showInformationMessage(
    `#${t.no} "${t.title}" 작업을 ${added ? '만들고 worktree를 작업 영역에 추가했습니다.' : '만들었습니다.'}`, ...actions), () => taskState.open(t)).then(async (a) => {
    if (a === '작업 영역에 추가') addToWorkspace(t);
    if (a === '새 창에서 열기') vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(t.workPath), { forceNewWindow: true });
    if (a === '채팅에 첨부') {
      // the chat needs the folder; in a single-folder window that restarts the host, and the text follows then
      const q = `svnwt 작업 ${t.id} (worktree: ${t.workPath}) 를 진행해줘. 목표: ${title || t.title}${description ? ' — ' + description : ''}`;
      if (!added && !agents && !(await addToWorkspaceThen(t, { kind: 'copilot', query: q }))) return;
      await attachToChat(q);
    }
  }, (e) => log(`새 작업 알림: ${e.message}`));
}

/** After a restart caused by addToWorkspaceThen: do what was about to follow. */
async function resumeAfterRestart(ctx, agentReady) {
  const all = ctx.globalState.get(RESUME_KEY, []);
  if (!all.length) return;
  const live = all.filter((r) => Date.now() - r.at < RESUME_MAX_MS);
  const mine = live.filter((r) => workspaceHas(r.workPath) >= 0); // this is the window the folder was added to
  await ctx.globalState.update(RESUME_KEY, live.filter((r) => !mine.includes(r)));
  for (const r of mine) {
    let t;
    try { t = service.resolveTask(r.task).task; } catch (_) { continue; }
    log(`#${t.no}: 창이 작업 영역으로 전환되어 확장이 다시 시작됨 → 이어서 진행 (${r.kind})`);
    try {
      ReviewPanel.show(ctxApi, t.id, { preserveFocus: r.kind !== 'agent' });
      if (r.kind === 'created') offerCreated(t, { added: true, title: r.title, description: r.description });
      else if (r.kind === 'copilot') await attachToChat(r.query);
      else if (r.kind === 'agent') { const a = await agentReady; if (a) await a.runBackground(t.id, r.prompt); }
      else if (r.kind === 'chat') {
        // the chat request was cut off by the restart: it cannot be continued from here, only asked again
        const a = await unlessStale(vscode.window.showInformationMessage(
          `#${t.no} 창이 작업 영역으로 전환되어 채팅 요청이 중단됐습니다. 같은 요청으로 이어서 할까요?`, '채팅에서 이어가기', '백그라운드로 진행'), () => taskState.open(t));
        if (a === '채팅에서 이어가기') await vscode.commands.executeCommand('workbench.action.chat.open', { query: `@svnwt /continue ${t.no} ${r.prompt}` });
        if (a === '백그라운드로 진행') { const ag = await agentReady; if (ag) await ag.runBackground(t.id, r.prompt); }
      }
    } catch (e) { log(`이어서 진행 실패 #${t.no}: ${e.message}`); }
  }
}

async function removeFromWorkspace(task) {
  const i = workspaceHas(task.workPath);
  if (i < 0) return;
  const done = new Promise((r) => {
    const d = vscode.workspace.onDidChangeWorkspaceFolders(() => { d.dispose(); r(); });
    setTimeout(r, 3000);
  });
  vscode.workspace.updateWorkspaceFolders(i, 1);
  await done;
}

/** Drop "[svnwt] ..." workspace folders whose worktree was removed (by the agent, another window or a demo reset). */
function pruneWorkspaceFolders() {
  const folders = vscode.workspace.workspaceFolders || [];
  for (let i = folders.length - 1; i >= 1; i--) {
    const f = folders[i];
    if (!f.name.startsWith('[svnwt]') || f.uri.scheme !== 'file') continue;
    let live = fs.existsSync(f.uri.fsPath);
    if (live) {
      const hit = service.findByPath(f.uri.fsPath);
      live = !!(hit.task && hit.task.status !== 'archived');
    }
    if (!live) {
      log(`작업 영역에서 제거 (worktree 없음): ${f.uri.fsPath}`);
      return vscode.workspace.updateWorkspaceFolders(i, 1);
    }
  }
  return false;
}

function nextFolderChange() {
  return new Promise((r) => {
    const d = vscode.workspace.onDidChangeWorkspaceFolders(() => { d.dispose(); r(); });
    setTimeout(() => { d.dispose(); r(); }, 3000);
  });
}

/** New task created by the agent (MCP) for a working copy open in this window => add its worktree folder. */
async function autoAddWorktrees(ctx) {
  // updateWorkspaceFolders must not be called again before the previous change is applied
  for (let i = 0; i < 20; i++) {
    let changed = false;
    try { changed = pruneWorkspaceFolders(); } catch (e) { log(`prune: ${e.message}`); }
    if (!changed) break;
    await nextFolderChange();
  }
  const mode = vscode.workspace.getConfiguration('svnwt').get('addWorktreeToWorkspace');
  if (mode === 'never' || agentsWindow.isAgentsWindow(vscode)) return;
  const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  if (!folders.length) return;
  const seen = new Set(ctx.workspaceState.get('svnwt.seenTasks', []));
  const fresh = service.listTasks().filter((t) => !seen.has(t.id) && t.status === 'active' && Date.now() - Date.parse(t.createdAt) < 5 * 60 * 1000);
  for (const t of fresh) {
    seen.add(t.id);
    // made by Copilot in Visual Studio: it is worked on there (a folder added here would also reload a single-folder window)
    if (t.client === 'visualstudio') continue;
    let scope;
    try { scope = service.resolveScope(t.scopeId); } catch (_) { continue; }
    const related = folders.some((f) => isInside(f, scope.svnPath) || isInside(scope.svnPath, f) || isInside(f, scope.worktreeRoot));
    if (!related || workspaceHas(t.workPath) >= 0) continue;
    if (mode === 'ask') {
      const a = await unlessStale(vscode.window.showInformationMessage(`새 작업 #${t.no} "${t.title}"의 worktree를 작업 영역에 추가할까요?`, '추가', '건너뛰기'), (x) => (x === '추가' ? taskState.open(t) : null));
      if (a !== '추가') continue;
    }
    log(`worktree 추가: ${t.workPath}`);
    if (addToWorkspace(t)) await nextFolderChange();
  }
  await ctx.workspaceState.update('svnwt.seenTasks', [...seen].slice(-500));
}

// ------------------------------------------------------------------ diff helpers
/**
 * The two sides of a task file diff. The right side is the worktree file read-only (GitFs.uriWork): a diff is for
 * reading. `edit` (편집 모드): the file itself, as VS Code edits it.
 */
function diffUris(scope, task, base, f, tip, edit) {
  const left = f.status === 'A' ? GitFs.uri(scope.id, 'empty', f.path) : GitFs.uri(scope.id, base, f.from || f.path);
  const file = () => path.join(task.workPath, ...f.path.split('/'));
  // archived: no worktree, the right side is the kept tip commit
  const right = f.status === 'D' ? GitFs.uri(scope.id, 'empty', f.path)
    : task.status === 'archived' ? GitFs.uri(scope.id, tip, f.path)
      : edit ? vscode.Uri.file(file()) : GitFs.uriWork(scope.id, task.id, f.path, file());
  return { left, right };
}
const EDIT_MARK = ' — 편집';
/** Tab title of a task file diff: "name (rN ↔ #no i/n)", in the edit mode with " — 편집" behind it. */
const diffLabel = (scope, task, f, i, n, right) => `${path.posix.basename(f.path)} (r${scope.revision} ↔ #${task.no}${n > 1 ? ` ${i + 1}/${n}` : ''})${right.scheme === 'file' ? EDIT_MARK : ''}`;

/**
 * Where a task's diff / file opens. Always in the window of the task's review panel (also when the panel was
 * moved to a new window and the click came from the sidebar of the main window):
 * - svnwt.diffPlacement "review" (default): in the review panel's own tab group, full width, so VS Code shows the
 *   two sides next to each other; one preview tab is reused, and the diff title bar has 이전/다음 파일 and 리뷰 화면
 * - "beside": next to the review panel (narrow: VS Code may switch to the inline diff)
 * - "window": in a separate window of its own (the first diff is moved there, later ones reuse it)
 * Without an open review panel: the active editor group.
 * 새 창으로 분리 / 리뷰 화면 탭으로 in the diff title bar's "…" menu switch between "window" and "review" and save the
 * choice in the setting, so the next diff opens the same way.
 */
const diffPlacement = () => vscode.workspace.getConfiguration('svnwt').get('diffPlacement', 'review');
const setDiffPlacement = (v) => vscode.workspace.getConfiguration('svnwt').update('diffPlacement', v, vscode.ConfigurationTarget.Global);
const isReviewTab = (t) => t.input instanceof vscode.TabInputWebview && /svnwt\.review/.test(t.input.viewType);
const isTaskDiffTab = (t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === SCHEME && /↔ #\d+/.test(String(t.label));
/** The tab group holding a detached task diff (no review panel in it): the separate diff window. */
function detachedDiffGroup() {
  try { return vscode.window.tabGroups.all.find((g) => g.tabs.some(isTaskDiffTab) && !g.tabs.some(isReviewTab)) || null; } catch (_) { return null; }
}
async function focusReviewOf(taskId) {
  const rp = ReviewPanel.panels.get(taskId);
  if (!rp || rp.disposed) return false;
  rp.panel.reveal(rp.panel.viewColumn, false); // makes its group (and window) the active one
  await new Promise((r) => setTimeout(r, 60));
  return true;
}
async function showOptions(taskId) {
  if (taskId && await focusReviewOf(taskId)) {
    // the review's own column by number: "active" can still be another window (a detached diff window)
    const col = ReviewPanel.panels.get(taskId).panel.viewColumn || vscode.ViewColumn.Active;
    return diffPlacement() === 'beside'
      ? { preview: true, preserveFocus: false, viewColumn: vscode.ViewColumn.Beside }
      : { preview: true, preserveFocus: false, viewColumn: col };
  }
  return { preview: true };
}

let extCtx = null;
/**
 * In a narrow editor VS Code merges the two sides into one column (diffEditor.useInlineViewWhenSpaceIsLimited,
 * at or below diffEditor.renderSideBySideInlineBreakpoint pixels). Asked once, and only when a task diff really
 * was that narrow: keep the two sides always. It is the user's own editor setting, so it is only changed on
 * their yes. `width`: pixels of the editor the diff opened in (the review panel reports its own width, the diff
 * replaces it in the same group); unknown (opened from the tree, a separate window) = not asked.
 */
async function offerSideBySide(width) {
  try {
    if (!extCtx || extCtx.globalState.get('diffSideBySideAsked')) return;
    const cfg = vscode.workspace.getConfiguration('diffEditor');
    if (cfg.get('useInlineViewWhenSpaceIsLimited') === false || cfg.get('renderSideBySide') === false) return;
    const limit = Number(cfg.get('renderSideBySideInlineBreakpoint')) || 900;
    if (!(width > 0) || width > limit) return;
    await extCtx.globalState.update('diffSideBySideAsked', true);
    const a = await vscode.window.showInformationMessage('칸이 좁아 diff가 한 줄로 합쳐졌습니다. 항상 좌우로 볼까요? (diffEditor.useInlineViewWhenSpaceIsLimited 설정을 끕니다)', '항상 좌우로', '그대로');
    if (a === '항상 좌우로') await cfg.update('useInlineViewWhenSpaceIsLimited', false, vscode.ConfigurationTarget.Global);
  } catch (_) { /* optional */ }
}

/**
 * Another extension's keybinding on the same key wins over ours when it sits further down its own list
 * (VS Code ranks extension keybindings by 400 + their position; e.g. Visual Studio Keymap puts Shift+Alt+←/→ =
 * column select at 29/32 of 51). User keybindings always win, so on a yes the diff keys go there, with the same
 * "only in a svnwt diff" condition: everywhere else the other extension's key still works.
 */
const NAV_CMDS = ['svnwt.nextChange', 'svnwt.prevChange', 'svnwt.nextUnread', 'svnwt.prevUnread'];
const normKey = (k) => { const p = String(k || '').toLowerCase().split('+').map((x) => x.trim()); const key = p.pop(); return [...p.sort(), key].join('+'); };
const platKey = (b) => (process.platform === 'win32' ? b.win : process.platform === 'darwin' ? b.mac : b.linux) || b.key;
const keyLabel = (k) => k.split('+').map((x) => ({ alt: 'Alt', shift: 'Shift', ctrl: 'Ctrl', cmd: 'Cmd', left: '←', right: '→', up: '↑', down: '↓' }[x] || x)).join('+');
function navKeyConflicts() {
  const own = ((extCtx.extension.packageJSON.contributes || {}).keybindings || []).map((b, i) => ({ b, w: i + 1 })).filter((x) => NAV_CMDS.includes(x.b.command));
  const appRoot = path.resolve(vscode.env.appRoot).toLowerCase();
  const out = [];
  for (const e of vscode.extensions.all) {
    if (e.id === extCtx.extension.id || path.resolve(e.extensionPath).toLowerCase().startsWith(appRoot)) continue; // built-in ones rank below every installed extension
    const kb = ((e.packageJSON || {}).contributes || {}).keybindings;
    (Array.isArray(kb) ? kb : kb ? [kb] : []).forEach((b, i) => {
      if (!b || !b.command || b.when === 'false' || String(b.command).startsWith('-')) return;
      const k = normKey(platKey(b));
      const m = own.find((x) => normKey(platKey(x.b)) === k);
      if (m && i + 1 >= m.w) out.push({ ext: e, key: k, mine: m.b, theirs: b.command });
    });
  }
  return out;
}
/** Outside strings: drop // and block comments of a JSONC text. */
function stripJsonComments(s) {
  let out = '';
  for (let i = 0, str = false; i < s.length; i++) {
    const c = s[i];
    if (str) { out += c; if (c === '\\') out += s[++i] || ''; else if (c === '"') str = false; continue; }
    if (c === '"') { str = true; out += c; continue; }
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && s[i + 1] === '*') { i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  return out;
}
/** The user's keybindings.json of this profile (…/User[/profiles/<id>]/globalStorage/<extension> → ../../keybindings.json). */
const userKeysFile = () => path.join(extCtx.globalStorageUri.fsPath, '..', '..', 'keybindings.json');
const userKeysText = () => { try { return fs.readFileSync(userKeysFile(), 'utf8'); } catch (_) { return ''; } };
const hasUserKey = (plain, b) => plain.includes(JSON.stringify(b.command)) && new RegExp(`"key"\\s*:\\s*"${platKey(b).replace(/[+]/g, '\\+')}"`, 'i').test(plain);
const NAV_KEYS_MARK = '// svnwt: diff 에서 변경·파일 이동';
/**
 * 0.5.13 moved the diff keys from Alt(+Shift)+←/→ to Alt(+Shift)+↑/↓. The entries addNavKeysToUser wrote to the
 * user's keybindings.json (below its own comment line) would keep the old keys alive: move those too.
 * 0.5.25: Alt+Shift+↑/↓ moved from 이전/다음 파일 to 이전/다음 안 읽은 블록: the entries written for them follow.
 */
function migrateNavKeys() {
  try {
    const text = userKeysText();
    const mark = text.indexOf(NAV_KEYS_MARK);
    if (mark < 0) return;
    const re = /("key"\s*:\s*"(?:shift\+alt|alt\+shift|alt)\+)(left|right)("\s*,\s*"command"\s*:\s*"svnwt\.(?:next|prev)(?:Change|File)")/gi;
    // 0.5.16: only in the read-only diff (in the edit mode Alt(+Shift)+↑/↓ move / copy lines as everywhere else)
    const readOnly = (obj) => obj.replace(/("when"\s*:\s*")((?:[^"\\]|\\.)*)(")/, (m, a, w, b) => (w.includes('svnwt.diffEditing') ? m : `${a}${w} && !svnwt.diffEditing${b}`));
    const next = text.slice(0, mark) + text.slice(mark).replace(re, (_m, a, k, b) => a + (k.toLowerCase() === 'right' ? 'down' : 'up') + b)
      .replace(/\{[^{}]*"command"\s*:\s*"svnwt\.(?:next|prev)(?:Change|File|Unread)"[^{}]*\}/g, readOnly)
      .replace(/("command"\s*:\s*"svnwt\.(?:next|prev))File"/g, '$1Unread"');
    if (next === text) return;
    fs.writeFileSync(userKeysFile(), next);
    log('사용자 단축키(keybindings.json)의 svnwt diff 단축키를 지금 버전에 맞게 고쳤습니다 (보기 전용 diff의 Alt+↑/↓ 변경, Alt+Shift+↑/↓ 안 읽은 블록).');
  } catch (e) { log('사용자 단축키 옮기기: ' + e.message); }
}
async function addNavKeysToUser(conflicts) {
  const mine = [...new Map(conflicts.map((x) => [x.mine.command, x.mine])).values()];
  await vscode.commands.executeCommand('workbench.action.openGlobalKeybindingsFile');
  let ed = null;
  for (let i = 0; i < 40; i++) {
    ed = vscode.window.activeTextEditor;
    if (ed && /keybindings\.json$/i.test(ed.document.uri.path)) break;
    ed = null;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ed) throw new Error('keybindings.json을 열지 못했습니다');
  const doc = ed.document;
  const text = doc.getText();
  const plain = stripJsonComments(text);
  const add = mine.filter((b) => !hasUserKey(plain, b));
  if (add.length) {
    const body = add.map((b) => JSON.stringify({ key: platKey(b), command: b.command, when: b.when }, null, 2).replace(/^/gm, '  ')).join(',\n');
    const end = text.lastIndexOf(']');
    const ok = await ed.edit((eb) => {
      if (end < 0 || !/\[/.test(plain)) { eb.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)), `[\n${body}\n]\n`); return; }
      const before = stripJsonComments(text.slice(0, end)).trimEnd();
      const comma = before.endsWith('[') || before.endsWith(',') ? '' : ',';
      eb.insert(doc.positionAt(end), `${comma}\n  ${NAV_KEYS_MARK} (다른 확장의 같은 단축키보다 먼저)\n${body}\n`);
    });
    if (!ok) throw new Error('keybindings.json을 고치지 못했습니다');
    await doc.save();
  }
  if (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document === doc) await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  log(`사용자 단축키에 추가: ${add.map((b) => `${platKey(b)} → ${b.command}`).join(', ') || '(이미 있음)'}`);
  vscode.window.showInformationMessage(`사용자 단축키(keybindings.json)에 추가했습니다: ${mine.map((b) => keyLabel(normKey(platKey(b)))).join(', ')}. svnwt diff에서만 동작합니다.`);
}
/** Asked once per set of extensions and keys they take from the diff. */
async function offerNavKeys() {
  try {
    if (!extCtx) return;
    const plain = stripJsonComments(userKeysText());
    const c = navKeyConflicts().filter((x) => !hasUserKey(plain, x.mine)); // already the user's own keys: those win
    if (!c.length) return;
    const ids = [...new Set(c.map((x) => x.ext.id))].sort().join(',') + '|' + [...new Set(c.map((x) => x.key))].sort().join(',');
    if (extCtx.globalState.get('navKeysAsked') === ids) return;
    await extCtx.globalState.update('navKeysAsked', ids);
    const name = (e) => { const n = e.packageJSON.displayName; return n && !/^%.*%$/.test(n) ? n : e.id; };
    const names = [...new Set(c.map((x) => name(x.ext)))].join(', ');
    const keys = [...new Set(c.map((x) => keyLabel(x.key)))].join(', ');
    const a = await vscode.window.showInformationMessage(`${names} 확장이 ${keys} 단축키를 먼저 가져가 svnwt diff에서 동작하지 않습니다. svnwt diff에서만 쓰도록 사용자 단축키(keybindings.json)에 추가할까요?`, '추가', '그대로');
    if (a === '추가') await addNavKeysToUser(c);
  } catch (e) { log('단축키 충돌 확인: ' + e.message); vscode.window.showWarningMessage('사용자 단축키에 추가하지 못했습니다: ' + e.message); }
}

// the diff on screen and its place in the task's file list (이전/다음 파일)
let diffNav = null;
let gitFs = null; // the svnwt-git file system (its blob cache, read ahead by warmChanges)
/**
 * The tab the user is in. With a diff in a separate window VS Code keeps reporting the main window's group as
 * the active one, while activeTextEditor is the diff's editor: prefer the diff tab that shows that editor.
 */
const activeTab = () => {
  try {
    const ed = vscode.window.activeTextEditor;
    const u = ed && ed.document.uri.toString();
    if (u) {
      for (const g of vscode.window.tabGroups.all) {
        const t = g.activeTab;
        if (t && t.input instanceof vscode.TabInputTextDiff && (t.input.modified.toString() === u || t.input.original.toString() === u)) return t;
      }
    }
    return vscode.window.tabGroups.activeTabGroup.activeTab;
  } catch (_) { return null; }
};
/** A task file diff tab (label "name (rN ↔ #no i/n)"): its scope, task number and the two sides. */
function taskDiffOf(tab) {
  if (!tab || !isTaskDiffTab(tab)) return null;
  const m = /↔ #(\d+)/.exec(String(tab.label));
  const parts = tab.input.original.path.replace(/^\//, '').split('/');
  const mod = tab.input.modified;
  // edit: the right side is the worktree file itself. canEdit: its read-only view (not a deleted file, not an archived task)
  return { scopeId: parts[0], no: m[1], rel: parts.slice(2).join('/'), left: tab.input.original.toString(), right: mod.toString(),
    edit: mod.scheme === 'file', canEdit: mod.scheme === SCHEME && !!GitFs.parse(mod).work };
}
function updateDiffNavContext() {
  const tab = activeTab();
  const inp = tab && tab.input;
  // any task diff tab counts, not only the last one opened (an older tab, a tab restored after a reload)
  const k = taskDiffOf(tab);
  const on = !!((diffNav && inp instanceof vscode.TabInputTextDiff && inp.modified.toString() === diffNav.right) || k);
  const changes = on ? null : vscode.window.tabGroups.activeTabGroup.activeTab;
  vscode.commands.executeCommand('setContext', 'svnwt.diffNav', on);
  vscode.commands.executeCommand('setContext', 'svnwt.changesNav', !!changes && !!changesTaskOf(changes));
  vscode.commands.executeCommand('setContext', 'svnwt.diffEditing', !!(k && k.edit));
  vscode.commands.executeCommand('setContext', 'svnwt.diffCanEdit', !!(k && k.canEdit));
  vscode.commands.executeCommand('setContext', 'svnwt.changesCanEdit', !!changes && changesCanEdit(changes));
  // a diff tab from before 0.5.13 (restored after the upgrade): on the file itself without having been asked to
  if (k && k.edit && !String(tab.label).endsWith(EDIT_MARK) && !legacyTried.has(k.right)) { legacyTried.add(k.right); setDiffEdit(false, { legacy: true }); }
  viewedUi.onDiff();
}
const legacyTried = new Set(); // right-side URIs of old diff tabs already turned read-only (or left alone: unsaved edits)
// multi-file diff tabs opened by openChanges / openCommit: tab label -> task id (Esc goes back to that task's review)
const changesTabs = new Map();
/** The task of a multi-file diff tab of ours ("#no title — 변경 사항 (n)", "#no sha subject (n)"), else null. */
function changesTaskOf(tab) {
  if (!tab || tab.input instanceof vscode.TabInputTextDiff || tab.input instanceof vscode.TabInputText || tab.input instanceof vscode.TabInputWebview) return null;
  const label = String(tab.label || '');
  // VS Code appends the number of files to the label once the diff is loaded ("… (3 files)", in the display language)
  for (const [k, id] of changesTabs) if (label === k || label.startsWith(k + ' ')) return id;
  // a tab restored after a reload: by its task number
  const m = /^#(\d+) .*\(\d+\)/.exec(label);
  if (!m) return null;
  try {
    const hit = service.listTasks({ includeArchived: true }).filter((t) => String(t.no) === m[1]);
    return hit.length === 1 ? hit[0].id : null;
  } catch (_) { return null; }
}
/** A task's "변경 사항" multi-file diff (worktree files, read-only) whose files can be opened for editing. */
function changesCanEdit(tab) {
  if (!/ — (남은 )?변경 사항 \(\d+\)/.test(String(tab.label || ''))) return false;
  const id = changesTaskOf(tab);
  try { return !!id && service.resolveTask(id).task.status !== 'archived'; } catch (_) { return false; }
}
/**
 * One row of the multi-file diff: [the file, original, modified]. The original gets the path of the modified one
 * (GitFs.uriBeside), an added / deleted file has no original / modified: the editor then shows one name per file with
 * A / D, instead of two full paths and "R" on every file.
 */
function changesRow(scope, f, leftRev, right) {
  return [right, f.status === 'A' ? undefined : GitFs.uriBeside(scope.id, leftRev, f.from || f.path, right), f.status === 'D' ? undefined : right];
}
async function showChanges(taskId, label, resources) {
  changesTabs.set(label, taskId);
  if (changesTabs.size > 200) changesTabs.delete(changesTabs.keys().next().value);
  await focusReviewOf(taskId); // vscode.changes opens in the active group: the review's
  await vscode.commands.executeCommand('vscode.changes', label, resources);
  updateDiffNavContext();
}
/**
 * Base, tip and changed files of a task for its diffs: the cached view the review reads (no git process while
 * nothing moved; taskInfo would also run git status every time, a lag on each file Alt+↓ / Alt+↑ crosses into).
 */
async function diffRange(taskId) {
  const { scope, task } = service.resolveTask(taskId);
  let v = { files: [] };
  try { v = await service._rangeView(scope, task); } catch (e) { if (task.status !== 'archived') throw e; }
  return { scope, task, base: v.base, tip: v.tip, files: v.files || [] };
}
/**
 * Read ahead what the next Alt+↓ / Alt+↑ needs: the change lines of the diff on screen and, for the step past its
 * last change, those of the next file and its left side (the GitFs cache).
 */
async function warmChanges() {
  const nav = diffNav;
  if (!nav || !nav.files[nav.index]) return;
  try {
    await changesOf(nav);
    if (nav.files.length < 2 || diffNav !== nav) return;
    const next = Object.assign({}, nav, { index: (nav.index + 1) % nav.files.length });
    const r = await diffRange(nav.taskId);
    const u = diffUris(r.scope, r.task, r.base, next.files[next.index], r.tip, false);
    await Promise.all([changesOf(next), gitFs && gitFs._read(u.left), gitFs && r.task.status === 'archived' && u.right.scheme === SCHEME && gitFs._read(u.right)]);
  } catch (_) { /* only a read ahead */ }
}
/** Make diffNav the diff of the active tab (the user may have switched to another diff tab). */
async function syncDiffNav() {
  const k = taskDiffOf(activeTab());
  if (!k || (diffNav && diffNav.right === k.right && diffNav.left === k.left)) return !!diffNav;
  try {
    const scope = service.resolveScope(k.scopeId);
    const all = service.listTasks({ scope: scope.id, includeArchived: true }).filter((t) => String(t.no) === k.no);
    const task = all.find((t) => t.status !== 'archived') || all[0];
    if (!task) return false;
    const info = await diffRange(task.id);
    const files = info.files;
    let idx = files.findIndex((f) => diffUris(scope, task, info.base, f, info.tip, k.edit).right.toString() === k.right);
    if (idx < 0) idx = files.findIndex((f) => (f.from || f.path) === k.rel || f.path === k.rel);
    if (idx < 0) return false;
    diffNav = { taskId: task.id, files, index: idx, right: k.right, left: k.left, fresh: false, edit: k.edit };
    warmChanges();
    return true;
  } catch (_) { return false; }
}

async function openFileDiff(taskId, f, opts = {}) {
  const info = await diffRange(taskId);
  const { scope, task, files } = info;
  const idx = Math.max(0, files.findIndex((x) => x.path === f.path));
  const uris = diffUris(scope, task, info.base, f, info.tip, opts.edit);
  const { left, right } = uris;
  diffNav = { taskId: task.id, files, index: idx, right: right.toString(), left: left.toString(), fresh: !opts.at, edit: !!opts.edit };
  warmChanges();
  let where;
  let detach = false;
  const own = diffPlacement() === 'window' ? detachedDiffGroup() : null;
  if (own) where = { preview: true, preserveFocus: false, viewColumn: own.viewColumn };
  else { where = await showOptions(task.id); detach = diffPlacement() === 'window'; }
  if (opts.at) where.selection = new vscode.Range(opts.at, opts.at);
  const label = diffLabel(scope, task, f, idx, files.length, right);
  await vscode.commands.executeCommand('vscode.diff', left, right, label, where);
  if (right.scheme === 'file') unsaved.warnStale({ uri: right }, { force: true });
  if (detach) await moveDiffToNewWindow();
  updateDiffNavContext();
  const place = diffPlacement();
  offerSideBySide(detach || own ? 0 : place === 'beside' ? (opts.width || 0) / 2 : opts.width);
  offerNavKeys();
}

async function moveDiffToNewWindow() {
  try { await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow'); return true; } catch (_) {
    vscode.window.showWarningMessage('VS Code 1.85 이상에서만 diff를 새 창으로 옮길 수 있습니다. 리뷰 화면 탭에 엽니다.');
    await setDiffPlacement('review');
    return false;
  }
}

/**
 * "모두 확인했습니다": the first Alt+↓ after the task's last file became 확인됨 in the diff (viewedUi.takeDone; a block
 * confirmed by hand asks at once), Alt+↓ came around to the first file and every file of the task is 확인됨, or
 * Alt+Shift+↓ found no block left to look at.
 * A list whose first row is 리뷰 닫기, so Enter closes the review at once. Alt+↓ / Alt+↑ go on in the diff
 * (their keys also fire while the list has the focus: stepChange / stepDiff take the list away first).
 */
let doneAsk = null;
function hideDoneAsk() { if (doneAsk) doneAsk.hide(); }
function offerCloseReview(taskId) {
  hideDoneAsk();
  let task;
  try { task = service.resolveTask(taskId).task; } catch (_) { return; }
  const qp = vscode.window.createQuickPick();
  doneAsk = qp;
  qp.title = `#${task.no} 모두 확인했습니다`;
  qp.placeholder = 'Alt+↓: 계속 보기';
  qp.items = [
    { label: '$(close) 리뷰 닫기', run: () => closeReviewOf(task.id) },
    { label: '$(git-pull-request) 리뷰 화면으로', run: () => ReviewPanel.show(ctxApi, task.id, {}) },
  ];
  qp.onDidAccept(() => {
    const it = qp.selectedItems[0] || qp.activeItems[0];
    qp.hide();
    if (it) Promise.resolve().then(() => it.run()).catch((e) => log('리뷰 닫기: ' + e.message));
  });
  qp.onDidHide(() => { if (doneAsk === qp) doneAsk = null; qp.dispose(); });
  qp.show();
}
/** 리뷰 닫기: the task's review, its diff tabs (not one with unsaved edits) and its multi-file diffs. */
async function closeReviewOf(taskId) {
  const { scope, task } = service.resolveTask(taskId);
  const mine = (tab) => {
    const k = taskDiffOf(tab);
    if (k) return k.scopeId === scope.id && k.no === String(task.no) && !tab.isDirty;
    return changesTaskOf(tab) === task.id;
  };
  for (const p of new Set([...ReviewPanel.panels.values(), ReviewPanel.preview])) if (p && !p.disposed && p.taskId === task.id) p.panel.dispose();
  const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter(mine));
  if (tabs.length) await vscode.window.tabGroups.close(tabs);
}

/**
 * 이전/다음 파일. edge: put the cursor on that file's 'first' / 'last' change (change walking across files).
 * quiet: no "첫 파일로 돌아왔습니다" and no "모두 확인했습니다" (stepUnread says its own).
 */
async function stepDiff(delta, edge, quiet = false) {
  hideDoneAsk();
  // in a multi-file diff every file is on the page: never jump from it to the single diff that was open before
  if (changesTaskOf(vscode.window.tabGroups.activeTabGroup.activeTab)) return;
  await syncDiffNav();
  if (!diffNav || !diffNav.files.length) return;
  const n = diffNav.files.length;
  const i = (diffNav.index + delta + n) % n;
  const f = diffNav.files[i];
  const info = await diffRange(diffNav.taskId);
  const { scope, task } = info;
  // the edit mode stays on while walking the files in its tab
  const edit = !!diffNav.edit;
  const { left, right } = diffUris(scope, task, info.base, f, info.tip, edit);
  // stay in the tab group the current diff is in (wherever the focus is)
  const cur = diffNav.right;
  const home = vscode.window.tabGroups.all.find((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === cur));
  diffNav = { taskId: task.id, files: info.files, index: i, right: right.toString(), left: left.toString(), fresh: true, edit };
  const hunks = changesOf(diffNav); // read while the diff opens
  await vscode.commands.executeCommand('vscode.diff', left, right, diffLabel(scope, task, f, i, n, right),
    { preview: true, viewColumn: home ? home.viewColumn : vscode.ViewColumn.Active });
  if (right.scheme === 'file') unsaved.warnStale({ uri: right }, { force: true });
  updateDiffNavContext();
  const around = !quiet && delta > 0 && i === 0; // past the last file
  const done = around && await viewedUi.allViewed(task.id);
  if (!quiet && !done && n > 1 && (around || (delta < 0 && i === n - 1))) vscode.window.setStatusBarMessage(delta > 0 ? '첫 파일로 돌아왔습니다.' : '마지막 파일로 넘어갔습니다.', 3000);
  if (edge) await gotoChange(edge, hunks);
  if (done) { viewedUi.takeDone(task.id); offerCloseReview(task.id); }
}

/** The diff's text editor that has the focus (either side), once the diff opened. */
async function diffEditor() {
  for (let i = 0; i < 20; i++) {
    const ed = vscode.window.activeTextEditor;
    const u = ed && ed.document.uri.toString();
    if (diffNav && (u === diffNav.right || u === diffNav.left)) return ed;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}
/**
 * The cursor to a change. VS Code's Go Back (the mouse back button, Alt+←) keeps a cursor move by the API only when it
 * goes more than 10 lines: on the right side the diff is opened again with the selection, which it takes as a
 * navigation and keeps every time, so a jump made by mistake can be undone with the back button.
 * Returns where the cursor went ({ uri, line }, line from 1).
 */
async function revealChange(ed, h) {
  const right = ed.document.uri.toString() === diffNav.right;
  const line = Math.min(ed.document.lineCount, right ? h.new : h.old);
  const pos = new vscode.Position(Math.max(0, line - 1), 0);
  const to = { uri: ed.document.uri.toString(), line: pos.line + 1 };
  diffNav.fresh = false;
  const group = right && vscode.window.tabGroups.all.find((g) => g.activeTab && g.activeTab.input instanceof vscode.TabInputTextDiff
    && g.activeTab.input.modified.toString() === diffNav.right && g.activeTab.input.original.toString() === diffNav.left);
  if (group) {
    const tab = group.activeTab;
    try {
      await vscode.commands.executeCommand('vscode.diff', tab.input.original, tab.input.modified, tab.label,
        { selection: new vscode.Range(pos, pos), preview: tab.isPreview, viewColumn: group.viewColumn });
      return to;
    } catch (e) { log('변경으로 이동: ' + e.message); }
  }
  ed.selection = new vscode.Selection(pos, pos);
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  return to;
}
const changesOf = (nav) => { const f = nav.files[nav.index]; return service.changeLines(nav.taskId, f.path, f.from).catch(() => []); };
async function gotoChange(edge, pending) {
  const ed = await diffEditor();
  const hunks = await (pending || changesOf(diffNav));
  if (ed && hunks.length) await revealChange(ed, edge === 'last' ? hunks[hunks.length - 1] : hunks[0]);
}
/** 다음/이전 변경 (Alt+↓ / Alt+↑): past the last change of a file it continues in the next file. */
async function stepChange(delta) {
  hideDoneAsk();
  if (!(await syncDiffNav())) return;
  // everything was read in this diff a moment ago: ask before moving on, once
  if (delta > 0 && viewedUi.takeDone(diffNav.taskId) && await viewedUi.allViewed(diffNav.taskId)) { offerCloseReview(diffNav.taskId); return; }
  const ed = await diffEditor();
  const hunks = await changesOf(diffNav);
  if (ed && hunks.length) {
    const right = ed.document.uri.toString() === diffNav.right;
    const at = (h) => Math.min(ed.document.lineCount, right ? h.new : h.old);
    const cur = ed.selection.active.line + 1;
    const target = delta > 0
      ? (diffNav.fresh && at(hunks[0]) <= cur ? hunks[0] : hunks.find((h) => at(h) > cur))
      : hunks.slice().reverse().find((h) => at(h) < cur);
    if (target) { await revealChange(ed, target); return; }
    if (diffNav.files.length < 2) {
      await revealChange(ed, delta > 0 ? hunks[0] : hunks[hunks.length - 1]);
      if (delta > 0 && await viewedUi.allViewed(diffNav.taskId)) offerCloseReview(diffNav.taskId);
      return;
    }
  }
  await stepDiff(delta, delta > 0 ? 'first' : 'last');
}

/**
 * 다음/이전 안 읽은 블록 (Alt+Shift+↓ / Alt+Shift+↑): the next block not read yet or held (src/core/viewed.js
 * openBlocks), after the cursor in this file, else in the next file that has one (files 확인됨 are passed over).
 * None left: "모두 확인했습니다" when every file is 확인됨, else a status message. An archived task has no marks: Alt+↓.
 * A file not 확인됨 that has blocks but none left to read (its commit took a block away) is marked then (viewedUi.settle).
 * In a file 확인됨 only the one in front is looked at (a block of the agent's not committed yet).
 * Undo: the other key right after a jump (the cursor where the jump put it) goes back where the jump started, also in
 * another file, step by step for jumps made one after another. The block left behind was read on screen, so "previous
 * unread" would pass over it: a jump made by mistake (A, read B, C: Alt+Shift+↓ from A to C) is undone this way.
 */
let unreadTrail = null; // { taskId, delta, stack: [{ path, line }] where the jumps started, at: { uri, line } where the last one went }
async function stepUnread(delta) {
  hideDoneAsk();
  if (changesTaskOf(vscode.window.tabGroups.activeTabGroup.activeTab)) return;
  if (!(await syncDiffNav())) return;
  const nav = diffNav;
  let task;
  try { task = service.resolveTask(nav.taskId).task; } catch (_) { return; }
  if (task.status === 'archived') { await stepChange(delta); return; }
  const files = (await diffRange(nav.taskId)).files;
  const n = files.length;
  const here = files.findIndex((x) => x.path === nav.files[nav.index].path);
  if (!n || here < 0) return;
  const data = viewedCore.read(service, nav.taskId);
  const sum = viewedCore.summary(files, data, { isLow: viewedUi.isLow() });
  const read = []; // files not 확인됨 with blocks, none of them left to read
  const openIn = async (f, front = false) => {
    const s = sum.by[f.path];
    if (!s || (s.state === 'ok' && !front)) return [];
    const hunks = await service.changeLines(nav.taskId, f.path, f.from).catch(() => []);
    const open = viewedCore.openBlocks(data, f, hunks, s.state);
    if (!open.length && hunks.length && (s.state === 'todo' || s.state === 'changed') && !read.includes(f)) read.push(f);
    return open;
  };
  const ed = await diffEditor();
  const now = ed && { uri: ed.document.uri.toString(), line: ed.selection.active.line + 1 };
  const trail = unreadTrail && now && unreadTrail.taskId === nav.taskId && unreadTrail.at.uri === now.uri && unreadTrail.at.line === now.line ? unreadTrail : null;
  unreadTrail = null;
  if (trail && trail.delta === -delta && trail.stack.length) {
    const o = trail.stack.pop();
    const at = await revealLine(nav.taskId, files, here, ed, o);
    if (at && trail.stack.length) unreadTrail = { ...trail, at };
    vscode.window.setStatusBarMessage('이동 전 위치로 돌아왔습니다.', 3000);
    return;
  }
  const stack = [...(trail && trail.delta === delta ? trail.stack : []), ...(now ? [{ path: files[here].path, line: now.line }] : [])].slice(-50);
  const landed = (at) => { if (at && stack.length) unreadTrail = { taskId: nav.taskId, delta, stack, at }; };
  if (ed) {
    const right = ed.document.uri.toString() === nav.right;
    const at = (h) => Math.min(ed.document.lineCount, right ? h.new : h.old);
    const cur = ed.selection.active.line + 1;
    const open = await openIn(files[here], true);
    const t = delta > 0
      ? (nav.fresh && open.length && at(open[0]) <= cur ? open[0] : open.find((h) => at(h) > cur))
      : open.slice().reverse().find((h) => at(h) < cur);
    if (t) { landed(await revealChange(ed, t)); return; }
  }
  for (let k = 1; k <= n; k++) {
    const j = (((here + delta * k) % n) + n) % n;
    const open = await openIn(files[j], j === here);
    if (!open.length) continue;
    const h = delta > 0 ? open[0] : open[open.length - 1];
    if (j === here) { if (ed) landed(await revealChange(ed, h)); } else {
      await openWalkFile(nav.taskId, files[j]);
      const e2 = await diffEditor();
      if (e2) landed(await revealChange(e2, h));
    }
    if (delta > 0 ? j <= here : j >= here) vscode.window.setStatusBarMessage(delta > 0 ? '처음부터 다시 찾았습니다.' : '끝에서부터 다시 찾았습니다.', 3000);
    return;
  }
  if (read.length) await viewedUi.settle(nav.taskId, read);
  if (await viewedUi.allViewed(nav.taskId)) { viewedUi.takeDone(nav.taskId); offerCloseReview(nav.taskId); }
  else vscode.window.setStatusBarMessage('안 읽은 블록이 없습니다.', 3000);
}
/** The diff of one of the task's files, in the tab the walk is in when it is one of the files being walked. */
async function openWalkFile(taskId, f) {
  const to = diffNav.files.findIndex((x) => x.path === f.path);
  if (to >= 0) await stepDiff(to - diffNav.index, null, true); else await openFileDiff(taskId, f, {});
}
/** Back to a line of a file of the task (unreadTrail), opening its diff again when it is another file. */
async function revealLine(taskId, files, here, ed, o) {
  const f = files.find((x) => x.path === o.path);
  if (!f) return null;
  let e = ed;
  if (f !== files[here]) { await openWalkFile(taskId, f); e = await diffEditor(); }
  return e ? revealChange(e, { new: o.line, old: o.line }) : null;
}

/**
 * 편집 모드 / 보기 전용: the active task diff again in the other mode, in its tab, the cursor where it was.
 * Leaving the edit mode saves the file: the read-only side shows the file on disk.
 * `legacy`: a diff tab opened by an older version, turned read-only without having been asked (not while it has edits).
 */
let switchingDiff = false;
// right-side file URI of a diff in the edit mode -> its tab was a preview tab before (typing keeps a tab: the
// read-only diff it turns back into is a preview again, replaced by the next file opened from the review)
const previewBefore = new Map();
async function setDiffEdit(edit, { legacy = false } = {}) {
  if (switchingDiff) return;
  switchingDiff = true;
  let switched = false;
  try {
    const tab = activeTab();
    const k = taskDiffOf(tab);
    if (!k || k.edit === edit) return;
    const doc = vscode.workspace.textDocuments.find((x) => x.uri.toString() === k.right);
    if (legacy && doc && doc.isDirty) return;
    if (!(await syncDiffNav()) || diffNav.right !== k.right) return;
    const { taskId, files, index } = diffNav;
    const f = files[index];
    const { scope, task } = service.resolveTask(taskId);
    if (edit && !k.canEdit) { vscode.window.showInformationMessage(task.status === 'archived' ? '보관된 작업의 diff는 편집할 수 없습니다.' : '삭제된 파일의 diff는 편집할 수 없습니다.'); return; }
    if (!edit && doc && doc.isDirty) {
      if (!(await doc.save())) { vscode.window.showWarningMessage(`${path.basename(doc.fileName)}: 저장하지 못해 편집 모드로 남습니다.`); return; }
      vscode.window.setStatusBarMessage(`${path.basename(doc.fileName)} 저장됨`, 3000);
    }
    const info = await diffRange(task.id);
    const { left, right } = diffUris(scope, task, info.base, f, info.tip, edit);
    if (right.toString() === k.right) return;
    const shown = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === k.right);
    const at = shown ? shown.selection.active : null;
    const col = tab.group.viewColumn;
    diffNav = { taskId: task.id, files, index, right: right.toString(), left: left.toString(), fresh: false, edit };
    switched = true;
    const preview = !edit && previewBefore.has(k.right) ? previewBefore.get(k.right) : tab.isPreview;
    previewBefore.delete(k.right);
    if (edit) { previewBefore.set(right.toString(), preview); if (previewBefore.size > 50) previewBefore.delete(previewBefore.keys().next().value); }
    await vscode.commands.executeCommand('vscode.diff', left, right, diffLabel(scope, task, f, index, files.length, right),
      { preview, viewColumn: col, selection: at ? new vscode.Range(at, at) : undefined });
    // a kept (not preview) tab is not replaced by the new diff: close it
    for (const g of vscode.window.tabGroups.all) {
      const old = g.tabs.find((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === k.right && t.input.original.toString() === k.left);
      if (old) await vscode.window.tabGroups.close(old, true);
    }
    if (right.scheme === 'file') unsaved.warnStale({ uri: right }, { force: true });
    if (!legacy) vscode.window.setStatusBarMessage(edit ? '편집 모드: diff 오른쪽에서 고칩니다. Alt+E로 보기 전용' : '보기 전용', 4000);
  } catch (e) { log('diff 모드 전환: ' + e.message); } finally {
    switchingDiff = false;
    if (switched) updateDiffNavContext();
  }
}

/** 편집 모드 from the multi-file diff: the file the cursor is in as a single diff in the edit mode, at that line. */
async function editFromChanges() {
  const taskId = changesTaskOf(vscode.window.tabGroups.activeTabGroup.activeTab);
  if (!taskId) return;
  const { task } = service.resolveTask(taskId);
  if (task.status === 'archived') { vscode.window.showInformationMessage('보관된 작업의 diff는 편집할 수 없습니다.'); return; }
  const info = await service.taskInfo(task.id, { checkSvn: false });
  const files = (info.files || []).filter((x) => x.status !== 'D');
  const ed = vscode.window.activeTextEditor;
  let rel = null;
  let right = false;
  if (ed && ed.document.uri.scheme === SCHEME) { const p = GitFs.parse(ed.document.uri); rel = p.rel; right = !!p.work; }
  else if (ed && ed.document.uri.scheme === 'file') { try { const m = service.mapPath(ed.document.uri.fsPath); if (m.from === 'worktree') { rel = m.rel.replace(/\\/g, '/'); right = true; } } catch (_) { /* not a task file */ } }
  let f = rel && (files.find((x) => x.path === rel) || files.find((x) => x.from === rel));
  if (!f) {
    const pick = await vscode.window.showQuickPick(files.map((x) => ({ label: path.posix.basename(x.path), description: path.posix.dirname(x.path), x })), { title: `#${task.no} 편집할 파일` });
    if (!pick) return;
    f = pick.x;
    right = false;
  }
  await openFileDiff(task.id, f, { edit: true, at: right ? ed.selection.active : undefined });
}

/** only: Map path -> left revision (null = SVN base): just those files, "— 남은 변경 사항" (src/ext/viewed.js). */
async function openChanges(taskId, { only = null } = {}) {
  const { scope, task } = service.resolveTask(taskId);
  const info = await service.taskInfo(task.id, { checkSvn: false });
  const files = only ? info.files.filter((f) => only.has(f.path)) : info.files;
  if (!files.length) { vscode.window.showInformationMessage(only ? '남은 파일이 없습니다.' : '커밋된 변경 사항이 없습니다.'); return; }
  const resources = files.map((f) => changesRow(scope, f, (only && only.get(f.path)) || info.base,
    task.status === 'archived' ? GitFs.uriNamed(scope.id, info.tip, f.path) : GitFs.uriWork(scope.id, task.id, f.path, path.join(task.workPath, ...f.path.split('/')))));
  await showChanges(task.id, `#${task.no} ${task.title} — ${only ? '남은 ' : ''}변경 사항 (${files.length})`, resources);
}

/** One git commit of a task as a multi-file diff (its parent ↔ the commit). */
async function openCommit(taskId, sha) {
  const { scope, task } = service.resolveTask(taskId);
  const c = await service.commitFiles(task.id, sha);
  if (!c.files.length) { vscode.window.showInformationMessage(`${c.sha.slice(0, 8)}: 변경된 파일이 없습니다.`); return; }
  const resources = c.files.map((f) => changesRow(scope, f, c.parent, GitFs.uriNamed(scope.id, c.sha, f.path)));
  await showChanges(task.id, `#${task.no} ${c.sha.slice(0, 8)} ${c.subject} (${c.files.length})`, resources);
}

// ------------------------------------------------------------------ ask about a selection (review → agent)
/** Task + path (relative to the scope) of the file in an editor: a worktree file, the SVN-side of a diff, or an SVN file. */
async function taskOfEditor(editor) {
  const uri = editor.document.uri;
  if (uri.scheme === 'file') {
    const m = service.mapPath(uri.fsPath);
    if (m.from === 'worktree') return { task: service.resolveTask(m.task).task, rel: m.rel.replace(/\\/g, '/') };
    if (m.from === 'svn') {
      const cands = m.worktrees.filter((w) => ['active', 'landed'].includes(w.status));
      if (!cands.length) return null;
      const t = cands.length === 1 ? cands[0] : await vscode.window.showQuickPick(cands.map((w) => ({ label: w.title, description: w.status, w })), { title: '어느 작업에 지시할까요?' }).then((x) => x && x.w);
      return t ? { task: service.resolveTask(t.task).task, rel: m.rel.replace(/\\/g, '/') } : null;
    }
    return null;
  }
  if (uri.scheme === SCHEME) {
    const { scopeId, rel, work } = GitFs.parse(uri);
    if (work) return { task: service.resolveTask(work).task, rel }; // the worktree file, read-only
    const cands = service.listTasks({ scope: scopeId }).filter((t) => ['active', 'landed'].includes(t.status));
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    const label = active && active.label ? String(active.label) : '';
    const byTitle = cands.find((t) => label.includes(`#${t.no})`) || label.includes(`#${t.no} `));
    const t = byTitle || (cands.length === 1 ? cands[0] : await vscode.window.showQuickPick(cands.map((x) => ({ label: `#${x.no} ${x.title}`, x })), { title: '어느 작업에 지시할까요?' }).then((x) => x && x.x));
    return t ? { task: t, rel } : null;
  }
  return null;
}

/** The task's diff hunks of one file that touch lines [from, to] (new-file line numbers). */
async function hunksAround(taskId, rel, from, to) {
  let diff = '';
  try { diff = (await service.diffTask(taskId, { file: rel, uncommitted: true, maxChars: 200000 })).diff; } catch (_) { return ''; }
  const lines = diff.split('\n');
  const out = [];
  let cur = null;
  const flush = () => { if (cur && cur.hit) out.push(...cur.lines); cur = null; };
  for (const l of lines) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h) {
      flush();
      const a = Number(h[1]);
      const b = a + Math.max(Number(h[2] === undefined ? 1 : h[2]), 1) - 1;
      cur = { lines: [l], hit: a <= to + 3 && b >= from - 3 };
    } else if (cur) cur.lines.push(l);
  }
  flush();
  return out.slice(0, 160).join('\n');
}

/**
 * The lines selected in the active editor (the cursor's line without a selection), when it shows a task file.
 * `what`: the word for the message shown when it does not ("질문할" / "첨부할").
 * @returns {Promise<{task, rel, from, to, code, lang, svnSide, side, lines, snippet, attachment}|null>}
 *   `attachment`: the worktree file with its lines for the chat; `snippet`: the lines as text, for the SVN side,
 *   which is no file on disk
 */
async function selectedTaskLines(what) {
  const ed = vscode.window.activeTextEditor;
  if (!ed) { vscode.window.showInformationMessage(`${what} 코드를 편집기나 diff에서 선택하세요.`); return null; }
  const where = await taskOfEditor(ed);
  if (!where) { vscode.window.showInformationMessage('작업 파일이 아닙니다. 리뷰 화면에서 파일 diff를 연 뒤 선택하세요.'); return null; }
  const { task, rel } = where;
  const sel = ed.selection;
  const from = sel.start.line + 1;
  const to = sel.isEmpty ? from : sel.end.line + (sel.end.character === 0 && sel.end.line > sel.start.line ? 0 : 1);
  const code = sel.isEmpty ? ed.document.lineAt(sel.start.line).text : ed.document.getText(sel);
  const svnSide = ed.document.uri.scheme === SCHEME && !GitFs.parse(ed.document.uri).work;
  const side = svnSide ? ' (SVN 기준 쪽)' : '';
  const lang = ed.document.languageId || '';
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n… (생략)` : s);
  const lines = `파일 \`${rel}\` ${from}${to !== from ? `-${to}` : ''}행${side}`;
  const snippet = [`${lines}:`, '\`\`\`' + lang, clip(code, 6000), '\`\`\`', ''].join('\n');
  const range = new vscode.Range(from - 1, 0, to - 1, ed.document.lineAt(Math.min(to, ed.document.lineCount) - 1).text.length);
  const attachment = { uri: vscode.Uri.file(path.join(task.workPath, ...rel.split('/'))), range };
  return { task, rel, from, to, code, lang, svnSide, side, lines, snippet, attachment, clip };
}

/**
 * Alt+A: the selected lines become context of the request being written to the agent. Only the attachment is added;
 * what is typed in the chat's input stays. The SVN side is no file on disk, so its lines go in as text, and text
 * can only replace the input (chatAttach.attachToChat).
 */
async function attachSelection() {
  const s = await selectedTaskLines('첨부할');
  if (!s) return;
  const went = s.svnSide ? await attachToChat(s.snippet) : await attachToChat('', { files: [s.attachment], reveal: false });
  // the Agents window stays in the back, so that several places can be attached in a row: say where it went
  if (went === 'agents') vscode.window.setStatusBarMessage(`Agents 창에 첨부: ${s.rel}:${s.from}${s.to !== s.from ? `-${s.to}` : ''}`, 4000);
}

async function askAboutSelection() {
  const s = await selectedTaskLines('질문할');
  if (!s) return;
  const { task, rel, from, to, code, lang, svnSide, side, clip } = s;
  const asked = await askRequestText(task, {
    title: `#${task.no} ${rel}:${from}${to !== from ? `-${to}` : ''}${side}: 질문하거나 고칠 내용`,
    placeHolder: '예: 이 조건이 왜 필요해? / 여기 null 체크 추가하고 커밋해줘',
  });
  if (!asked) return;
  const { text } = asked;
  if (asked.chat) {
    // the chat gets where it is (and the lines themselves as an attachment, whose path is the worktree's); what to
    // do with it is typed there. Alt+Q is pressed while reviewing a task, mostly next to the session that works on
    // it: the task number is enough, no task header (taskRequestText). The SVN side is no file on disk: its lines go
    // in as text.
    await attachToChat(`작업 #${task.no} ${svnSide ? s.snippet : `${s.lines}: `}`, { files: svnSide ? [] : [s.attachment] });
    return;
  }
  const hunks = svnSide ? '' : await hunksAround(task.id, rel, from, to);
  const prompt = [
    `[리뷰 중 요청] 파일 \`${rel}\` ${from}${to !== from ? `-${to}` : ''}행${side} (worktree: ${path.join(task.workPath, ...rel.split('/'))})`,
    '',
    '선택한 코드:',
    '\`\`\`' + lang,
    clip(code, 6000),
    '\`\`\`',
    ...(hunks ? ['', '이 부분의 작업 변경 (SVN 기준 대비):', '\`\`\`diff', clip(hunks, 8000), '\`\`\`'] : []),
    '',
    `요청: ${text}`,
    '(질문이면 코드를 고치지 말고 답만. 고치라는 요청이면 이 작업 worktree 에서 고치고 커밋)',
  ].join('\n');
  await sendTaskRequest(task, prompt);
}

// Requests from a svnwt screen for the chat or the background agent: src/ext/chatAttach.js says what goes where.
const asksBackground = () => chatAttach.asksBackground(vscode);
/**
 * `text` and `files` into a chat's input. An editor window with an Agents window open hands them to that window (the
 * session it shows; src/ext/windowRelay.js) and, unless `reveal` is false, brings it to the front; otherwise, and
 * when that window does not take them, the chat of this window.
 * @returns {Promise<'agents'|boolean>} 'agents': the Agents window has it; false: no chat took it
 */
async function attachToChat(text, { files, reveal = true } = {}) {
  const win = windowRelay.find(vscode);
  if (win && await windowRelay.send(vscode, win, { text, files: (files || []).map(chatAttach.chatFile) }, { log, reveal })) return 'agents';
  return chatAttach.attachToChat(vscode, text, { files, log });
}
const askRequestText = (task, opts) => chatAttach.askRequestText(vscode, task, opts);
const sendTaskRequest = (task, prompt, { files } = {}) => chatAttach.sendTaskRequest(vscode, task, prompt, { files, log, attach: attachToChat });

/**
 * A task just made for `prompt`, handed to the chat: the worktree folder as svnwt.addWorktreeToWorkspace says, the
 * review, then the request in the chat's input. In a single-folder window adding the folder restarts the extension
 * host; the new host puts the request there (resumeAfterRestart) and this call does not return.
 */
async function startTaskInChat(t, prompt) {
  refreshAll();
  const q = taskRequestText(t, prompt);
  if (vscode.workspace.getConfiguration('svnwt').get('addWorktreeToWorkspace') !== 'never') await addToWorkspaceThen(t, { kind: 'copilot', query: q });
  ReviewPanel.show(ctxApi, t.id, { preserveFocus: true });
  await attachToChat(q);
}

/** Context key for the editor menu: the active editor shows a task file (worktree, SVN-side of a task diff). */
function updateInTaskContext() {
  const ed = vscode.window.activeTextEditor;
  let v = false;
  try {
    if (ed && ed.document.uri.scheme === SCHEME) v = true;
    else if (ed && ed.document.uri.scheme === 'file') {
      const m = service.mapPath(ed.document.uri.fsPath);
      v = m.from === 'worktree' || (m.from === 'svn' && m.worktrees.some((w) => ['active', 'landed'].includes(w.status)));
    }
  } catch (_) { v = false; }
  vscode.commands.executeCommand('setContext', 'svnwt.inTask', v);
}

async function openTaskFile(taskId, rel, line, opts = {}) {
  const { scope, task } = service.resolveTask(taskId);
  const uri = task.status === 'archived'
    ? GitFs.uri(scope.id, (await service.taskInfo(task.id, { checkSvn: false })).tip || 'empty', String(rel))
    : vscode.Uri.file(path.join(task.workPath, ...String(rel).split('/')));
  const doc = await vscode.workspace.openTextDocument(uri);
  const pos = new vscode.Position(Math.max(0, (line || 1) - 1), 0);
  await vscode.window.showTextDocument(doc, { ...(await showOptions(task.id)), selection: new vscode.Range(pos, pos) });
}

// ------------------------------------------------------------------ environment
async function checkEnvironment(showOk) {
  const e = await env.detect(true);
  if (!e.git) {
    const a = await vscode.window.showErrorMessage('Git for Windows가 없습니다. 설치한 뒤 VS Code를 다시 시작하세요.', 'Git for Windows 다운로드', 'winget 명령 복사', '경로 설정');
    if (a === 'Git for Windows 다운로드') vscode.env.openExternal(vscode.Uri.parse('https://git-scm.com/download/win'));
    if (a === 'winget 명령 복사') { await vscode.env.clipboard.writeText('winget install --id Git.Git -e'); vscode.window.showInformationMessage('복사했습니다. PowerShell에 붙여 넣어 실행하세요.'); }
    if (a === '경로 설정') vscode.commands.executeCommand('workbench.action.openSettings', 'svnwt.gitPath');
  }
  if (!e.svn) {
    const a = await vscode.window.showErrorMessage('svn.exe를 찾을 수 없습니다. TortoiseSVN을 설치할 때 "command line client tools"를 선택하세요.', 'TortoiseSVN 다운로드', 'winget 명령 복사', '경로 설정');
    if (a === 'TortoiseSVN 다운로드') vscode.env.openExternal(vscode.Uri.parse('https://tortoisesvn.net/downloads.html'));
    if (a === 'winget 명령 복사') { await vscode.env.clipboard.writeText('winget install --id TortoiseSVN.TortoiseSVN -e --override "/passive ADDLOCAL=ALL"'); vscode.window.showInformationMessage('복사했습니다. PowerShell에 붙여 넣어 실행하세요.'); }
    if (a === '경로 설정') vscode.commands.executeCommand('workbench.action.openSettings', 'svnwt.svnPath');
  }
  if (e.git && e.svn && showOk) {
    vscode.window.showInformationMessage(`환경 정상: ${e.git.version} / svn ${e.svn.version}${e.tortoiseProc ? ' / TortoiseSVN' : ''}`);
  }
  service._tools = null;
  return e;
}

// ------------------------------------------------------------------ commands
function registerCommands(ctx) {
  const reg = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
    pickTask.last = null;
    for (let round = 0; ; round++) {
      try {
        pickTask.reuse = round > 0 ? pickTask.last : null;
        return await fn(...args);
      } catch (e) {
        if (e && e.message === '취소됨') return undefined;
        // a flow that rewrites files refused because of unsaved edits in this window: save them and run it again
        if (e && e.code === 'UNSAVED' && round === 0) {
          const s = await saveUnsavedFor(e);
          if (s === 'saved') continue;
          if (s === 'cancelled') return undefined;
        }
        if (e && e.code === 'NO_SCOPE') {
          // nothing to work on yet: the way out is one click away, not a command to look for
          vscode.window.showWarningMessage(`${e.message}`, '폴더를 프로젝트로 등록').then((a) => { if (a) vscode.commands.executeCommand('svnwt.initScope'); }, () => {});
          return undefined;
        }
        log(`${id} 실패: ${e && e.stack}`);
        vscode.window.showErrorMessage(`${e.message}`);
        return undefined;
      }
    }
  }));

  reg('svnwt.refresh', () => { service.worktreeTouched(); refreshAll(); });
  reg('svnwt.showMemory', () => memoryGuard && memoryGuard.show());
  reg('svnwt.checkSvn', async (arg) => {
    const id = taskIdOf(arg);
    // without a task: the whole background round now (server, working copy, rebase, commits)
    if (!id && svnWatch) { vscode.window.setStatusBarMessage('$(sync~spin) SVN 확인 중…', 3000); await svnWatch.checkNow(); return; }
    const r = await withProgress(id ? 'SVN 상태 확인 중…' : '모든 작업의 SVN 상태 확인 중…', () => service.checkSvnState(id || undefined));
    refreshAll();
    const label = { active: '진행 중', landed: '커밋 대기', committed: '커밋 완료' };
    vscode.window.showInformationMessage(r.changed.length
      ? `SVN 상태 확인: ${r.changed.map((c) => `#${c.no} ${label[c.from] || c.from} → ${label[c.to] || c.to}`).join(', ')}`
      : `SVN 상태 확인: 변경된 작업 없음 (${r.checked}개 확인)`);
  });
  reg('svnwt.checkEnvironment', () => checkEnvironment(true));
  reg('svnwt.checkUpdate', () => selfUpdate && selfUpdate.check(true));

  reg('svnwt.initScope', async (uri) => {
    let folder = uri instanceof vscode.Uri ? uri.fsPath : null;
    if (!folder) {
      const def = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
      const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, defaultUri: def && def.uri, openLabel: '프로젝트로 등록', title: '프로젝트로 등록할 SVN 폴더 선택 (작업에 필요한 범위만)' });
      if (!pick || !pick.length) return;
      folder = pick[0].fsPath;
    }
    // before any question: a folder outside an SVN working copy cannot be a scope (no svn process needed to tell)
    if (!svnWcOf(folder)) { vscode.window.showWarningMessage(`SVN working copy가 아닙니다: ${folder}`); return; }
    const link = await vscode.window.showQuickPick([
      { label: '이 폴더만', description: '보통은 이것으로 충분합니다', detail: '작업마다 이 폴더의 worktree를 만듭니다.', v: false },
      { label: '이 폴더 + 옆 폴더 연결', description: '빌드가 이 폴더 밖을 참조할 때', detail: '예: ..\\common을 include하는 프로젝트. 옆 폴더는 복사하지 않고 원본을 junction으로 연결합니다.', v: true },
    ], { title: `프로젝트 등록: ${path.basename(folder)}`, placeHolder: 'worktree에 무엇을 넣을까요?' });
    if (!link) return;
    const res = await withProgress(`프로젝트 등록 중: ${folder}`, () => service.initScope(folder, { linkOutside: link.v }));
    syncCopilotInstructions(ctx).then(() => tree && tree.refresh()).catch((e) => log(`지침 위치: ${e.message}`));
    refreshAll();
    const done = `프로젝트 "${res.scope.id}" 등록 완료 (r${res.scope.revision}, 파일 ${res.snapshot.files}개, ${Math.round(res.snapshot.elapsedMs / 100) / 10}s)` +
      (res.overlaps && res.overlaps.length ? ` · 겹치는 프로젝트: ${res.overlaps.join(', ')}` : '');
    // a scope without a task: what to do next is one click away (a first-time user has nothing else to go on)
    let empty = false;
    try { empty = !service.listTasks({ scope: res.scope.id, includeArchived: true }).length; } catch (_) { /* just the plain message */ }
    if (!empty) { vscode.window.showInformationMessage(done); return; }
    vscode.window.showInformationMessage(done, '에이전트에게 맡기기').then((a) => {
      if (a === '에이전트에게 맡기기') return vscode.commands.executeCommand('svnwt.agent.newTask', { scope: service.resolveScope(res.scope.id) });
      return undefined;
    }, (e) => log(`프로젝트 등록 알림: ${e.message}`));
  });

  // the tree's "사용 요약" node as a list: for the command palette and the Agents window (no tree there)
  reg('svnwt.showUsage', async () => {
    const rows = require('./taskRow').usageRows(service.usageSummary());
    if (!rows.length) { vscode.window.showInformationMessage('아직 SVN에 커밋한 작업이 없습니다.'); return; }
    await vscode.window.showQuickPick(rows.map((r) => ({ label: `$(${r.icon}) ${r.label}`, description: r.description, detail: r.tooltip })), { title: '사용 요약', placeHolder: '이 PC에서 svnwt로 진행한 작업' });
  });

  reg('svnwt.refreshScope', async (arg) => {
    const s = await pickScope(arg);
    const r = await withProgress(`SVN 기준 읽는 중: ${s.id}`, () => service.refreshScope(s.id));
    refreshAll();
    vscode.window.setStatusBarMessage(`${s.id}: r${r.revision} ${r.changed ? '새 기준' : '변경 없음'}${r.mixedRevision ? ` (mixed ${r.mixedRevision})` : ''}`, 5000);
    if (svnWatch) await svnWatch.offerRebase(service.resolveScope(s.id), null, { always: true });
  });

  reg('svnwt.svnUpdateScope', async (arg) => {
    const s = await pickScope(arg);
    const ok = await vscode.window.showWarningMessage(`"${s.svnPath}"에서 svn update를 실행할까요?`, { modal: true, detail: '진행 중인 작업은 update 후 새 기준으로 rebase합니다.' }, '실행');
    if (ok !== '실행') return;
    await svnWatch.updateScopes([s.id]);
  });
  // the status bar item "SVN n" and the task list row: the server's new commits, scopes to update ticked
  reg('svnwt.svnUpdatePending', () => svnWatch && svnWatch.updatePending());

  reg('svnwt.removeScope', async (arg) => {
    const s = await pickScope(arg);
    const ok = await vscode.window.showWarningMessage(`프로젝트 "${s.id}" 등록을 해제할까요? 활성 작업의 worktree도 지웁니다.`, { modal: true }, '해제');
    if (ok !== '해제') return;
    for (const t of service.listTasks({ scope: s.id })) await removeFromWorkspace(t);
    await service.removeScope(s.id, { force: true });
    refreshAll();
  });

  reg('svnwt.createTask', async (arg) => {
    const s = await pickScope(arg);
    const title = await vscode.window.showInputBox({ prompt: '작업 제목', placeHolder: '예: 로그인 실패 시 재시도 처리' });
    if (!title) return;
    const description = await vscode.window.showInputBox({ prompt: '작업 설명 (선택, 리뷰/커밋 메시지에 사용)' });
    const t = await withProgress('worktree 만드는 중…', () => service.createTask(s.id, { title, description: description || '' }));
    const seen = ctx.workspaceState.get('svnwt.seenTasks', []);
    await ctx.workspaceState.update('svnwt.seenTasks', [...seen, t.id]);
    refreshAll();
    // same rule as tasks created by Copilot: follow svnwt.addWorktreeToWorkspace. In a single-folder window adding
    // the folder restarts the extension host: the review and the notification below then come from resumeAfterRestart
    const mode = vscode.workspace.getConfiguration('svnwt').get('addWorktreeToWorkspace');
    const added = workspaceHas(t.workPath) >= 0 || (mode !== 'never' && await addToWorkspaceThen(t, { kind: 'created', title, description: description || '' }));
    ReviewPanel.show(ctxApi, t.id, { preserveFocus: true });
    offerCreated(t, { added, title, description });
  });

  reg('svnwt.openReview', async (arg, opts) => {
    const t = await pickTask(arg);
    if (arg && arg.kind === 'task') treeTaskId = t.id; // clicked in the tree: F2 renames this one
    ReviewPanel.show(ctxApi, t.id, opts || {});
  });
  // The task tree as a quick pick: the list of the Agents window (no extension views there), in any window from the palette.
  reg('svnwt.showTasks', async () => {
    const icon = ([id, color]) => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);
    const offerButtons = agentsWindow.isAgentsWindow(vscode) && !agentsButtonsOn(ctx);
    const svnPending = svnWatch ? svnWatch.pendingList() : [];
    const items = agentsWindow.taskListRows(service, { offerButtons, svnPending }).map((r) => (r.kind === 'separator'
      ? { label: r.label, kind: vscode.QuickPickItemKind.Separator }
      : { label: r.label, description: r.description, iconPath: icon(r.icon), row: r }));
    const pick = await vscode.window.showQuickPick(items, { title: 'SVN Worktree 작업', placeHolder: '작업을 고르면 리뷰 화면이 열립니다', matchOnDescription: true });
    if (!pick) return;
    if (pick.row.kind === 'task') ReviewPanel.show(ctxApi, pick.row.task.id, {});
    else await vscode.commands.executeCommand(pick.row.command, ...(pick.row.args || []));
  });
  reg('svnwt.openReviewNewTab', async (arg) => { const t = await pickTask(arg); ReviewPanel.show(ctxApi, t.id, { newTab: true }); });

  reg('svnwt.openWorktree', async (arg) => {
    const t = await pickTask(arg);
    const inWs = workspaceHas(t.workPath) >= 0;
    const pick = await vscode.window.showQuickPick([
      { label: inWs ? '$(go-to-file) 탐색기에서 보기' : '$(add) 현재 창의 작업 영역에 추가', description: 'Copilot이 편집하려면 작업 영역에 있어야 합니다', v: 'ws' },
      { label: '$(empty-window) 새 창에서 열기', v: 'win' },
      ...(visualStudio.available() ? [{ label: '$(window) Visual Studio에서 열기', description: '솔루션을 새 Visual Studio 창으로 열고 그 창의 Copilot Chat에서 이어서 작업', v: 'vs' }] : []),
      { label: '$(terminal) 터미널 열기', v: 'term' },
      { label: '$(folder) 파일 탐색기에서 열기', v: 'os' },
    ], { placeHolder: `#${t.no} ${t.title}: ${t.workPath}` });
    if (!pick) return;
    if (pick.v === 'ws') await vscode.commands.executeCommand('svnwt.addToWorkspace', t.id);
    if (pick.v === 'win') await vscode.commands.executeCommand('svnwt.openInNewWindow', t.id);
    if (pick.v === 'vs') await visualStudio.openTask(t.id);
    if (pick.v === 'term') await vscode.commands.executeCommand('svnwt.openTerminal', t.id);
    if (pick.v === 'os') await vscode.commands.executeCommand('svnwt.revealWorktree', t.id);
  });
  reg('svnwt.openChanges', async (arg) => { const t = await pickTask(arg); await openChanges(t.id); });
  reg('svnwt.openFileDiff', (taskId, f, opts) => openFileDiff(taskId, f, opts));
  reg('svnwt.openCommit', (taskId, sha) => openCommit(taskId, sha));
  reg('svnwt.askAboutSelection', () => askAboutSelection());
  reg('svnwt.attachSelection', () => attachSelection());
  // One way to hand a task over from the review: the task goes into the chat's input, or with
  // svnwt.reviewAskTarget = background the request is asked here and run by the background agent.
  reg('svnwt.delegateTask', async (arg) => {
    const t = await pickTask(arg);
    const goal = !t.agent ? String(t.description || t.title || '').trim() : '';
    const asked = await askRequestText(t, { title: `#${t.no} ${t.title}: 에이전트에게 맡기기`, placeHolder: '할 일', value: goal });
    if (!asked) return;
    await sendTaskRequest(t, asked.text);
  });
  ctx.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => { updateInTaskContext(); updateDiffNavContext(); }));
  ctx.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(() => updateDiffNavContext()));
  updateInTaskContext();
  updateDiffNavContext();
  reg('svnwt.diffEdit', () => (changesTaskOf(vscode.window.tabGroups.activeTabGroup.activeTab) && !taskDiffOf(activeTab()) ? editFromChanges() : setDiffEdit(true)));
  reg('svnwt.diffView', () => setDiffEdit(false));
  reg('svnwt.nextFile', () => stepDiff(1));
  reg('svnwt.prevFile', () => stepDiff(-1));
  reg('svnwt.nextUnread', () => stepUnread(1));
  reg('svnwt.prevUnread', () => stepUnread(-1));
  reg('svnwt.nextChange', () => stepChange(1));
  reg('svnwt.prevChange', () => stepChange(-1));
  reg('svnwt.backToReview', async () => {
    const changes = changesTaskOf(vscode.window.tabGroups.activeTabGroup.activeTab); // a multi-file diff of a task
    if (changes) ReviewPanel.show(ctxApi, changes, {});
    else if (await syncDiffNav()) ReviewPanel.show(ctxApi, diffNav.taskId, {});
  });
  // Keyboard Shortcuts filtered to this extension: shows the keys as the user has them (bound ones first) and lets them change one
  reg('svnwt.showShortcuts', () => vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', `@ext:${ctx.extension.id}`));
  // the choice is saved in the setting: the next diff opens the same way
  reg('svnwt.diffToWindow', async () => {
    await setDiffPlacement('window');
    await moveDiffToNewWindow();
    updateDiffNavContext();
  });
  reg('svnwt.diffToReview', async () => {
    await setDiffPlacement('review');
    if (!(await syncDiffNav())) return;
    const { taskId, files, index } = diffNav;
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await openFileDiff(taskId, files[index]);
  });
  viewedUi.register(ctx, reg, { get service() { return service; }, nav: () => diffNav, syncNav: syncDiffNav, step: stepDiff, openDiff: openFileDiff, isTaskDiff: () => !!taskDiffOf(activeTab()),
    openChanges, askRequestText, sendTaskRequest, refreshTree: () => tree && tree.refresh(), offerDone: offerCloseReview });

  reg('svnwt.askCopilotReview', async (arg) => {
    const t = await pickTask(arg);
    await attachToChat(`svnwt 작업 ${t.id} 를 리뷰해줘. 무엇을 바꿨는지 설명하지 말고 문제를 찾아줘. svnwt_task_review_get 으로 diff 와 mustCheck(규칙, 바뀐 파일에 적용되는 instructions)를 받고, worktree(${t.workPath})에서 바뀐 파일과 그 코드를 쓰는 쪽을 직접 읽어서 예상되는 버그·누락된 변경·부작용과 규칙/instructions 위반을 검사해. 결과는 svnwt_task_review_submit 으로 기록해 (mustCheck 항목마다 checks, 문제마다 파일:라인 코멘트). 순서는 review_get 결과의 howToReview 를 따르고, 리뷰 중에는 파일을 수정하지 마.`);
  });

  // The latest review asked for changes: hand its findings to whoever works on the task (same place as "질문/수정 지시").
  reg('svnwt.fixReview', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'active' || x.status === 'landed');
    const r = service.listReviews(t.id).pop();
    if (!r) { vscode.window.showInformationMessage(`#${t.no}: 기록된 리뷰가 없습니다.`); return; }
    const comments = (r.comments || []).map((c) => `- ${c.file}${c.line ? ':' + c.line : ''} [${c.severity}] ${String(c.body || '').trim()}`);
    const violations = (r.checks || []).filter((c) => c.result === 'violation').map((c) => `- ${c.item || c.ref}${c.note ? ' — ' + c.note : ''}`);
    const prompt = [
      `[리뷰 반영 요청] 이 작업의 최근 리뷰(${r.reviewer}, ${String(r.at).slice(0, 16).replace('T', ' ')})에서 지적한 문제를 이 작업 worktree (${t.workPath}) 에서 고치고 커밋해줘.`,
      '', `리뷰 요약: ${String(r.summary || '').trim()}`,
      ...(comments.length ? ['', '코멘트:', ...comments] : []),
      ...(violations.length ? ['', '규칙·지침 위반:', ...violations] : []),
      '', '지적이 틀렸다고 판단한 항목은 고치지 말고 이유를 답해줘. 고친 것은 항목별로 무엇을 어떻게 고쳤는지 알려줘.',
    ].join('\n');
    await sendTaskRequest(t, prompt);
  });

  reg('svnwt.syncTask', async (arg) => {
    const t = await pickTask(arg, (x) => x.status !== 'committed');
    const r = await syncGuarded(t, {}, `#${t.no} rebase 중…`);
    refreshAll();
    if (!r) return;
    if (r.ok) vscode.window.showInformationMessage(`#${t.no}: 최신 SVN 기준(r${service.resolveScope(t.scopeId).revision})으로 갱신했습니다.`);
    else {
      const a = await vscode.window.showWarningMessage(`#${t.no} rebase 충돌 ${r.conflicts.length}개: ${r.conflicts.slice(0, 5).join(', ')}`, '에이전트에게 맡기기', '채팅에 첨부', 'rebase 취소');
      if (a === '에이전트에게 맡기기') return resolveRebaseWithAgent(t, r.conflicts);
      if (a === 'rebase 취소') { await service.syncTask(t.id, { abort: true }); refreshAll(); }
      if (a === '채팅에 첨부') await attachToChat(`svnwt 작업 ${t.id} 의 rebase 충돌을 worktree(${t.workPath})에서 해결하고 svnwt_task_sync(cont=true)로 계속해줘. 충돌 파일: ${r.conflicts.join(', ')}`);
    }
  });

  reg('svnwt.land', async (arg, opts) => prepareCommit(await pickTask(arg, (x) => x.status === 'active' || x.status === 'landed'), opts || {}));
  reg('svnwt.resolveRebaseWithAgent', async (arg) => resolveRebaseWithAgent(await pickTask(arg, (x) => x.status === 'active' || x.status === 'landed')));
  reg('svnwt.landInPlace', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'active' || x.status === 'landed');
    const info = await service.taskInfo(t.id, { checkSvn: false });
    let autoCommit = false;
    if (info.worktree.dirty.length) {
      const a = await vscode.window.showWarningMessage(`worktree에 커밋되지 않은 변경 ${info.worktree.dirty.length}개가 있습니다.`, { modal: true }, '커밋 후 진행', '커밋된 것만 반영');
      if (!a) return;
      autoCommit = a === '커밋 후 진행';
    }
    // One changelist at a time: drop what other tasks have in the SVN working copy (their work stays in git).
    const occ = await service.wcOccupantsLive(t.id);
    let switched = false;
    if (occ.length) {
      const a = await vscode.window.showWarningMessage(`changelist를 #${t.no} "${t.title}" 작업으로 바꿀까요?`, {
        modal: true,
        detail: `working copy에서 아래 변경을 버립니다.\n\n${
          occ.map((o) => ({
            landed: `· #${o.no} "${o.title}": 파일 ${o.files}개`,
            committed: `· #${o.no} "${o.title}": 커밋 후 남은 파일 ${o.files}개`,
            stale: `· ${o.changelist}: 파일 ${o.files}개 (changelist만 해제, 내용 유지)`,
            parked: `· ignore-on-commit의 이 작업 파일 ${o.files}개 (changelist에서 빼기)`,
          }[o.status])).join('\n')
        }\n\n작업 내용은 git에 있어 다시 만들 수 있습니다. 직접 고친 내용은 남깁니다.`,
      }, '바꾸기');
      if (a !== '바꾸기') return undefined;
      const c = await withProgress('기존 changelist 버리는 중…', () => service.clearWorkingCopy(t.id));
      refreshAll();
      const kept = c.cleared.filter((x) => x.conflicts.length);
      if (kept.length) vscode.window.showWarningMessage(`직접 고친 내용과 겹쳐 남겨 둔 파일: ${kept.map((x) => `${x.no ? `#${x.no}` : x.changelist} ${x.conflicts.join(', ')}`).join(' / ')}`);
      switched = true;
    }
    const plan = await withProgress('working copy에 반영할 내용 확인 중…', () => service.landTask(t.id, { dryRun: true, autoCommit, overwrite: true }));
    const count = (a) => plan.files.filter((f) => f.action === a).length;
    const summary = [
      ['수정/추가', count('write')], ['삭제', count('delete')], ['이동', count('move-source')], ['이미 같음', count('none')],
    ].filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ');
    const lines = plan.files.filter((f) => ['write', 'delete', 'move-source'].includes(f.action))
      .map((f) => `${f.action === 'delete' ? '−' : f.action === 'move-source' ? '→' : '+'} ${f.path}${f.overwrite ? '  (working copy 내용 대신 작업 내용, 원래 내용은 백업)' : ''}`);
    const overwrites = plan.files.filter((f) => f.overwrite && f.action !== 'none');
    let force = false;
    if (plan.blocked.length) {
      // only what SVN itself got since the task started (rebase) or a read-only file can block now
      const applicable = count('write') + count('delete') + count('move-source');
      const buttons = [];
      if (plan.needsRebase) buttons.push('rebase 후 다시 만들기');
      if (applicable) buttons.push('그 파일 빼고 만들기');
      refreshAll();
      const a = await vscode.window.showWarningMessage(`#${t.no}: 파일 ${plan.blocked.length}개는 changelist에 넣을 수 없습니다.`, {
        modal: true,
        detail: [...plan.blocked.map((b) => `✗ ${b.path}: ${b.reason}`), '', plan.needsRebase ? 'SVN에 새로 커밋된 내용과 같은 줄입니다.' : ''].join('\n').trim(),
      }, ...buttons);
      if (a === 'rebase 후 다시 만들기') return vscode.commands.executeCommand('svnwt.rebaseAndLand', t.id);
      if (a !== '그 파일 빼고 만들기') return undefined;
      force = true;
    } else if (!switched || overwrites.length) {
      const a = await vscode.window.showInformationMessage(`#${t.no} changelist를 만들까요?`, {
        modal: true,
        detail: `${summary}\n\n${lines.join('\n')}${overwrites.length ? `\n\n파일 ${overwrites.length}개는 working copy에 있던 내용을 작업 내용으로 덮어쓰고, 원래 내용은 백업합니다.` : ''}`,
      }, '만들기');
      if (a !== '만들기') return undefined;
    }
    const r = await withProgress('SVN changelist 만드는 중…', () => service.landTask(t.id, { autoCommit, force, overwrite: true }));
    refreshAll();
    if (r.errors && r.errors.length) vscode.window.showWarningMessage(`일부 svn 명령 실패: ${r.errors.join(' / ')}`);
    if (r.backupDir) vscode.window.showInformationMessage(`덮어쓰기 전 내용을 보관본에 남겼습니다 (파일 ${r.overwritten.length}개).`, '보관본 보기').then((x) => { if (x) showSaved(t.scopeId, r.backupDir); });
    const a = await vscode.window.showInformationMessage(`changelist "${r.changelist}" 준비 완료 (파일 ${r.commit.files.length}개)`, 'SVN 커밋…', '명령 복사');
    if (a === 'SVN 커밋…') vscode.commands.executeCommand('svnwt.commitSvn', t.id);
    if (a === '명령 복사') vscode.commands.executeCommand('svnwt.copyCommitCommand', t.id);
    return undefined;
  });

  reg('svnwt.rebaseAndLand', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'active');
    if (!t) return undefined;
    const r = await syncGuarded(t, {}, `#${t.no} 최신 SVN 기준으로 rebase 중…`);
    refreshAll();
    if (!r) return undefined;
    if (!r.ok) {
      const a = await vscode.window.showWarningMessage(`#${t.no} rebase 충돌 ${r.conflicts.length}개: ${r.conflicts.slice(0, 5).join(', ')}. 해결한 뒤 다시 커밋 준비하세요.`,
        '에이전트에게 맡기기', '채팅에 첨부', 'rebase 취소');
      if (a === '에이전트에게 맡기기') return resolveRebaseWithAgent(t, r.conflicts);
      if (a === 'rebase 취소') { await service.syncTask(t.id, { abort: true }); refreshAll(); }
      if (a === 'worktree 열기') vscode.commands.executeCommand('svnwt.openWorktree', t.id);
      if (a === '채팅에 첨부') await attachToChat(`svnwt 작업 ${t.id} 의 rebase 충돌을 worktree(${t.workPath})에서 해결하고 svnwt_task_sync(cont=true)로 계속해줘. 충돌 파일: ${r.conflicts.join(', ')}`);
      return undefined;
    }
    return vscode.commands.executeCommand('svnwt.land', t.id, { afterRebase: true });
  });

  reg('svnwt.unland', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'landed');
    const ok = await vscode.window.showWarningMessage(`#${t.no} 변경을 working copy에서 되돌릴까요? 다른 로컬 변경은 남깁니다.`, { modal: true }, '되돌리기');
    if (ok !== '되돌리기') return;
    const r = await service.unlandTask(t.id);
    refreshAll();
    const c = r.files.filter((f) => f.action === 'conflict');
    vscode.window.showInformationMessage(`되돌렸습니다.${c.length ? ` 직접 확인해야 하는 파일: ${c.map((x) => x.path).join(', ')}` : ''}`);
  });

  reg('svnwt.reopenTask', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'committed');
    if (!t) return;
    const a = await vscode.window.showWarningMessage(`#${t.no} "${t.title}" 커밋 완료를 취소하고 진행 중으로 되돌릴까요?`, {
      modal: true,
      detail: 'SVN에 커밋되지 않았는데 커밋 완료로 표시됐을 때 씁니다. git 커밋, worktree, SVN은 바꾸지 않습니다.',
    }, '진행 중으로 되돌리기');
    if (!a) return;
    const r = await service.reopenTask(t.id);
    refreshAll();
    vscode.window.showInformationMessage(`#${t.no} 진행 중으로 되돌렸습니다.${r.changelistInWc.length ? ` working copy에 이 작업의 changelist 파일 ${r.changelistInWc.length}개가 남아 있습니다.` : ''}`, '리뷰 열기')
      .then((x) => { if (x) vscode.commands.executeCommand('svnwt.openReview', t.id); });
  });
  reg('svnwt.setInstructionsFolder', async (arg) => chooseInstructionsFolder(ctx, typeof arg === 'string' ? arg : arg && arg.scope ? arg.scope.id : undefined));
  reg('svnwt.commitWorktree', async (arg) => commitWorktree(await pickTask(arg, (x) => x.status === 'active' || x.status === 'landed')));
  reg('svnwt.applyLocal', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'active' || x.status === 'landed');
    return localApply.applyLocal(t);
  });
  reg('svnwt.endLocal', async (arg) => localApply.endLocal(arg ? await pickTask(arg) : null));
  reg('svnwt.rebuildLocal', async (arg) => localApply.rebuild(arg ? await pickTask(arg) : null));
  reg('svnwt.setLocalBuild', async (arg) => localApply.setBuild(arg && arg.scope ? arg.scope.id : (arg && arg.kind === 'scope' ? arg.scope.id : undefined)));
  reg('svnwt.localApplyMenu', async () => localApply.menu());
  // a task 자동 반영 has on the working copy (its row and review show these and 로컬 반영 보기 in place of 로컬에 반영;
  // svnwt.liveBoard itself is registered in src/ext/live.js)
  reg('svnwt.liveBuild', async (arg) => { const t = await pickTask(arg, (x) => x.status === 'active'); return liveUi.build(t.scopeId); });
  reg('svnwt.liveTake', async (arg) => { const t = await pickTask(arg, (x) => x.status === 'active'); return t ? prepareLive(t) : undefined; });
  reg('svnwt.liveTakeBack', async (arg) => liveUi.takeBack(await pickTask(arg, (x) => x.status === 'active')));
  reg('svnwt.commitSvn', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'active' || x.status === 'landed');
    if (t && !(await confirmUnansweredReview(t))) return undefined;
    if (t && !(await viewedUi.confirmLeft(t))) return undefined;
    return prepareCommit(t);
  });
  reg('svnwt.commitSvnChoose', async (arg) => commitTaskToSvn(await pickTask(arg, (x) => x.status === 'landed'), 'ask'));
  reg('svnwt.refreshPrepare', async (arg) => refreshPrepare(await pickTask(arg, (x) => service.pendingCommits().some((m) => m.task === x.id))));
  reg('svnwt.cancelCommit', async (arg) => {
    const pending = service.pendingCommits();
    const ofSession = sessionTask(); // Agents window: the session's task when it is a prepared one
    if (!pending.length) { vscode.window.showInformationMessage('준비된 커밋이 없습니다.'); return; }
    const id = taskIdOf(arg) || (ofSession && pending.some((m) => m.task === ofSession.id) ? ofSession.id : pending[0].task);
    const t = service.resolveTask(id).task;
    // asked for a task that is not the prepared one (an old notification, a stale tree row): nothing to undo
    if (!pending.some((m) => m.task === t.id)) { vscode.window.showInformationMessage(taskState.prepared(t) || `#${t.no}: 커밋 준비 상태가 아닙니다.`); return; }
    if (watching && watching.task === t.id) stopWatching();
    const res = await withSteps(`#${t.no} 커밋 준비 취소 중…`, false, () => service.endCommit(t.id));
    await afterCommit(t, res, '');
  });

  // The status bar item "#N 커밋 준비됨". A click used to cancel at once: one stray click put every set-aside change
  // back into the working copy, under a TortoiseSVN commit dialog that may be open.
  reg('svnwt.preparedMenu', async (arg) => {
    const id = taskIdOf(arg);
    const m = service.pendingCommits().find((x) => x.kind !== 'test' && (!id || x.task === id));
    if (!m) { vscode.window.showInformationMessage('준비된 커밋이 없습니다.'); return; }
    const t = service.resolveTask(m.task).task;
    const p = await vscode.window.showQuickPick([
      { label: '$(git-pull-request) 리뷰 열기', v: 'review' },
      { label: '$(discard) 커밋 준비 취소', description: 'working copy에서 이 작업을 빼고 빼 둔 변경을 되돌림', v: 'cancel' },
    ], { title: `#${t.no} ${t.title}: 커밋 준비됨`, placeHolder: 'TortoiseSVN 커밋 창에서 커밋하면 자동으로 정리합니다' });
    if (!p) return;
    if (p.v === 'review') await vscode.commands.executeCommand('svnwt.openReview', t.id);
    else await vscode.commands.executeCommand('svnwt.cancelCommit', t.id);
  });

  reg('svnwt.discardLeftovers', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'committed');
    if (!t) return;
    const left = await service.leftovers(t.id);
    if (!left.length) {
      vscode.window.showInformationMessage(`#${t.no} changelist에 남은 변경이 없습니다.`);
      refreshAll();
      return;
    }
    const list = left.slice(0, 15).map((x) => `· ${x.path}${x.item === 'added' ? ' (새 파일)' : x.item === 'deleted' || x.item === 'missing' ? ' (삭제)' : ''}`).join('\n');
    const a = await vscode.window.showWarningMessage(
      `커밋에서 빠진 변경 ${left.length}개를 버릴까요?`,
      { modal: true, detail: `${list}${left.length > 15 ? `\n… 외 ${left.length - 15}개` : ''}\n\n이 작업의 변경만 되돌립니다. 같은 파일의 다른 수정과 git 브랜치는 그대로입니다.` },
      '버리기');
    if (a !== '버리기') return;
    const r = await withProgress(`#${t.no} 남은 변경을 버리는 중…`, () => service.discardLeftovers(t.id));
    refreshAll();
    const c = r.files.filter((f) => f.action === 'conflict');
    if (c.length) vscode.window.showWarningMessage(`남은 변경을 버렸습니다. 다른 수정과 겹쳐 직접 확인해야 하는 파일: ${c.map((x) => x.path).join(', ')}`);
    else vscode.window.showInformationMessage(`#${t.no} 남은 변경 ${r.files.length}개를 버렸습니다.`);
  });

  reg('svnwt.copyCommitCommand', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'landed');
    const { scope, task } = service.resolveTask(t.id);
    const help = await service.commitHelp(scope, task);
    await vscode.env.clipboard.writeText(help.cli);
    vscode.window.showInformationMessage(`복사했습니다: ${help.cli}`);
  });

  reg('svnwt.addToWorkspace', async (arg) => {
    const t = await pickTask(arg);
    if (!addToWorkspace(t)) vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(t.workPath));
  });
  reg('svnwt.openInNewWindow', async (arg) => {
    const t = await pickTask(arg);
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(t.workPath), { forceNewWindow: true });
  });
  reg('svnwt.revealWorktree', async (arg) => {
    const t = await pickTask(arg);
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(t.workPath));
  });
  reg('svnwt.openTerminal', async (arg) => {
    const t = await pickTask(arg);
    vscode.window.createTerminal({ name: `svnwt #${t.no}`, cwd: t.workPath }).show();
  });

  reg('svnwt.removeTask', async (arg) => {
    const t = await pickTask(arg, (x) => x.status !== 'archived');
    if (t.status === 'archived') return;
    let force = false;
    const keep = ARCHIVE_KEEP;
    if (t.status === 'landed') {
      const a = await vscode.window.showWarningMessage(`#${t.no} changelist가 아직 SVN에 커밋되지 않았습니다. working copy의 변경은 두고 보관할까요?`, { modal: true, detail: keep }, '보관');
      if (a !== '보관') return;
      force = true;
    } else if (t.status === 'committed' && (await service.leftovers(t.id).catch(() => [])).length) {
      const n = (await service.leftovers(t.id)).length;
      const a = await vscode.window.showWarningMessage(`커밋에서 빠진 변경 ${n}개가 남아 있습니다. 같이 버릴까요?`,
        { modal: true, detail: `버리면 이 작업의 변경만 working copy에서 되돌립니다.\n\n${keep}` },
        '버리고 보관', '그대로 두고 보관');
      if (!a) return;
      if (a === '버리고 보관') {
        const r = await withProgress(`#${t.no} 남은 변경을 버리는 중…`, () => service.discardLeftovers(t.id));
        const c = r.files.filter((f) => f.action === 'conflict');
        if (c.length) vscode.window.showWarningMessage(`직접 확인해야 하는 파일: ${c.map((x) => x.path).join(', ')}`);
      }
    } else {
      const a = await vscode.window.showWarningMessage(`#${t.no} "${t.title}" 작업을 보관할까요? worktree 폴더와 브랜치를 지웁니다.`, { modal: true, detail: keep }, '보관');
      if (a !== '보관') return;
      force = t.status !== 'committed';
    }
    await archiveAndTell(t, { force });
  });
  // 여러 작업 보관: checkboxes on the task rows when the tree is on screen; elsewhere (Agents window, palette with the
  // tree hidden) a quick pick with checkboxes. Committed tasks start checked: they are what is usually cleaned up.
  reg('svnwt.archiveTasks', async () => {
    const list = archiveCandidates(service).filter((c) => !c.block);
    if (!list.length) { vscode.window.showInformationMessage('보관할 수 있는 작업이 없습니다.'); return; }
    if (taskView && taskView.visible && !agentsWindow.isAgentsWindow(vscode)) { startSelect(list); return; }
    const several = new Set(list.map((c) => c.scope.id)).size > 1;
    const icon = ([id, color]) => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);
    const picks = await vscode.window.showQuickPick(list.map((c) => ({
      label: `#${c.task.no} ${c.task.title}`, description: several ? `${c.scope.id} · ${c.row.description}` : c.row.description,
      iconPath: icon(c.row.icon), picked: c.task.status === 'committed', c,
    })), { canPickMany: true, title: '여러 작업 보관', placeHolder: '보관할 작업 선택', matchOnDescription: true });
    if (picks && picks.length) await archiveMany(picks.map((p) => p.c.task));
  });
  reg('svnwt.archiveChecked', async () => {
    const ids = tree.select || new Set();
    const tasks = archiveCandidates(service).filter((c) => !c.block && ids.has(c.task.id)).map((c) => c.task);
    if (!tasks.length) { vscode.window.showInformationMessage('체크한 작업이 없습니다.'); return; }
    if (await archiveMany(tasks)) endSelect();
  });
  reg('svnwt.endSelect', () => endSelect());
  reg('svnwt.relocateScopes', () => housekeeping.offerRelocate(ctx, { always: true }));

  // F2 in the tree: the selected task (keybindings pass no argument)
  reg('svnwt.renameTask', async (arg) => {
    let id = taskIdOf(arg);
    // the last task clicked or selected in the tree (TreeView.selection can lag behind or point to an old element)
    if (!id && treeTaskId) { try { service.resolveTask(treeTaskId); id = treeTaskId; } catch (_) { treeTaskId = null; } }
    if (!id && taskView && taskView.selection.length) id = taskIdOf(taskView.selection[0]);
    const t = id ? service.resolveTask(id).task : await pickTask(null);
    const title = await vscode.window.showInputBox({ title: `#${t.no} 작업 이름 변경`, value: t.title, valueSelection: [0, t.title.length],
      prompt: '작업 목록, 리뷰 화면, 기본 SVN 커밋 메시지에 씁니다. 브랜치와 worktree 폴더 이름은 변경되지 않습니다.',
      validateInput: (v) => (v.trim() ? null : '이름을 입력하세요') });
    if (title === undefined || title.trim() === t.title) return;
    const r = service.renameTask(t.id, title);
    refreshAll();
    for (const p of ReviewPanel.panels.values()) if (p.taskId === t.id && !p.disposed) { p.panel.title = `#${t.no} ${r.task.title}`; p.update(); }
    vscode.window.setStatusBarMessage(`#${t.no} 이름 변경: ${r.task.title}`, 4000);
  });

  reg('svnwt.purgeTask', async (arg) => {
    const t = await pickTask(arg, (x) => x.status === 'archived');
    if (t.status !== 'archived') return;
    const a = await vscode.window.showWarningMessage(`#${t.no} "${t.title}" 보관 기록을 삭제할까요?`,
      { modal: true, detail: '커밋 기록, 리뷰, 에이전트 대화, 첨부한 테스트 화면을 지우며 되돌릴 수 없습니다.' }, '삭제');
    if (a !== '삭제') return;
    for (const p of ReviewPanel.panels.values()) if (p.taskId === t.id) p.panel.dispose();
    await service.purgeTask(t.id);
    refreshAll();
  });

  reg('svnwt.showArchived', async (arg) => {
    const scopeId = arg && arg.scope ? arg.scope.id : undefined;
    const list = service.listArchived({ scope: scopeId });
    if (!list.length) { vscode.window.showInformationMessage('보관된 작업이 없습니다.'); return; }
    const pick = await vscode.window.showQuickPick(list.map((t) => ({
      label: `#${t.no} ${t.title}`,
      description: [String(t.archivedAt || '').slice(0, 10), t.archive ? `커밋 ${t.archive.commits}개` : '기록 없음'].join(' · '),
      detail: t.description ? t.description.split('\n')[0] : undefined, t,
    })), { title: '보관된 작업', placeHolder: '제목·설명으로 검색', matchOnDescription: true, matchOnDetail: true });
    if (pick) ReviewPanel.show(ctxApi, pick.t.id, {});
  });

  reg('svnwt.discardScopeChanges', async (arg) => {
    let scopeId = arg && arg.scope ? arg.scope.id : null;
    if (!scopeId && taskIdOf(arg)) scopeId = service.resolveTask(taskIdOf(arg)).scope.id;
    if (!scopeId) {
      const scopes = service.listScopes();
      if (!scopes.length) return;
      scopeId = scopes.length === 1 ? scopes[0].id
        : await vscode.window.showQuickPick(scopes.map((s) => ({ label: s.id, description: s.svnPath })), { title: '어느 프로젝트 폴더를 정리할까요?' }).then((x) => x && x.label);
      if (!scopeId) return;
    }
    const sc = await withProgress('SVN 남은 변경을 확인하는 중…', () => service.scopeChanges(scopeId));
    if (sc.commitInProgress) { vscode.window.showWarningMessage('커밋 준비 중에는 정리할 수 없습니다. 커밋하거나 커밋 준비를 취소한 뒤 다시 하세요.'); return; }
    const free = sc.changes.filter((c) => !c.locked);
    const locked = sc.changes.filter((c) => c.locked);
    if (!free.length) {
      vscode.window.showInformationMessage(`${sc.svnPath}: 남은 SVN 변경이 없습니다.${locked.length ? ` (커밋 대기 작업 파일 ${locked.length}개 제외)` : ''}`);
      return;
    }
    const ITEM = { modified: '수정', added: '추가', deleted: '삭제', missing: '없음', replaced: '교체', conflicted: '충돌', merged: '병합', unversioned: '버전 관리 안 됨' };
    const picks = await vscode.window.showQuickPick(free.map((c) => ({
      label: c.path + (c.isDir ? '/' : ''),
      description: [ITEM[c.item] || c.item, c.task ? `#${c.task.no} ${c.task.title}` : c.changelist].filter(Boolean).join(' · '),
      picked: c.item !== 'unversioned', c,
    })), {
      canPickMany: true, ignoreFocusOut: true, title: `SVN 남은 변경 정리: ${sc.svnPath}`,
      placeHolder: `버릴 변경 선택 (버전 관리 안 되는 파일은 기본 해제${locked.length ? `, 커밋 대기 작업 파일 ${locked.length}개 제외` : ''})`,
    });
    if (!picks || !picks.length) return;
    const a = await vscode.window.showWarningMessage(`working copy에서 변경 ${picks.length}개를 버릴까요?`,
      { modal: true, detail: '수정은 revert하고, 추가했거나 버전 관리 안 되는 파일은 지웁니다. 버린 내용은 보관본에 남아 다시 꺼낼 수 있습니다. worktree와 git 커밋은 건드리지 않습니다.' }, '버리기');
    if (a !== '버리기') return;
    const r = await withProgress(`SVN 변경 ${picks.length}개를 버리는 중…`, () => service.discardScopeChanges(scopeId, picks.map((p) => p.c.path)));
    refreshAll();
    ReviewPanel.refreshAll();
    const msg = `SVN 변경 ${r.discarded.length - r.failed.length}개를 버렸습니다.${r.failed.length ? ` 남은 것: ${r.failed.join(', ')}` : ''}`;
    const b = await (r.failed.length ? vscode.window.showWarningMessage(msg, '보관본 보기') : vscode.window.showInformationMessage(msg, '보관본 보기'));
    if (b && r.backup) showSaved(scopeId, r.backup);
  });

  reg('svnwt.addRule', async () => {
    const text = await vscode.window.showInputBox({ title: '규칙 추가', prompt: '모든 작업에서 Copilot이 지킬 규칙 (한 문장)', ignoreFocusOut: true });
    if (!text || !text.trim()) return;
    const t = text.replace(/\s+/g, ' ').trim();
    const close = service.similarRules(t).filter((x) => x.text.toLowerCase() !== t.toLowerCase());
    let replaces;
    if (close.length) {
      const pick = await vscode.window.showQuickPick([
        { label: '$(add) 새 규칙으로 추가', id: null },
        ...close.map((x) => ({ label: `$(edit) ${x.text}`, description: '이 규칙 수정', id: x.id })),
      ], { title: '비슷한 규칙이 있습니다', placeHolder: t, ignoreFocusOut: true });
      if (!pick) return;
      if (pick.id) replaces = [pick.id];
    }
    const r = service.addRule(t, { by: 'user', replaces });
    syncRules(ctx);
    if (!r.added && !r.updated) vscode.window.showInformationMessage('같은 규칙이 이미 있습니다.');
  });
  reg('svnwt.editRule', async (el) => {
    const r = el && el.rule;
    if (!r) return;
    const from = [String(r.at || '').slice(0, 10), r.taskNo ? `#${r.taskNo} ${r.taskTitle || ''}`.trim() : ''].filter(Boolean).join(' · ');
    const text = await vscode.window.showInputBox({ title: '규칙 수정', value: r.text, prompt: [from, r.why ? `이유: ${r.why}` : ''].filter(Boolean).join(' · ') || undefined, ignoreFocusOut: true });
    if (!text || !text.trim() || text.trim() === r.text) return;
    service.updateRule(r.id, text);
    syncRules(ctx);
  });
  reg('svnwt.removeRule', async (el) => {
    const r = el && el.rule;
    if (!r) return;
    const a = await vscode.window.showWarningMessage(`규칙을 삭제할까요?\n\n${r.text}`, { modal: true }, '삭제');
    if (a !== '삭제') return;
    service.removeRule(r.id);
    syncRules(ctx);
  });
  reg('svnwt.openRulesFile', async () => {
    const r = setup.installRules(ctx);
    if (r.error) throw new Error(r.error);
    await vscode.window.showTextDocument(vscode.Uri.file(r.file), { preview: true });
  });

  // review examples: read-only documents svnwt-example:/<id>.diff
  ctx.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('svnwt-example', {
    provideTextDocumentContent(uri) {
      const id = path.basename(uri.path, '.diff');
      const e = service.listExamples().find((x) => x.id === id);
      if (!e) return '# 삭제된 예시입니다.';
      const head = `# ${e.kind === 'bad' ? '고친 예' : '좋은 예'}: ${e.file} (작업 #${e.taskNo} ${e.taskTitle || ''}, ${String(e.at).slice(0, 10)})`;
      return e.kind === 'bad'
        ? `${head}\n\n# 에이전트가 처음 리뷰에 올린 코드 (리뷰에서 변경됨)\n${e.before}\n\n# SVN에 커밋된 코드\n${e.after || '# (삭제됨)'}\n`
        : `${head}\n\n# 변경 없이 커밋된 코드\n${e.code}\n`;
    },
  }));
  reg('svnwt.openExample', async (el) => {
    const e = el && el.example;
    if (!e) return;
    await vscode.window.showTextDocument(vscode.Uri.parse(`svnwt-example:/${e.id}.diff`), { preview: true });
  });
  reg('svnwt.removeExample', async (el) => {
    const e = el && el.example;
    if (!e) return;
    const a = await vscode.window.showWarningMessage(`리뷰 예시를 삭제할까요?\n\n${e.kind === 'bad' ? '고친 예' : '좋은 예'}: ${e.file} (#${e.taskNo})`, { modal: true }, '삭제');
    if (a !== '삭제') return;
    service.removeExample(e.id);
  });

  reg('svnwt.installInstructions', async () => {
    const r = setup.installInstructions(ctx, { force: true });
    if (r.error) throw new Error(r.error);
    const a = await vscode.window.showInformationMessage(`Copilot 지침을 설치했습니다: ${r.file}`, '열기');
    if (a === '열기') vscode.window.showTextDocument(vscode.Uri.file(r.file));
  });

  reg('svnwt.openInVisualStudio', (arg) => visualStudio.openTask(arg));
  // asked by itself once when Visual Studio is found (src/ext/visualStudio.js); the command is for doing it again
  reg('svnwt.exportVisualStudio', () => visualStudio.register());
}

// ------------------------------------------------------------------ git commit of the worktree (the human edited files)
/**
 * Commit what the user (or anybody) changed in the task's worktree by hand: pick the files (all checked, Enter takes
 * them), write the message, git commit. Then the step that is out of date because of the new commit is offered.
 */
async function commitWorktree(t) {
  if (!t) return undefined;
  const info = await service.taskInfo(t.id, { checkSvn: false });
  const wt = info.worktree || {};
  const dirty = wt.dirty || [];
  if (!wt.exists) { vscode.window.showWarningMessage(`#${t.no}: worktree가 없습니다.`); return undefined; }
  if (!dirty.length) { vscode.window.showInformationMessage(`#${t.no}: worktree에 커밋할 변경이 없습니다.`); return undefined; }
  const ag = t.agent && t.agent.state;
  if (ag === 'running' || ag === 'waiting') {
    const a = await vscode.window.showWarningMessage(`#${t.no}: 에이전트가 작업 중입니다. 지금 커밋하면 에이전트가 고치던 파일도 들어갈 수 있습니다.`, { modal: true }, '그래도 커밋');
    if (!a) return undefined;
  }
  const WHAT = { M: '수정', A: '추가', D: '삭제', R: '이동', C: '복사', U: '충돌', '?': '새 파일' };
  const what = (code) => WHAT[code[1] !== ' ' ? code[1] : code[0]] || code.trim();
  let paths = dirty.map((d) => d.path);
  if (dirty.length > 1 && !(wt.rebasing || wt.merging)) {
    const items = dirty.map((d) => ({ label: path.posix.basename(d.path), description: `${what(d.code)} · ${path.posix.dirname(d.path) === '.' ? '' : path.posix.dirname(d.path)}`, picked: true, p: d.path }));
    const picked = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: `#${t.no}: git 커밋할 파일 (${dirty.length}개 모두 선택됨)`, ignoreFocusOut: true });
    if (!picked || !picked.length) return undefined;
    paths = picked.map((x) => x.p);
  }
  const message = await vscode.window.showInputBox({
    title: `#${t.no} "${t.title}" git 커밋 (파일 ${paths.length}개)`,
    prompt: paths.length <= 5 ? paths.join(', ') : `${paths.slice(0, 5).join(', ')} 외 ${paths.length - 5}개`,
    value: `${t.title}: 직접 수정`,
    valueSelection: [0, `${t.title}: 직접 수정`.length],
    ignoreFocusOut: true,
    validateInput: (v) => (v && v.trim() ? null : '커밋 메시지를 입력하세요.'),
  });
  if (message === undefined) return undefined;
  const all = paths.length === dirty.length;
  const r = await withProgress(`#${t.no} git 커밋 중…`, () => service.commitTask(t.id, message.trim(), all ? {} : { paths }));
  refreshAll();
  if (!r.committed) { vscode.window.showInformationMessage(`#${t.no}: ${r.message}`); return undefined; }
  // the new commit makes whatever was put into the SVN working copy before it out of date
  const after = await service.taskInfo(t.id, { checkSvn: false });
  const local = after.testInProgress && after.testInProgress.mine;
  const preparing = after.commitInProgress && after.commitInProgress.mine;
  const next = local ? '새 커밋으로 다시 반영' : preparing ? '커밋 준비 갱신' : after.task.status === 'landed' ? 'changelist 갱신' : null;
  const left = all ? '' : ` 남은 변경 ${dirty.length - paths.length}개는 커밋하지 않았습니다.`;
  const a = await vscode.window.showInformationMessage(`#${t.no} git 커밋 ${r.sha.slice(0, 8)} (파일 ${paths.length}개).${left}`, ...(next ? [next] : []), '리뷰 열기');
  if (a === '새 커밋으로 다시 반영') return vscode.commands.executeCommand('svnwt.applyLocal', t.id);
  if (a === '커밋 준비 갱신') return vscode.commands.executeCommand('svnwt.refreshPrepare', t.id);
  if (a === 'changelist 갱신') return vscode.commands.executeCommand('svnwt.land', t.id);
  if (a === '리뷰 열기') return vscode.commands.executeCommand('svnwt.openReview', t.id);
  return undefined;
}

// ------------------------------------------------------------------ SVN commit of one task (the human commits)
/**
 * Commit exactly one task: files that also contain other changes (another task on a shared file, the
 * user's own local edits) are set aside to "SVN BASE + this task" during the commit and restored after.
 * mode: 'tortoise' (TortoiseSVN dialog with only this task's files and the message filled in),
 *       'vscode' (one confirmation dialog), 'ask'.
 */
async function commitTaskToSvn(t, mode) {
  let plan = await service.commitPlan(t.id);
  if (plan.stale) {
    const a = await vscode.window.showWarningMessage(`#${t.no}: changelist를 만든 뒤 새 커밋이 있습니다. changelist를 갱신할까요?`, { modal: true }, '갱신 후 커밋', '지금 상태로 커밋');
    if (!a) return;
    if (a === '갱신 후 커밋') {
      const r = await service.landTask(t.id, {});
      if (!r.ok) { vscode.window.showWarningMessage(`changelist 갱신 실패: ${(r.blocked || []).map((b) => b.path).join(', ')} ${(r.errors || []).join(' ')}`); return; }
      refreshAll();
      plan = await service.commitPlan(t.id);
    }
  }
  const e = await env.detect();
  mode = mode || vscode.workspace.getConfiguration('svnwt').get('commitTool') || 'prepare';
  if (mode === 'external') mode = 'prepare'; // value used by 0.3.0
  if (mode === 'tortoise' && !e.tortoiseProc) mode = 'vscode';
  const split = plan.setAside.length > 0;
  if (mode === 'ask') {
    const choices = [];
    choices.push({ label: '$(checklist) 커밋 준비', description: 'TortoiseSVN 커밋 창에 이 작업 파일만 체크되게 준비', v: 'prepare' });
    if (e.tortoiseProc) choices.push({ label: '$(repo-push) TortoiseSVN 커밋 창 바로 열기', description: '이 작업의 파일과 메시지가 채워진 상태로 열림', v: 'tortoise' });
    choices.push({ label: '$(check) VS Code에서 바로 커밋', description: '확인 창 하나로 커밋', v: 'vscode' });
    if (!split) {
      choices.push({ label: '$(terminal) 터미널에 svn commit 명령 입력', description: '실행은 직접 Enter', v: 'terminal' });
      choices.push({ label: '$(copy) svn commit 명령 복사', v: 'copy' });
    }
    const pick = await vscode.window.showQuickPick(choices, {
      placeHolder: `#${t.no} · 파일 ${plan.files.length}개${split ? ` · 다른 변경과 섞인 파일 ${plan.setAside.length}개는 이 작업 변경만 커밋` : ''}`,
    });
    if (!pick) return;
    mode = pick.v;
  }
  if (mode === 'copy') return vscode.commands.executeCommand('svnwt.copyCommitCommand', t.id);
  if (mode === 'terminal') {
    const { scope, task } = service.resolveTask(t.id);
    const help = await service.commitHelp(scope, task);
    const term = vscode.window.createTerminal({ name: `svn commit #${t.no}`, cwd: scope.svnPath });
    term.show();
    term.sendText(help.cli, false);
    return undefined;
  }

  const setAsideText = split ? `\n\n커밋하는 동안 빼 두는 변경 (커밋 뒤에 되돌립니다):\n${plan.setAside.map((x) => `  ${x.path}: ${x.reason}`).join('\n')}` : '';
  if (mode === 'prepare') return prepareCommit(t);
  if (mode === 'prepareLegacy') {
    const begun = await withProgress(`#${t.no} 커밋 준비 중…`, () => service.beginCommit(t.id, { external: true }));
    await vscode.env.clipboard.writeText(fs.readFileSync(begun.messageFile, 'utf8').trim());
    refreshAll();
    watchExternalCommit(t);
    const warn = begun.otherNewDirs.length ? `\n다른 작업의 새 폴더는 체크 해제하세요: ${begun.otherNewDirs.join(', ')}` : '';
    vscode.window.showInformationMessage(
      `#${t.no} 커밋 준비 완료. TortoiseSVN 커밋 창에 이 작업 파일 ${plan.files.length}개만 체크돼 있고, 커밋 메시지는 클립보드에 있습니다.${warn}`,
      '커밋 준비 취소').then((a) => { if (a) vscode.commands.executeCommand('svnwt.cancelCommit', t.id); });
    return undefined;
  }
  if (mode === 'vscode') {
    const msg = fs.readFileSync(plan.messageFile, 'utf8').trim();
    const ok = await vscode.window.showInformationMessage(`#${t.no} "${t.title}" 작업을 SVN에 커밋할까요?`, {
      modal: true,
      detail: `커밋 메시지:\n${msg}\n\n파일 ${plan.files.length}개:\n${plan.files.map((f) => `  ${f}`).join('\n')}${setAsideText}`,
    }, '커밋');
    if (ok !== '커밋') return undefined;
    let res = null;
    let output = '';
    await withProgress(`#${t.no} SVN 커밋 중…`, async () => {
      await service.beginCommit(t.id);
      try {
        const r = await service.runSvnCommit(t.id);
        output = r.output;
      } finally {
        res = await service.endCommit(t.id);
      }
    });
    return afterCommit(t, res, output);
  }

  // TortoiseSVN: only this task's paths, message filled in, progress window closes by itself when OK
  const begun = await service.beginCommit(t.id);
  const pathFile = path.join(os.tmpdir(), `svnwt-${t.id}-paths.txt`);
  fs.writeFileSync(pathFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(begun.targets.join('\r\n'), 'utf16le')]));
  if (split) vscode.window.setStatusBarMessage(`$(sync~spin) #${t.no} 커밋 중: 다른 변경 파일 ${plan.setAside.length}개를 빼 두었습니다`, 15000);
  const { spawn } = require('child_process');
  const child = spawn(e.tortoiseProc, ['/command:commit', `/pathfile:${pathFile}`, '/deletepathfile', `/logmsgfile:${plan.messageFile}`, '/closeonend:1'],
    { detached: false, windowsHide: false });
  const finish = async () => {
    let res = null;
    try { res = await service.endCommit(t.id); } catch (err) { vscode.window.showErrorMessage(`${err.message}`); }
    await afterCommit(t, res, '');
  };
  child.on('exit', finish);
  child.on('error', (err) => { vscode.window.showErrorMessage(`TortoiseSVN 실행 실패: ${err.message}`); finish(); });
  return undefined;
}

// ------------------------------------------------------------------ external commit watcher
let watching = null; // { task, timer, item }

/** Poll until the prepared task shows up as committed (by a commit tool / TortoiseSVN), then restore everything. */
let staleNotified = null;
function watchExternalCommit(t) {
  stopWatching();
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  item.text = `$(sync~spin) #${t.no} 커밋 준비됨`;
  item.tooltip = `"${t.title}": TortoiseSVN 커밋 창에서 커밋하세요. 이 작업 파일만 체크돼 있습니다.\n리뷰 열기 · 커밋 준비 취소`;
  item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  item.command = { command: 'svnwt.preparedMenu', title: '커밋 준비됨', arguments: [t.id] };
  item.show();
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (!service.pendingCommits().some((m) => m.task === t.id)) { stopWatching(); refreshAll(); return; }
      if (await service.prepareIsStale(t.id)) {
        const tip = service.resolveTask(t.id).task;
        const k = `${t.id}:${tip.landed && tip.landed.commit}`;
        if (staleNotified !== k) {
          staleNotified = k;
          refreshAll();
          unlessStale(vscode.window.showWarningMessage(`#${t.no} 커밋 준비 뒤에 새 git 커밋이 생겼습니다. working copy는 아직 이전 내용입니다.`, '커밋 준비 갱신'), () => taskState.prepared(t))
            .then((a) => { if (a) vscode.commands.executeCommand('svnwt.refreshPrepare', t.id); });
        }
      }
      if (await service.commitDone(t.id)) {
        stopWatching();
        const res = await service.endCommit(t.id);
        await afterCommit(t, res, '');
      }
    } catch (e) { log(`watch commit: ${e.message}`); } finally { busy = false; }
  }, 3000);
  watching = { task: t.id, timer, item };
}

function stopWatching() {
  if (!watching) return;
  clearInterval(watching.timer);
  watching.item.dispose();
  watching = null;
}

/** After `t` was committed: tasks that waited for it (same lines) can now be rebased and landed. */
async function offerUnblocked(t) {
  let list = [];
  try { list = service.unblockedBy(t.id); } catch (_) { return; }
  if (!list.length) return;
  const names = list.map((x) => `#${x.no} "${x.title}"`).join(', ');
  const a = await unlessStale(vscode.window.showInformationMessage(`#${t.no} 커밋 완료. 이어서 할 수 있는 작업: ${names}`,
    list.length === 1 ? `#${list[0].no} rebase 후 changelist 만들기` : '리뷰 열기'), () => (list.length === 1 ? taskState.open(list[0]) : null));
  if (!a) return;
  if (list.length === 1) vscode.commands.executeCommand('svnwt.rebaseAndLand', list[0].id);
  else vscode.commands.executeCommand('svnwt.openReview', list[0].id);
}

/**
 * 커밋 준비: set every local change of the SVN working copy aside, put only this task (from git) on the clean
 * SVN BASE, wait for the commit (TortoiseSVN), then put everything back (watchExternalCommit -> endCommit).
 */
/** 커밋 준비 is on and the agent committed more: put the newest commits on the working copy. */
async function refreshPrepare(t) {
  if (!t) return undefined;
  let r;
  try {
    r = await withCancel(`#${t.no} 커밋 준비 갱신 중…`, (token) => service.refreshStashCommit(t.id, { token })).finally(refreshAll);
  } catch (e) {
    if (e.cancelled) { vscode.window.showInformationMessage(e.message); return undefined; }
    output.show(true);
    throw e;
  }
  if (r.committed) { vscode.window.showInformationMessage(`#${t.no}: 이미 SVN에 커밋됐습니다.`); return undefined; }
  if (!r.ok) return explainBlocked(t, r);
  try { await vscode.env.clipboard.writeText(fs.readFileSync(r.messageFile, 'utf8').trim()); } catch (_) { /* no message file */ }
  watchExternalCommit(t);
  vscode.window.showInformationMessage(`#${t.no} 커밋 준비를 새 커밋까지 갱신했습니다 (파일 ${r.files.length}개). TortoiseSVN 커밋 창이 열려 있으면 F5로 새로 고치세요.`);
  return undefined;
}

/**
 * 커밋 준비 / changelist could not put some files on the working copy: say why per file. A rebase is offered only
 * when it can help (needsRebase) and not again right after one, so the dialog cannot come back for ever.
 */
async function explainBlocked(t, r, { afterRebase = false, what = '커밋 준비' } = {}) {
  const list = (r.blocked || []).map((b) => `✗ ${b.path}${b.reason ? `: ${b.reason}` : ''}`).join('\n');
  log(`#${t.no} ${what} 불가${afterRebase ? ' (rebase 직후)' : ''}:\n${list}`);
  const canRebase = !!r.needsRebase && !afterRebase;
  const head = canRebase ? `#${t.no}: SVN에 새로 커밋된 내용과 같은 줄을 고쳤습니다.`
    : afterRebase ? `#${t.no}: rebase한 뒤에도 ${what}할 수 없습니다.`
      : `#${t.no}: working copy에 올릴 수 없는 파일이 있어 ${what}하지 않았습니다.`;
  const tail = canRebase ? 'working copy는 변경되지 않았습니다.'
    : `working copy는 변경되지 않았습니다. 위 문제를 해결한 뒤 다시 ${what}하세요.`;
  const again = `rebase 후 ${what}`;
  const a = await vscode.window.showWarningMessage(head, { modal: true, detail: `${list}\n\n${tail}` }, ...(canRebase ? [again] : []), '출력 보기');
  if (a === again && what === '로컬 반영') {
    const sr = await syncGuarded(t, { refresh: true }, `#${t.no} rebase 중…`);
    refreshAll();
    if (!sr) return undefined;
    if (!sr.ok) return resolveRebaseWithAgent(t, sr.conflicts);
    return localApply.applyLocal(service.resolveTask(t.id).task);
  }
  if (a === again) return vscode.commands.executeCommand('svnwt.rebaseAndLand', t.id);
  if (a === '출력 보기') output.show(true);
  return undefined;
}

/**
 * A flow refused with UNSAVED (it would rewrite files that have unsaved edits): offer to save them.
 * @returns {'saved'|'cancelled'|'none'} none = the edits are not in this window (the error is shown as it is)
 */
async function saveUnsavedFor(e) {
  const docs = unsaved.docsAt(e.paths);
  if (!docs.length) return 'none';
  const names = docs.map((d) => vscode.workspace.asRelativePath(d.uri, true));
  const a = await vscode.window.showWarningMessage('저장하지 않은 편집이 있어 진행하지 않았습니다.', {
    modal: true,
    detail: `${names.map((n) => `· ${n}`).join('\n')}\n\n저장하지 않고 계속하면 편집기에 변경 전 내용이 남아, 나중에 저장할 때 "The content of the file is newer" 오류가 납니다. 저장한 편집은 다른 로컬 변경처럼 빼 두었다가 되돌립니다.`,
  }, '저장하고 계속');
  if (!a) return 'cancelled';
  for (const d of docs) if (!(await d.save())) throw new Error(`${path.basename(d.uri.fsPath)}: 저장하지 못했습니다. 저장한 뒤 다시 하세요.`);
  return 'saved';
}

/**
 * service.syncTask for a command. Unsaved edits in the worktree block the rebase (it would rewrite those files under
 * the editor): offer to save and git-commit them first, then rebase. null = the user cancelled.
 */
async function syncGuarded(t, opts, title) {
  for (let round = 0; ; round++) {
    try { return await withProgress(title, () => service.syncTask(t.id, opts)); } catch (e) {
      if (e.code !== 'UNSAVED' || round > 0) throw e;
      const docs = unsaved.docsOf(t.id);
      if (!docs.length) throw e; // unsaved in another window: it has to be saved there
      const rels = docs.map((d) => path.relative(t.workPath, d.uri.fsPath).split(path.sep).join('/'));
      const a = await vscode.window.showWarningMessage(`#${t.no}: 저장하지 않은 편집이 있어 rebase하지 않았습니다.`, {
        modal: true,
        detail: `${rels.map((r) => `· ${r}`).join('\n')}\n\n저장하지 않고 rebase하면 편집기에 변경 전 내용이 남고, 그 상태로 저장하면 SVN에서 받은 변경이 지워집니다.`,
      }, '저장하고 git 커밋한 뒤 rebase');
      if (!a) return null;
      for (const d of docs) if (!(await d.save())) throw new Error(`${path.basename(d.uri.fsPath)}: 저장하지 못했습니다. 저장한 뒤 다시 하세요.`);
      const c = await service.commitTask(t.id, `${t.title}: 직접 수정`, { paths: rels });
      log(`#${t.no} rebase 전에 저장한 편집 git 커밋: ${c.committed ? c.sha.slice(0, 8) : c.message} (${rels.join(', ')})`);
    }
  }
}

/** Rebase conflict left in the worktree: the built-in agent resolves it and continues the rebase. */
const AGENT_REBASE_PROMPT = (files) => [
  '최신 SVN 기준으로 rebase 하다가 충돌이 났습니다. rebase 는 진행 중인 상태로 멈춰 있습니다.',
  `충돌 파일: ${files.join(', ')}`,
  '1. 각 파일의 충돌 표시(<<<<<<< ======= >>>>>>>)를 정리하세요. SVN 쪽(HEAD) 변경은 다른 사람이 커밋한 내용이니 살리고, 이 작업의 변경을 그 위에 다시 적용합니다.',
  '2. sync_svn 을 cont=true 로 호출해 rebase 를 이어가세요. 다음 커밋에서 또 충돌하면 같은 방법으로 반복합니다.',
  'git_commit 은 쓰지 마세요 (rebase 가 커밋합니다). 어느 쪽을 살려야 할지 판단하기 어려운 충돌은 sync_svn(abort=true) 로 되돌리고 이유를 알려 주세요.',
].join('\n');
async function resolveRebaseWithAgent(t, conflicts) {
  let files = conflicts;
  if (!files) {
    const info = await service.taskInfo(t.id, { checkSvn: false });
    if (info.worktree && (info.worktree.rebasing || info.worktree.merging)) files = await service.conflictFiles(t.id);
  }
  if (!files) {
    const r = await syncGuarded(t, { refresh: false }, `#${t.no} rebase 중…`);
    refreshAll();
    if (!r) return undefined;
    if (r.ok) { vscode.window.setStatusBarMessage(`#${t.no}: 충돌 없이 rebase했습니다`, 5000); return undefined; }
    files = r.conflicts;
  }
  return vscode.commands.executeCommand('svnwt.agent.instruct', t.id, AGENT_REBASE_PROMPT(files));
}

/**
 * The latest review asked for changes and nothing was committed since: committing to SVN now is most likely a slip,
 * so it takes one more answer. A commit after that review (or a later review) means it was dealt with.
 */
async function confirmUnansweredReview(t) {
  let latest;
  try { latest = service.listReviews(t.id).pop(); } catch (_) { return true; }
  if (!latest || latest.verdict !== 'request_changes') return true;
  if (latest.commit) {
    try { if ((await service.taskInfo(t.id, { checkSvn: false })).tip !== latest.commit) return true; } catch (_) { return true; }
  }
  const n = (latest.comments || []).length;
  const a = await vscode.window.showWarningMessage(
    `#${t.no} 최근 리뷰가 변경을 요청했고, 그 뒤에 커밋이 없습니다${n ? ` (코멘트 ${n}개)` : ''}. 그대로 커밋 준비할까요?`,
    { modal: true }, '커밋 준비');
  return a === '커밋 준비';
}

/** Names of the first files of a list, for one line of a message. */
const someFiles = (files, max = 3) => (files.length <= max ? files : [...files.slice(0, max), `외 ${files.length - max}개`]).map((f) => String(f).split('/').pop()).join(', ');

/**
 * 자동 반영 has the task on the working copy in its changelist, and 커밋 준비됨 comes by itself (src/core/live.js). This
 * is for a task that did not get it: files of it that another task has, the user changed locally, reverted or edited
 * in the working copy are asked about once and become the task's (the user's version goes to the 보관본 list); a task
 * behind the SVN base whose files changed there is rebased.
 */
async function prepareLive(t, { take = false } = {}) {
  const r = await withProgress(`#${t.no} 작업 파일 확인 중…`, () => liveUi.live.prepare(t.id, { take })).finally(refreshAll);
  if (r.done) return undefined; // found committed meanwhile: told like any commit
  if (!r.ok && r.reason === 'behind') {
    const a = await vscode.window.showWarningMessage(`#${t.no}: SVN에서 변경된 파일 ${r.files.length}개와 겹칩니다 (${someFiles(r.files)}).`,
      { modal: true, detail: '최신 SVN 기준으로 rebase합니다.' }, 'rebase');
    return a ? vscode.commands.executeCommand('svnwt.rebaseAndLand', t.id) : undefined;
  }
  if (!r.ok) {
    const lines = [];
    const byTask = new Map();
    for (const w of r.wait.filter((x) => !x.with.local)) { const k = `#${w.with.no}`; byTask.set(k, [...(byTask.get(k) || []), w.rel]); }
    for (const [k, files] of byTask) lines.push(`${k} 작업이 반영 중: ${someFiles(files, 5)}`);
    const mine = r.wait.filter((x) => x.with.local).map((x) => x.rel);
    if (mine.length) lines.push(`내 로컬 변경: ${someFiles(mine, 5)}`);
    if (r.edited.length) lines.push(`working copy에서 수정됨: ${someFiles(r.edited, 5)}`);
    if (r.held.length) lines.push(`${r.out ? '로컬에서 뺌' : '되돌림'}: ${someFiles(r.held, 5)}`);
    const n = r.wait.length + r.edited.length + r.held.length;
    if (take || !n) { vscode.window.showWarningMessage(`#${t.no}: 작업 파일을 working copy에 모두 반영하지 못했습니다.`, '로컬 반영 보기').then((a) => { if (a) liveUi.showBoard({ task: t.id }); }); return undefined; }
    const keep = mine.length || r.edited.length ? '\n내 변경은 보관본에 둡니다.' : '';
    const a = await vscode.window.showWarningMessage(`#${t.no}: working copy에 이 작업 내용이 아닌 파일 ${n}개가 있습니다.`,
      { modal: true, detail: `${lines.join('\n')}${keep}` }, '이 작업 파일로 반영', '로컬 반영 보기');
    if (a === '로컬 반영 보기') liveUi.showBoard({ task: t.id });
    return a === '이 작업 파일로 반영' ? prepareLive(t, { take: true }) : undefined;
  }
  vscode.window.setStatusBarMessage(`#${t.no} 커밋 준비됨: changelist ${r.changelist}, 파일 ${r.files.length}개`, 6000);
  return undefined;
}

/** A scope whose working copy a 로컬 반영 / 커밋 준비 that sets changes aside holds. */
const scopeHeld = (scopeId) => service.pendingCommits().some((m) => { try { return service.resolveTask(m.task).task.scopeId === scopeId; } catch (_) { return false; } });

async function prepareCommit(t, opts = {}) {
  if (!t) return undefined;
  // 자동 반영 has the tasks on the working copy: nothing to set aside
  if (t.status === 'active' && liveUi && liveUi.enabled() && !scopeHeld(t.scopeId)) return prepareLive(t);
  const local = localApply && localApply.stateOf(t);
  if (local && local.task === t.id && !local.ready) { vscode.window.showInformationMessage(`#${t.no} ${local.building ? '빌드 중' : '로컬에 반영하는 중'}입니다. 끝난 뒤 커밋 준비하세요.`); return undefined; }
  if (local && local.task === t.id) {
    const tip = (await service.taskInfo(t.id, { checkSvn: false })).tip;
    if (tip !== local.sha) {
      const a = await vscode.window.showWarningMessage(`#${t.no}: 로컬에 반영한 뒤 새 git 커밋이 생겼습니다 (반영된 것은 ${local.sha.slice(0, 8)}).`, { modal: true }, '새 커밋으로 다시 반영', '반영된 상태로 커밋 준비');
      if (!a) return undefined;
      if (a === '새 커밋으로 다시 반영') return localApply.applyLocal(t);
    }
    return localApply.prepare(t);
  }
  if (local) {
    const a = await vscode.window.showWarningMessage(`#${local.no} "${local.title}" 작업이 로컬에 반영돼 있습니다. 되돌리고 #${t.no} 작업을 커밋 준비할까요?`, { modal: true }, `#${local.no} 되돌리고 커밋 준비`);
    if (!a || !(await localApply.endLocal(service.resolveTask(local.task).task, { quiet: true }))) return undefined;
  }
  if (service.pendingCommits().some((m) => m.task === t.id && m.kind === 'stash' && m.phase === 'ready')) {
    if (await service.prepareIsStale(t.id)) return refreshPrepare(t);
    vscode.window.showInformationMessage(`#${t.no}: 이미 커밋 준비됨 상태입니다. TortoiseSVN으로 커밋하거나 커밋 준비를 취소하세요.`);
    return undefined;
  }
  const info = await service.taskInfo(t.id, { checkSvn: false });
  if (info.worktree && info.worktree.dirty.length) {
    const a = await vscode.window.showWarningMessage(`#${t.no}: worktree에 git 커밋되지 않은 변경 ${info.worktree.dirty.length}개가 있습니다. 같이 올릴까요?`, { modal: true }, '같이 올리기');
    if (!a) return undefined;
  }
  let r;
  try {
    r = await withCancel(`#${t.no} 커밋 준비 중…`, (token) => service.stashCommit(t.id, { token })).finally(refreshAll);
  } catch (e) {
    if (e.cancelled) { vscode.window.showInformationMessage(e.message); return undefined; }
    output.show(true);
    throw e;
  }
  if (!r.ok) return explainBlocked(t, r, opts);
  try { await vscode.env.clipboard.writeText(fs.readFileSync(r.messageFile, 'utf8').trim()); } catch (_) { /* no message file */ }
  watchExternalCommit(t);
  unlessStale(vscode.window.showInformationMessage(
    `#${t.no} 커밋 준비 완료. TortoiseSVN 커밋 창에 이 작업 파일 ${r.files.length}개만 있고, 커밋 메시지는 클립보드에 있습니다.` +
    (r.setAside ? ` 빼 둔 변경 ${r.setAside}개는 커밋 뒤에 되돌립니다.` : ''),
    '커밋 준비 취소'), () => taskState.prepared(t)).then((a) => { if (a) vscode.commands.executeCommand('svnwt.cancelCommit', t.id); });
  return undefined;
}

/** Archive a task the user already said yes to (no second question) and say how it went. */
async function archiveAndTell(t, { force = false } = {}) {
  const r = await withProgress(`#${t.no} 보관하는 중…`, () => housekeeping.archive(t, { force }));
  // a folder still in use is deleted later by itself: nothing for the user to do, so no warning for that alone
  const real = r.warnings.filter((w) => !(r.worktreeLeft && w.includes(r.worktreeLeft)));
  if (real.length) vscode.window.showWarningMessage(real.join('\n'));
  else vscode.window.setStatusBarMessage(`#${t.no} 보관했습니다.${r.worktreeLeft ? ' worktree 폴더는 쓰는 프로그램이 끝나면 지웁니다.' : ''}`, 6000);
  return r;
}

const ARCHIVE_KEEP = '커밋 기록, 리뷰, 에이전트 대화는 "보관된 작업"에 남습니다. worktree에 커밋되지 않은 변경이 있으면 커밋해서 같이 보관합니다.';

/**
 * Archive several tasks after one question (여러 작업 보관). What the single 작업 보관 asks per state is decided here
 * the safe way: a landed changelist and changes left out of a commit stay in the working copy.
 * @returns {Promise<boolean>} false: the user said no
 */
async function archiveMany(tasks) {
  const MAX = 15;
  const lines = tasks.slice(0, MAX).map((t) => `#${t.no} ${t.title} · ${stateLabel(t)}`);
  if (tasks.length > MAX) lines.push(`… 외 ${tasks.length - MAX}개`);
  const notes = [];
  if (tasks.some((t) => t.status === 'landed')) notes.push('커밋 대기 작업의 changelist 변경은 working copy에 그대로 둡니다.');
  if (tasks.some((t) => t.status === 'committed' && (t.leftovers || []).length)) notes.push('커밋에서 빠진 변경은 working copy에 그대로 둡니다.');
  notes.push(ARCHIVE_KEEP);
  const a = await vscode.window.showWarningMessage(`작업 ${tasks.length}개를 보관할까요? worktree 폴더와 브랜치를 지웁니다.`,
    { modal: true, detail: `${lines.join('\n')}\n\n${notes.join('\n')}` }, '보관');
  if (a !== '보관') return false;
  const done = [];
  const problems = [];
  let left = 0;
  await withProgress(`작업 ${tasks.length}개 보관하는 중…`, async (progress) => {
    for (const x of tasks) {
      progress.report({ message: `#${x.no}`, increment: 100 / tasks.length });
      try {
        const t = service.resolveTask(x.id).task;
        if (t.status === 'archived') continue;
        const r = await housekeeping.archive(t, { force: t.status !== 'committed' });
        done.push(t);
        if (r.worktreeLeft) left++;
        problems.push(...r.warnings.filter((w) => !(r.worktreeLeft && w.includes(r.worktreeLeft))).map((w) => `#${t.no}: ${w}`));
      } catch (e) { problems.push(`#${x.no} 보관 실패: ${e.message}`); }
    }
  });
  refreshAll();
  if (problems.length) vscode.window.showWarningMessage(problems.join('\n'));
  if (done.length) vscode.window.setStatusBarMessage(`$(archive) ${done.map((t) => `#${t.no}`).join(', ')} 보관했습니다.${left ? ' worktree 폴더는 쓰는 프로그램이 끝나면 지웁니다.' : ''}`, 6000);
  return true;
}

/** The task rows get checkboxes; the view's title bar swaps to 선택한 작업 보관 / 선택 취소. Esc in the tree ends it. */
function startSelect(list) {
  tree.select = new Set(list.filter((c) => c.task.status === 'committed').map((c) => c.task.id));
  vscode.commands.executeCommand('setContext', 'svnwt.selecting', true);
  syncSelectCount();
  tree.refresh();
}
function endSelect() {
  if (!tree || !tree.select) return;
  tree.select = null;
  vscode.commands.executeCommand('setContext', 'svnwt.selecting', false);
  syncSelectCount();
  tree.refresh();
}
// the line above the rows: the view's own header (description) is not drawn while it is the only view of the bar
function syncSelectCount() {
  if (taskView) taskView.message = tree && tree.select ? `보관할 작업 ${tree.select.size}개 선택` : undefined;
}

async function afterCommit(t, res, output) {
  if (res && res.kept && res.kept.length) {
    vscode.window.showWarningMessage(`빼 둔 변경 중 ${res.kept.length}개는 커밋된 내용과 겹쳐 되돌리지 않았습니다: ${res.kept.map((k) => k.path).join(', ')}`, '보관본 보기')
      .then((a) => { if (a && res.stash) showSaved(t.scopeId, res.stash); });
  }
  refreshAll();
  if (res && res.committed) offerUnblocked(t);
  if (res && res.committed) {
    const m = /Committed revision (\d+)/i.exec(output || '') || /revision (\d+)/i.exec(output || '');
    const left = (res.leftovers || []).length;
    if (left) {
      const a = await unlessStale(vscode.window.showInformationMessage(`#${t.no} "${t.title}" SVN 커밋 완료${m ? ` (r${m[1]})` : ''}. 커밋에서 빠진 변경 ${left}개가 changelist에 남아 있습니다.`, '남은 변경 버리기', '나중에'),
        (x) => (x === '남은 변경 버리기' ? taskState.committed(t) : null));
      if (a === '남은 변경 버리기') vscode.commands.executeCommand('svnwt.discardLeftovers', t.id);
      return;
    }
    // what else is still modified in the scope folder (set-aside edits put back, other changelists)
    const rest = await service.scopeChanges(service.resolveTask(t.id).scope.id).then((x) => x.changes.filter((c) => !c.locked && c.item !== 'unversioned').length).catch(() => 0);
    // svnwt.archiveAfterCommit = always: no question, the worktree goes with the commit
    if (await housekeeping.archiveIfAlways(t)) {
      vscode.window.setStatusBarMessage(`$(check) #${t.no} SVN 커밋 완료${m ? ` (r${m[1]})` : ''}, 작업을 보관했습니다.`, 8000);
      if (rest) {
        vscode.window.showInformationMessage(`#${t.no} "${t.title}" SVN 커밋 완료${m ? ` (r${m[1]})` : ''}, 작업을 보관했습니다. 프로젝트 폴더에 다른 로컬 변경 ${rest}개가 남아 있습니다.`, '다른 로컬 변경 정리…')
          .then((x) => { if (x) vscode.commands.executeCommand('svnwt.discardScopeChanges', t.id); });
      }
      return;
    }
    // 보관 first: what else is modified in the scope folder is the user's other work (put back after the commit),
    // not something this task left behind
    const a = await unlessStale(vscode.window.showInformationMessage(
      `#${t.no} "${t.title}" SVN 커밋 완료${m ? ` (r${m[1]})` : ''}. 작업을 보관할까요?${rest ? ` scope 폴더에 다른 로컬 변경 ${rest}개가 남아 있습니다.` : ''}`,
      '보관', '항상 보관', ...(rest ? ['다른 로컬 변경 정리…'] : ['나중에'])),
    (x) => (x === '보관' || x === '항상 보관' ? taskState.committed(t) : null));
    // the answer is the confirmation: no second "보관할까요?" (the command asks when it is run from the tree)
    if (a === '보관' || a === '항상 보관') await archiveAndTell(service.resolveTask(t.id).task);
    if (a === '항상 보관') await housekeeping.setAlways(); // after this one: the setting then archives the other committed tasks
    if (a === '다른 로컬 변경 정리…') vscode.commands.executeCommand('svnwt.discardScopeChanges', t.id);
  } else if (output) {
    vscode.window.showErrorMessage(`#${t.no} SVN 커밋 실패. 파일은 원래대로 되돌렸습니다.\n${output.slice(-600)}`);
  } else {
    vscode.window.setStatusBarMessage(`#${t.no} 커밋 준비를 취소했습니다. 파일은 원래대로 되돌렸습니다.`, 5000);
  }
}

const ctxApi = {
  get service() { return service; },
  openTaskFile,
};

// ------------------------------------------------------------------ agent extras
/** Stage 3 needs the proposed chat sessions API: turn it on in argv.json (backup kept). */
function registerAgentCommands(ctx) {
  ctx.subscriptions.push(vscode.commands.registerCommand('svnwt.locks', async () => {
    const locks = service.locks();
    const snaps = service.listScopes().filter((s) => s.lastSnapshot)
      .map((s) => `${s.id}: 마지막 SVN 기준 읽기 ${Math.round(s.lastSnapshot.totalMs / 1000)}초 (파일 ${s.lastSnapshot.files}개, svn status ${Math.round((s.lastSnapshot.svnStatusMs || 0) / 1000)}초, 해시 ${Math.round((s.lastSnapshot.hashFilesMs || 0) / 1000)}초)`);
    if (!locks.length) {
      vscode.window.showInformationMessage(`걸려 있는 잠금이 없습니다.${snaps.length ? '\n' + snaps.join('\n') : ''}`);
      return;
    }
    const pick = await vscode.window.showQuickPick(locks.map((l) => ({
      label: `${l.stale ? '$(warning) 남은 잠금' : '$(sync~spin) 진행 중'} · ${l.op}`,
      description: `${l.scope || '전체'} · ${store.fmtDuration(l.since)}째 · pid ${l.pid || '?'}${l.alive === false ? ' (종료됨)' : ''}`,
      detail: l.lockDir, l,
    })), { placeHolder: '해제할 잠금 선택' });
    if (!pick) return;
    let force = false;
    if (!pick.l.stale) {
      const a = await vscode.window.showWarningMessage(`아직 진행 중입니다: "${pick.l.op}" (pid ${pick.l.pid}). 강제로 해제하면 동시에 실행되어 결과가 꼬일 수 있습니다.`, { modal: true }, '강제 해제');
      if (a !== '강제 해제') return;
      force = true;
    }
    const r = service.releaseLock(pick.l.lockDir, { force });
    vscode.window.showInformationMessage(r.released ? '잠금을 해제했습니다.' : r.reason);
  }));

  ctx.subscriptions.push(vscode.commands.registerCommand('svnwt.agent.enableChatSessions', async () => {
    const argv = path.join(os.homedir(), '.vscode', 'argv.json');
    const id = ctx.extension.id;
    const ok = await vscode.window.showWarningMessage('Chat 세션 목록에 svnwt 작업을 표시할까요? (실험)', {
      modal: true,
      detail: `${argv}에 "enable-proposed-api": ["${id}"] 항목을 추가하고 svnwt.agent.chatSessions 설정을 켭니다. 기존 파일은 argv.json.svnwt-backup으로 백업합니다. VS Code를 모두 닫고 다시 실행해야 적용되며, VS Code 버전에 따라 동작하지 않을 수 있습니다.`,
    }, '켜기');
    if (ok !== '켜기') return;
    proposedApi.allowInArgv(id, argv);
    await vscode.workspace.getConfiguration('svnwt').update('agent.chatSessions', true, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage('적용하려면 VS Code를 모두 닫고 다시 실행하세요.', '파일 열기').then((a) => { if (a) vscode.window.showTextDocument(vscode.Uri.file(argv)); });
  }));

  // The button in the title bar of the Agents window (package.json menu agents/changes/actions/primary) needs the
  // same proposal, and nothing else: the tasks stay out of the chat sessions list.
  ctx.subscriptions.push(vscode.commands.registerCommand('svnwt.agent.enableAgentsButtons', async () => {
    const argv = proposedApi.argvFile();
    const id = ctx.extension.id;
    const where = '세션 폴더가 프로젝트의 working copy나 작업 worktree이면 Agents 창 제목 표시줄에 그 작업의 리뷰 열기 버튼이 보이고, 옆의 화살표에 로컬에 반영, 커밋 준비, 작업 목록이 있습니다.';
    if (agentsButtonsOn(ctx)) { vscode.window.showInformationMessage(`이미 켜져 있습니다. ${where}`); return; }
    if (!proposedApi.listedInArgv(id, argv)) {
      const ok = await vscode.window.showWarningMessage('Agents 창 제목 표시줄에 svnwt 버튼을 표시할까요? (실험)', {
        modal: true,
        detail: `${where}\n\n${argv}에 "enable-proposed-api": ["${id}"] 항목을 추가합니다. 기존 파일은 argv.json.svnwt-backup으로 백업합니다. VS Code를 모두 닫고 다시 실행해야 적용되며, VS Code 버전에 따라 동작하지 않을 수 있습니다.`,
      }, '켜기');
      if (ok !== '켜기') return;
      proposedApi.allowInArgv(id, argv);
    }
    vscode.window.showInformationMessage('적용하려면 VS Code를 모두 닫고 다시 실행하세요.', '파일 열기').then((a) => { if (a) vscode.window.showTextDocument(vscode.Uri.file(argv)); });
  }));
}

/**
 * true: VS Code lets this extension use the proposal the Agents window menus need. Without it VS Code empties the
 * extension's enabledApiProposals (seen through packageJSON) and skips those menus; the rest works as before.
 */
function agentsButtonsOn(ctx) {
  const list = (ctx.extension.packageJSON || {}).enabledApiProposals;
  return Array.isArray(list) && list.includes('chatSessionsProvider');
}

// ------------------------------------------------------------------ MCP
function registerMcp(ctx) {
  if (!vscode.lm || typeof vscode.lm.registerMcpServerDefinitionProvider !== 'function') {
    log('이 VS Code 버전은 MCP 서버 등록 API를 지원하지 않습니다 (1.101 이상 필요).');
    return;
  }
  const changed = new vscode.EventEmitter();
  ctx.subscriptions.push(changed);
  const serverJs = path.join(ctx.extensionPath, 'src', 'mcp', 'server.js');
  ctx.subscriptions.push(vscode.lm.registerMcpServerDefinitionProvider('svnwt', {
    onDidChangeMcpServerDefinitions: changed.event,
    provideMcpServerDefinitions: async () => {
      // Agents window: the workspace folders are those of the session shown at this moment, and the definition is
      // shared by every session. Without SVNWT_WORKSPACE the server uses its own working directory.
      const folders = agentsWindow.isAgentsWindow(vscode) ? [] : (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
      const where = folders.length ? { SVNWT_WORKSPACE: folders.join(';') } : {};
      const def = new vscode.McpStdioServerDefinition('SVN Worktree', setup.nodeRuntime(), [serverJs],
        Object.assign({ ELECTRON_RUN_AS_NODE: '1', SVNWT_CLIENT: 'vscode' }, where, setup.toolEnv()),
        ctx.extension.packageJSON.version);
      if (folders[0]) def.cwd = vscode.Uri.file(folders[0]);
      return [def];
    },
  }));
  mcpRegistered = true;
  ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('svnwt.gitPath') || e.affectsConfiguration('svnwt.svnPath')) {
      setup.applyToolEnv();
      service._tools = null;
      changed.fire();
      if (visualStudio) visualStudio.refresh(); // its entry carries the same paths
    }
    if (e.affectsConfiguration('svnwt.rulesInCopilotHome')) syncRules(ctx);
  }));
}

// ------------------------------------------------------------------ rules
let knownRules = null;
/**
 * Each scope's pre-commit hook and the rules it prints (core/commitHook.js). Also what gives a scope made by an older
 * version its hook: called a moment after activation. Files only; reads the project's instruction files.
 */
function syncCommitHooks() {
  try {
    for (const r of service.syncCommitRules()) {
      if (r.hook) log(`${r.scope}: 첫 커밋 때 규칙을 보여 주는 git hook 설치`);
      if (r.foreign) log(`${r.scope}: 다른 pre-commit hook이 있어 svnwt hook을 넣지 않음`);
    }
  } catch (e) { log(`commit hook: ${e.message}`); }
}
/** Rewrite the Copilot rules file and tell the user about rules an agent just added. */
function syncRules(ctx) {
  let list = [];
  try { list = service.listRules(); } catch (e) { log(`rules: ${e.message}`); return; }
  const r = setup.installRules(ctx);
  if (r.changed) log(`규칙 지침 파일 갱신 (${list.length}개): ${r.file}`);
  if (r.error) log(`규칙 지침 파일 쓰기 실패: ${r.error}`);
  const c = r.copilot || {};
  if (r.changed || c.changed) setTimeout(syncCommitHooks, 500); // what a stopped first commit prints follows the rules
  if (c.changed) log(c.removed ? `Copilot 홈 지침 파일 삭제 (svnwt 규칙 구간만 있었음): ${c.file}` : `Copilot 홈 지침 파일의 규칙 구간 갱신 (${list.length}개): ${c.file}`);
  if (c.error) log(`Copilot 홈 지침 파일 쓰기 실패: ${c.error}`);
  const ver = (x) => `${x.text}\n${x.updatedAt || ''}`;
  const ids = new Map(list.map((x) => [x.id, ver(x)]));
  if (knownRules) {
    // an agent rewrote a rule instead of adding a similar one (several merged into one: the others are gone)
    const changed = list.filter((x) => knownRules.has(x.id) && knownRules.get(x.id) !== ver(x) && x.updatedBy && x.updatedBy !== 'user' && Array.isArray(x.prev) && x.prev.length);
    for (const x of changed) {
      const n = x.prev.length;
      log(`규칙 수정 (${x.updatedBy}${n > 1 ? `, ${n}개 합침` : ''}): ${x.prev.map((p) => p.text).join(' / ')} → ${x.text}`);
      unlessStale(vscode.window.showInformationMessage(`${n > 1 ? `규칙 ${n}개 합침` : '규칙 수정됨'}: ${x.text}`, '규칙 보기', '수정 취소'),
        (a) => (a === '수정 취소' ? ruleGone(x) : null)).then((a) => {
        if (a === '규칙 보기') vscode.commands.executeCommand('svnwt.tasks.focus');
        if (a !== '수정 취소') return;
        const u = service.undoRule(x.id);
        if (knownRules) for (const p of u.restored) knownRules.set(p.id, ver(p)); // back, not new: no "새 규칙" toast
        log(`규칙 수정 취소: ${x.text}`);
        syncRules(ctx);
      }).catch((e) => log(`규칙 수정 취소 실패: ${e.message}`));
    }
    const added = list.filter((x) => !knownRules.has(x.id) && x.by !== 'user' && !x.restoredAt);
    for (const x of added) {
      log(`새 규칙 (${x.by}${x.taskNo ? `, #${x.taskNo}` : ''}): ${x.text}`);
      unlessStale(vscode.window.showInformationMessage(`새 규칙 저장됨${x.taskNo ? ` (#${x.taskNo})` : ''}: ${x.text}`, '규칙 보기', '저장 취소'),
        (a) => (a === '저장 취소' ? ruleGone(x) : null)).then((a) => {
        if (a === '규칙 보기') vscode.commands.executeCommand('svnwt.tasks.focus');
        if (a !== '저장 취소') return;
        service.removeRule(x.id);
        log(`규칙 저장 취소: ${x.text}`);
        syncRules(ctx);
      }).catch((e) => log(`규칙 저장 취소 실패: ${e.message}`));
    }
  }
  knownRules = ids;
  if (tree) tree.refresh();
}

/** Why "저장 취소" on a new-rule toast no longer applies: the rule was removed or edited since (null: it still does). */
function ruleGone(x) {
  const cur = service.listRules().find((r) => r.id === x.id);
  if (!cur) return '이미 삭제한 규칙입니다.';
  return cur.text === x.text ? null : '그 뒤에 수정한 규칙입니다.';
}

// ------------------------------------------------------------------ project instructions (.github/instructions)
const COPILOT_LOCATIONS = 'chat.instructionsFilesLocations';
const ADDED_KEY = 'svnwt.instructionsLocations';

/**
 * Copilot's own setting (chat.instructionsFilesLocations, user level) lists each scope's .github/instructions folder,
 * so plain Copilot chat loads them too. Only the entries svnwt added are changed.
 */
async function syncCopilotInstructions(ctx) {
  const want = [];
  for (const s of service.listScopes()) {
    try { const d = service.instructionsDir(s.id); if (d.dir) want.push(d.dir.replace(/\\/g, '/')); } catch (_) { /* scope gone */ }
  }
  const had = ctx.globalState.get(ADDED_KEY, []);
  const cfg = vscode.workspace.getConfiguration();
  const cur = Object.assign({}, cfg.inspect(COPILOT_LOCATIONS)?.globalValue || {});
  let changed = false;
  for (const p of had) if (!want.includes(p) && p in cur) { delete cur[p]; changed = true; }
  for (const p of want) if (cur[p] !== true) { cur[p] = true; changed = true; }
  if (changed) {
    try {
      await cfg.update(COPILOT_LOCATIONS, cur, vscode.ConfigurationTarget.Global);
      log(`Copilot 지침 위치 (${COPILOT_LOCATIONS}): ${want.join(', ') || '(없음)'}`);
    } catch (e) { log(`Copilot 지침 위치 설정 실패: ${e.message}`); }
  }
  await ctx.globalState.update(ADDED_KEY, want);
}

/** Pick the .github/instructions folder of a scope from the ones under its working copy (first = default). */
async function chooseInstructionsFolder(ctx, scopeId) {
  const scopes = service.listScopes();
  if (!scopes.length) { vscode.window.showInformationMessage('등록된 프로젝트가 없습니다.'); return undefined; }
  let s = scopeId ? service.resolveScope(scopeId) : scopes.length === 1 ? scopes[0] : null;
  if (!s) {
    const p = await vscode.window.showQuickPick(scopes.map((x) => ({ label: x.id, description: x.svnPath, s: x })), { placeHolder: '프로젝트 선택' });
    if (!p) return undefined;
    s = p.s;
  }
  const base = s.wcRoot || s.svnPath;
  const found = await withProgress(`${base} 아래에서 .github/instructions 찾는 중…`, async () => service.findInstructionDirs(s.id));
  const cur = service.instructionsDir(s.id);
  const count = (d) => { try { return fs.readdirSync(d).filter((x) => /\.md$/i.test(x)).length; } catch (_) { return 0; } };
  const items = [
    ...found.map((d, i) => ({
      label: `$(folder) ${path.relative(base, d) || '.'}`,
      description: `md ${count(d)}개${i === 0 ? ' · 자동일 때 사용' : ''}${cur.dir && cur.dir.toLowerCase() === d.toLowerCase() ? ' · 지금 사용 중' : ''}`,
      detail: d,
      dir: d,
    })),
    { label: '$(sync) 자동', description: `찾은 것 중 첫 번째${cur.auto && !cur.none ? ' · 지금 설정' : ''}`, dir: null },
    { label: '$(circle-slash) 사용 안 함', description: cur.none ? '지금 설정' : '', dir: '' },
  ];
  const pick = await vscode.window.showQuickPick(items, {
    title: `${s.id}: 프로젝트 지침 폴더 (${found.length}개 찾음)`,
    placeHolder: 'Copilot과 에이전트가 지킬 .github/instructions 폴더',
    matchOnDetail: true,
  });
  if (!pick) return undefined;
  const r = service.setInstructionsDir(s.id, pick.dir);
  await syncCopilotInstructions(ctx);
  if (tree) tree.refresh();
  vscode.window.showInformationMessage(r.dir ? `${s.id}: 프로젝트 지침 폴더 ${r.dir}${r.auto ? ' (자동)' : ''}` : `${s.id}: 프로젝트 지침 폴더를 쓰지 않습니다.`);
  return r;
}

/**
 * Another window (or this one) is about to rename a scope folder: stop svnwt's diff watches there and say what of
 * this window is still in it (workspace folders, terminals), so the user is told which window to close.
 */
async function onReleasing(dir) {
  if (gitFs) gitFs.release(dir);
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file' && isInside(f.uri.fsPath, dir)).map((f) => f.uri.fsPath);
  const terminals = [];
  for (const t of vscode.window.terminals) {
    const cwd = (t.shellIntegration && t.shellIntegration.cwd) || (t.creationOptions && t.creationOptions.cwd);
    const p = cwd && (typeof cwd === 'string' ? cwd : cwd.fsPath);
    if (!p || !isInside(p, dir)) continue;
    const pid = await Promise.race([Promise.resolve(t.processId).catch(() => null), new Promise((r) => setTimeout(() => r(null), 500))]);
    terminals.push({ name: t.name, pid: pid || null });
  }
  inUse.writeReply(dir, { folders, terminals });
}

// ------------------------------------------------------------------ activation
function watchEvents(ctx) {
  let timer = null;
  let lastMtime = 0;
  let lastRun = 0;
  // Every agent step, commit and lock fires an event, and a refresh re-reads every shown task (about 9 git
  // processes each): with an agent at work that kept the extension host (where Copilot runs too) at ~90 % of a
  // core. The first event of a quiet spell refreshes after 250 ms, then at most every 2 s while events keep coming.
  // These refreshes ask git only for what changed, and for the uncommitted worktree files (git status) at most
  // every few seconds; once the events stop, one more refresh reads those anew (what the agent's last step left).
  let settle = null;
  const run = async () => {
    timer = null;
    lastRun = Date.now();
    clearTimeout(settle);
    settle = setTimeout(() => { service.worktreeTouched(); refreshAll(); }, 6000);
    refreshAll();
    syncRules(ctx);
    service.harvestExamples().catch((e) => log(`리뷰 예시: ${e.message}`)); // committed tasks -> examples (once each)
    unsaved.warnStale();
    if (localApply) localApply.tick();
    if (liveUi) liveUi.tick();
    try { await autoAddWorktrees(ctx); } catch (e) { log(`autoAdd: ${e.message}`); }
  };
  const fire = () => {
    if (timer) return;
    timer = setTimeout(run, Math.max(250, lastRun + 2000 - Date.now()));
  };
  ctx.subscriptions.push({ dispose: () => { clearTimeout(timer); clearTimeout(settle); } });
  const file = store.eventsFile();
  store.ensureDir(path.dirname(file));
  // a scope folder about to be renamed (relocateScope): let go of it at once, not after the refresh's debounce
  let lastReleasing = 0;
  const releasing = () => {
    const ev = store.readJson(file, null);
    const dir = ev && ev.detail && ev.detail.releasing;
    if (!dir || ev.at === lastReleasing || Date.now() - ev.at > 60 * 1000) return;
    lastReleasing = ev.at;
    onReleasing(dir).catch((e) => log(`저장 위치 이동 준비: ${e.message}`));
  };
  try {
    const w = fs.watch(path.dirname(file), (ev, name) => { if (!name || name === path.basename(file)) { releasing(); fire(); } });
    ctx.subscriptions.push({ dispose: () => w.close() });
  } catch (e) { log(`fs.watch 실패, polling 사용: ${e.message}`); }
  const iv = setInterval(() => {
    try {
      const m = fs.statSync(file).mtimeMs;
      if (m !== lastMtime) { if (lastMtime) { releasing(); fire(); } lastMtime = m; }
    } catch (_) { /* no file yet */ }
  }, 5000);
  ctx.subscriptions.push({ dispose: () => clearInterval(iv) });

  // Files edited by hand in a worktree (diff editor, explorer, another program): nothing in svnwt changes, so no
  // event above. Re-read the tree and the reviews of those tasks so "커밋되지 않은 변경" and its git 커밋 button
  // show up. Only those reviews (and hidden ones when they are shown again): each review costs several git commands.
  let wtTimer = null;
  const dirtyTasks = new Set();
  const flush = () => {
    const ids = new Set(dirtyTasks);
    dirtyTasks.clear();
    if (ids.has('*')) service.worktreeTouched(); else for (const id of ids) service.worktreeTouched(id);
    if (tree) tree.refresh();
    ReviewPanel.refreshWhere((p) => {
      if (!ids.has('*') && !ids.has(p.taskId)) return false;
      if (p.panel.visible) return true;
      p.stale = true; // refreshed when it is shown
      return false;
    });
  };
  const later = (taskId) => { dirtyTasks.add(taskId); clearTimeout(wtTimer); wtTimer = setTimeout(flush, 400); };
  const touchedTask = (uris) => {
    for (const u of uris) {
      if (!u || u.scheme !== 'file') continue;
      try { const f = service.findByPath(u.fsPath); if (f.location === 'worktree') later(f.task.id); } catch (_) { /* not ours */ }
    }
  };
  let lastFocus = 0;
  ctx.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => touchedTask([doc.uri])),
    vscode.workspace.onDidCreateFiles((e) => touchedTask(e.files)),
    vscode.workspace.onDidDeleteFiles((e) => touchedTask(e.files)),
    vscode.workspace.onDidRenameFiles((e) => touchedTask(e.files.flatMap((f) => [f.oldUri, f.newUri]))),
    vscode.window.onDidChangeWindowState((w) => { // back from another program (Visual Studio …) that may have edited a worktree
      if (!w.focused) return;
      unsaved.warnStale(); // a few stat calls
      if (Date.now() - lastFocus < 30000) return;
      lastFocus = Date.now();
      later('*');
    }),
    { dispose: () => clearTimeout(wtTimer) },
  );

  // SVN itself is checked in the background by svnWatch (src/ext/svnWatch.js).
}

function statusBar(ctx) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  ctx.subscriptions.push(item);
  const update = () => {
    const ed = vscode.window.activeTextEditor;
    let hit = null;
    try { if (ed && ed.document.uri.scheme === 'file') hit = service.findByPath(ed.document.uri.fsPath); } catch (_) { /* ignore */ }
    if (hit && hit.task) {
      item.text = `$(git-branch) svnwt #${hit.task.no}`;
      item.tooltip = `${hit.task.title}: 리뷰 열기`;
      item.command = { command: 'svnwt.openReview', title: '리뷰', arguments: [hit.task.id] };
      item.backgroundColor = undefined;
      item.show();
    } else if (hit && hit.scope && hit.location === 'svn') {
      item.text = '$(warning) SVN 원본';
      item.tooltip = `working copy 원본 파일입니다 (프로젝트 ${hit.scope.id}). worktree에서 고치세요.`;
      item.command = 'svnwt.createTask';
      item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      item.show();
    } else item.hide();
  };
  ctx.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(update));
  update();
}

/** The Agents window shows no task tree: say once where the task list is (only when there is something to list). */
function agentsWindowHint(ctx) {
  const KEY = 'svnwt.agentsWindowHint';
  const BUTTONS_KEY = 'svnwt.agentsButtonsOffer';
  if (!agentsWindow.isAgentsWindow(vscode)) return;
  let any = false;
  try { any = service.listScopes().length > 0; } catch (_) { /* unreadable */ }
  if (!any) return;
  if (!ctx.globalState.get(KEY)) {
    ctx.globalState.update(KEY, true);
    vscode.window.showInformationMessage('Agents 창에는 작업 트리가 없습니다. 작업 목록은 Ctrl+Alt+W로 엽니다.', '작업 목록 열기')
      .then((a) => { if (a) vscode.commands.executeCommand('svnwt.showTasks'); }, () => {});
    return; // one notification per start: the buttons are offered the next time
  }
  // The title bar button needs proposed API (argv.json, VS Code restart): asked once, also of those who
  // already use the Agents window with an older version. Later: the last row of the task list.
  if (ctx.globalState.get(BUTTONS_KEY) || agentsButtonsOn(ctx) || proposedApi.listedInArgv(ctx.extension.id)) return;
  ctx.globalState.update(BUTTONS_KEY, true);
  vscode.window.showInformationMessage('Agents 창 제목 표시줄에 리뷰 열기, 로컬에 반영, 커밋 준비 버튼을 표시할 수 있습니다 (실험, VS Code 다시 시작 필요).', '설정하기')
    .then((a) => { if (a) vscode.commands.executeCommand('svnwt.agent.enableAgentsButtons'); }, () => {});
}

/**
 * No scope yet and the window shows a folder of an SVN working copy: offer to register it, once per folder.
 * (.svn lookup only, no svn process.) The welcome view of the task tree keeps the same action.
 */
function offerScope(ctx) {
  const KEY = 'svnwt.scopeOfferDeclined';
  if (agentsWindow.isAgentsWindow(vscode)) return;
  try { if (service.listScopes().length) return; } catch (_) { return; }
  const declined = ctx.globalState.get(KEY, []);
  const folder = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath)
    .find((p) => !declined.includes(p.toLowerCase()) && svnWcOf(p));
  if (!folder) return;
  vscode.window.showInformationMessage(`SVN working copy "${path.basename(folder)}" 폴더를 프로젝트로 등록할까요? 등록하면 작업마다 worktree를 따로 만들어 고칩니다.`, '등록', '다른 폴더 선택…', '다시 묻지 않음')
    .then((a) => {
      if (a === '등록') return vscode.commands.executeCommand('svnwt.initScope', vscode.Uri.file(folder));
      if (a === '다른 폴더 선택…') return vscode.commands.executeCommand('svnwt.initScope');
      if (a === '다시 묻지 않음') return ctx.globalState.update(KEY, [...declined, folder.toLowerCase()]);
      return undefined;
    }, () => {});
}

/** Settings written by older versions -> current names (upgrade without user action). */
async function migrateSettings() {
  const cfg = vscode.workspace.getConfiguration('svnwt');
  const i = cfg.inspect('commitTool') || {};
  // user settings only: workspace settings may live inside the SVN working copy (.vscode/settings.json)
  // and must not be modified; the old value there is still understood by the code.
  const targets = [['globalValue', vscode.ConfigurationTarget.Global]];
  for (const [k, target] of targets) {
    if (i[k] === 'external') {
      try { await cfg.update('commitTool', 'prepare', target); log(`설정 svnwt.commitTool: external -> prepare (${k})`); } catch (e) { log(`설정 변환 실패: ${e.message}`); }
    }
  }
}

async function activate(ctx) {
  extCtx = ctx;
  output = createCappedOutput(vscode, 'SVN Worktree');
  ctx.subscriptions.push(output);
  require('./oldId').removeOldId({ vscode, ctx, log }).catch((e) => log(`이전 ID: ${e.message}`)); // before the commands are registered
  setup.applyToolEnv();
  migrateSettings().catch((e) => log(`migrate: ${e.message}`));
  migrateNavKeys();
  service = new Service();
  service.onLog = log;
  proc.setLogger(log);
  taskState = createTaskStates(service);
  syncWelcome();
  // review tabs kept over a window reload (and the extension host restart of a window that becomes a workspace)
  ctx.subscriptions.push(vscode.window.registerWebviewPanelSerializer('svnwt.review', {
    async deserializeWebviewPanel(panel, state) {
      const id = state && state.task;
      let known = false;
      try { known = !!(id && service.resolveTask(id)); } catch (_) { /* task gone */ }
      if (!known) { panel.dispose(); return; }
      ReviewPanel.revive(ctxApi, panel, id);
    },
  }));

  tree = new TaskTree(service);
  tree.instructionFiles = () => {
    const roots = (vscode.workspace.workspaceFolders || []).filter((f) => !/^\[svnwt\]/.test(f.name)).map((f) => ({ path: f.uri.fsPath, label: `작업 영역 ${f.name}` }));
    const worktrees = [];
    for (const s of service.listScopes()) {
      roots.push({ path: s.svnPath, label: `SVN ${s.id}` });
      if (s.wcRoot && s.wcRoot !== s.svnPath) roots.push({ path: s.wcRoot, label: `SVN ${path.basename(s.wcRoot)}` });
      for (const t of service.listTasks({ scope: s.id }).filter((x) => x.status === 'active')) worktrees.push({ path: t.workPath, svnPath: s.svnPath, label: `#${t.no}` });
    }
    return setup.instructionFiles(ctx, { roots, worktrees });
  };
  syncRules(ctx);
  setTimeout(() => syncCopilotInstructions(ctx).catch((e) => log(`지침 위치: ${e.message}`)).then(syncCommitHooks), 3000); // finds the folder once per scope
  // checkboxes only while "여러 작업 보관" is on: a checked task row must not check its file rows
  taskView = vscode.window.createTreeView('svnwt.tasks', { treeDataProvider: tree, showCollapseAll: true, manageCheckboxStateManually: true });
  ctx.subscriptions.push(taskView);
  ctx.subscriptions.push(taskView.onDidChangeCheckboxState((e) => {
    if (!tree.select) return;
    for (const [node, state] of e.items) {
      if (!node || node.kind !== 'task') continue;
      if (state === vscode.TreeItemCheckboxState.Checked) tree.select.add(node.task.id);
      else tree.select.delete(node.task.id);
    }
    syncSelectCount();
  }));
  ctx.subscriptions.push(taskView.onDidChangeSelection((e) => { if (e.selection.length) treeTaskId = taskIdOf(e.selection[0]); }));
  gitFs = new GitFs(service);
  ctx.subscriptions.push(gitFs, vscode.workspace.registerFileSystemProvider(SCHEME, gitFs, { isReadonly: true, isCaseSensitive: true }));
  try { require('./codeNav').createCodeNav({ vscode, service, isInside, log }).start(ctx); } catch (e) { log(`코드 탐색: ${e.message}`); } // F12, Shift+F12, colours in diffs
  visualStudio = createVisualStudio({ vscode, service, log, pickTask, entry: () => setup.visualStudioEntry(ctx) });
  registerCommands(ctx);
  registerMcp(ctx);
  unsaved.track(ctx, service, log);
  watchEvents(ctx);
  housekeeping = createHousekeeping({
    vscode, service, isInside, log, withSteps, removeFromWorkspace, nextFolderChange,
    refreshAll: () => { refreshAll(); ReviewPanel.refreshAll(); },
  });
  if (!process.env.SVNWT_NO_HOUSEKEEPING) housekeeping.start(ctx);
  // a commit made straight from TortoiseSVN, noticed in the background: the same "커밋 완료" question as after 커밋 준비
  const onCommitted = (c) => {
    try { const t = service.resolveTask(c.id).task; afterCommit(t, { committed: true, leftovers: t.leftovers || [] }, '').catch((e) => log(`커밋 완료 알림: ${e.message}`)); } catch (e) { log(`커밋 완료 알림: ${e.message}`); }
  };
  svnWatch = createSvnWatch({ vscode, service, refreshAll, log, onCommitted });
  if (!process.env.SVNWT_NO_SVN_WATCH) svnWatch.start(ctx);
  localApply = createLocalApply({ vscode, service, refreshAll, log, output, withCancel, withSteps, afterCommit, startCommitWatch: watchExternalCommit, explainBlocked, attachToChat, saveUnsavedFor, unlessStale, taskState, liveFirst: (t) => (liveUi ? liveUi.applyFirst(t) : false) });
  localApply.start(ctx);
  liveUi = createLiveUi({
    vscode, service, live: createLive(service), refreshAll, log, output, withCancel, unlessStale, onCommitted,
    // a cell of the 로컬 반영 screen: the task's diff of that file (false: the task has not committed it yet)
    openTaskFile: async (taskId, rel) => { const f = (await diffRange(taskId)).files.find((x) => x.path === rel); if (f) await openFileDiff(taskId, f); return !!f; },
    sessionTask, // the Agents window: 로컬 반영 보기 of the session's task opens that task's scope
  });
  liveUi.start(ctx);
  saved = createSaved({ vscode, service, refreshAll, log, saveUnsavedFor });
  saved.start(ctx);
  tree.saved = saved;
  selfUpdate = createSelfUpdate({ vscode, ctx, log });
  selfUpdate.start();
  memoryGuard = createMemoryGuard({ vscode, log });
  if (!process.env.SVNWT_NO_MEMORY_GUARD) memoryGuard.start(ctx);
  statusBar(ctx);
  // 0.5.15 passed requests between windows through files in <home>/windows (removed): take what it left away
  try {
    const dir = path.join(store.appHome(), 'windows');
    for (const n of fs.readdirSync(dir)) if (/^(\d+|req\.\d+\..+|ack\..+)\.json(\.tmp)?$/.test(n)) fs.rmSync(path.join(dir, n), { force: true });
    fs.rmdirSync(dir);
  } catch (_) { /* never was there, or holds something else */ }

  checkEnvironment(false).then(async () => {
    // a split commit interrupted by a crash: put the set-aside changes back
    try {
      // prepared external commit (the commit dialog may still be open): keep watching instead of undoing
      for (const m of service.pendingCommits().filter((x) => x.external)) {
        try {
          const t = service.resolveTask(m.task).task;
          // still being set up by another VS Code window (or one that is reloading after this one): not ours to undo
          const othersAtWork = m.phase !== 'ready' && m.pid && m.pid !== process.pid && store.pidAlive(m.pid);
          if (othersAtWork) { log(`#${t.no}: 다른 창(pid ${m.pid})이 ${m.kind === 'test' ? '로컬 반영' : '커밋 준비'} 중이라 되돌리지 않음`); continue; }
          if (m.kind === 'test') {
            if (m.phase !== 'ready') {
              const r = await service.endCommit(t.id);
              const left = r.kept && r.kept.length && r.stash;
              vscode.window.showInformationMessage(`중간에 멈춘 #${t.no} 로컬 반영과 빼 둔 변경 ${r.restored}개를 되돌렸습니다.${left ? ` 되돌리지 못한 파일 ${r.kept.length}개는 보관본에 있습니다.` : ''}`, ...(left ? ['보관본 보기'] : []))
                .then((a) => { if (a) showSaved(t.scopeId, r.stash); });
            }
            continue;
          }
          if (m.kind === 'stash' && m.phase !== 'ready') {
            // VS Code stopped in the middle of "커밋 준비": put everything back
            const r = await service.endCommit(t.id);
            const left = r.kept && r.kept.length && r.stash;
            vscode.window.showInformationMessage(`중간에 멈춘 #${t.no} 커밋 준비와 빼 둔 변경 ${r.restored}개를 되돌렸습니다.${left ? ` 되돌리지 못한 파일 ${r.kept.length}개는 보관본에 있습니다.` : ''}`, ...(left ? ['보관본 보기'] : []))
              .then((a) => { if (a) showSaved(t.scopeId, r.stash); });
          } else watchExternalCommit(t);
        } catch (e) { log(`resume commit: ${e.message}`); }
      }
      const rec = await service.recoverCommits();
      for (const r of rec) {
        if (r.error) vscode.window.showErrorMessage(`중단된 커밋 복구 실패 (${r.task}): ${r.error}`);
        else vscode.window.showInformationMessage(`중단된 커밋(${r.task})에서 빼 둔 변경 파일 ${r.restored}개를 되돌렸습니다.${r.committed ? ' 커밋은 완료됐습니다.' : ''}`);
      }
    } catch (e) { log(`recover: ${e.message}`); }
    refreshAll();
  }, (e) => log(e.message));
  try { setup.deployServer(ctx); } catch (e) { log(`server deploy: ${e.message}`); }
  if (!process.env.SVNWT_NO_VISUAL_STUDIO) visualStudio.start(ctx);
  if (!process.env.SVNWT_NO_HOUSEKEEPING) offerScope(ctx);
  if (vscode.workspace.getConfiguration('svnwt').get('installCopilotInstructions')) {
    const r = setup.installInstructions(ctx);
    if (r.changed) log(`Copilot 지침 설치: ${r.file}`);
    if (r.error) log(`Copilot 지침 설치 실패: ${r.error}`);
    for (const a of setup.installAgents(ctx)) {
      if (a.changed) log(`커스텀 에이전트 설치: ${a.file}`);
      if (a.error) log(`커스텀 에이전트 설치 실패: ${a.error}`);
    }
  }

  // svnwt agent: background runs, @svnwt chat participant, optional chat sessions list
  const agentReady = setupAgent(ctx, {
    service, log, refreshAll,
    addToWorkspace: (t, then) => addToWorkspaceThen(t, then),
    pickTask,
    pickScopeFor: async () => {
      const scopes = service.listScopes();
      if (!scopes.length) return null;
      try { return await pickScope(); } catch (_) { return null; }
    },
    openReview: (id) => ReviewPanel.show(ctxApi, id),
    reviewShowing: (id) => ReviewPanel.isShowing(id),
    asksBackground,
    startTaskInChat,
    // "채팅에서 이어가기": the task named in the input of the chat on screen, left for the user to finish
    continueInChat: (t) => attachToChat(taskRequestText(t, '')),
  }).then((a) => { agent = a; return a; }, (e) => { log(`agent: ${e && e.stack}`); return null; });
  registerAgentCommands(ctx);
  agentsWindowHint(ctx);
  // Agents window: takes what an editor window puts into the chat's input (src/ext/windowRelay.js)
  windowRelay.start(ctx, {
    vscode, log,
    deliver: (r) => chatAttach.attachToChat(vscode, r.text, { files: r.files.map((f) => (f.range ? { uri: vscode.Uri.file(f.path), range: f.range } : vscode.Uri.file(f.path))), log }),
  });
  // Agents window: its workspace folders are those of the shown session, so they change with the session
  ctx.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => syncSessionTask()));
  syncSessionTask();
  resumeAfterRestart(ctx, agentReady).catch((e) => log(`이어서 진행: ${e.message}`));

  log(`활성화됨 (MCP: ${path.join(ctx.extensionPath, 'src', 'mcp', 'server.js')})`);
  return { service, tree, mcpRegistered, agentReady };
}

function deactivate() {}

module.exports = { activate, deactivate };
