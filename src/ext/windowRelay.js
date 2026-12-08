'use strict';
/**
 * A request about a task, sent from an editor window into the Agents window's session of that task.
 *
 * Someone who works with an agent in the Agents window and looks at the diff in an editor window wants the question
 * asked there (Alt+Q …) to continue that conversation, not to start a chat in the editor window. The two windows are
 * different processes: the Agents window announces itself and takes requests through files in the svnwt home
 * (src/core/windows.js).
 * - where it goes: the Agents window whose shown session is this task's (relayWindow), as long as the user was in
 *   that window after the last request svnwt put into this window's chat. The input box names the place and has a
 *   button to switch (extension.js askRequestText); the choice holds until the other place is used again.
 * - a request that window does not take within a few seconds is sent in this window as before.
 * - after sending, the Agents window is brought to the front with the editor window's own command.
 * `vscode` is passed in (test/window-relay.js).
 */
const fs = require('fs');
const windows = require('../core/windows');
const agentsWindow = require('./agentsWindow');

/** Editor window: "Open Agents Window". With the window open it only brings it to the front (checked with 1.148). */
const OPEN_AGENTS_CMD = 'workbench.action.openAgentsWindow';

/** When the user was last in that window; now, while it has the focus. */
const lastUsed = (w) => (w.focused ? Infinity : w.activeAt || 0);

/**
 * The Agents window that shows the session of `task`: its folder is the task's worktree, or the scope's working copy
 * while this is the scope's one open task (agentsWindow.sessionTarget). A session that may be about another task
 * (several open tasks, another folder) does not count: the request would land in the wrong conversation.
 * @param {Array<{pid:number, kind:string, folders:string[], focused:boolean, activeAt:number}>} wins windows.list()
 * @returns {object|null} the most recently used one
 */
function relayWindow(service, wins, task) {
  if (!task) return null;
  const agents = (wins || []).filter((w) => w && w.kind === 'agents' && w.pid !== process.pid).sort((a, b) => lastUsed(b) - lastUsed(a));
  for (const w of agents) {
    let t;
    try { t = agentsWindow.sessionTarget(service, w.folders || []); } catch (_) { continue; }
    if (t.kind === 'task' && t.task.id === task.id) return w;
  }
  return null;
}

// When svnwt last put a task request into this window's own chat. An Agents window used after that is where the
// user works now.
let hereAt = 0;
function usedHere(now = Date.now()) { hereAt = now; }
/** The user picked the Agents window in the input box: it stays the place until this window's chat is used again. */
function usedThere() { hereAt = 0; }

/**
 * @returns {{win:object, preferred:boolean}|null} null: no Agents window shows this task's session (or this is the
 *   Agents window). preferred: the request goes there unless the user says otherwise
 */
function find(vscode, service, task) {
  if (!task || agentsWindow.isAgentsWindow(vscode)) return null;
  let win = null;
  try { win = relayWindow(service, windows.list(), task); } catch (_) { return null; }
  return win ? { win, preferred: lastUsed(win) > hereAt } : null;
}

/**
 * Hand the request to that window and wait until it is in the session.
 * @returns {Promise<boolean>} false: the window did not take it (closed, busy, another session by now)
 */
async function send(vscode, win, { task, prompt, prefill = false }, { log = () => {}, wait } = {}) {
  let r = null;
  try { r = await windows.waitAck(win.pid, windows.post(win.pid, { taskId: task.id, prompt, prefill }), wait); } catch (e) { log(`Agents 창에 요청 전달 실패: ${e.message}`); return false; }
  if (!r || !r.ok) { log(`Agents 창이 요청을 받지 않아 이 창에서 보냅니다${r && r.error ? ` (${r.error})` : ''}`); return false; }
  await reveal(vscode, log);
  return true;
}

/** Bring the Agents window to the front. Windows lets only the foreground program do that: this window asks for it. */
async function reveal(vscode, log = () => {}) {
  try {
    if (!(await vscode.commands.getCommands(true)).includes(OPEN_AGENTS_CMD)) return false;
    await vscode.commands.executeCommand(OPEN_AGENTS_CMD, { source: 'svnwt' });
    return true;
  } catch (e) { log(`Agents 창을 앞으로 가져오지 못했습니다: ${e.message}`); return false; }
}

/**
 * Agents window: announce this window and deliver the requests left for it.
 * @param {(req:{taskId:string, prompt:string, prefill:boolean}) => Promise<boolean>|boolean} deliver false: not into
 *   the shown session (it is another task's by now); the sender then keeps the request in its own window
 */
function start(ctx, { vscode, log = () => {}, deliver }) {
  if (!agentsWindow.isAgentsWindow(vscode)) return;
  const KEY = 'svnwt.window.activeAt'; // survives a restart of the extension host while the window is in the back
  let focused = !!vscode.window.state.focused;
  let activeAt = focused ? Date.now() : Number(ctx.workspaceState.get(KEY)) || 0;
  const folders = () => (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  const announce = () => windows.announce({ kind: 'agents', folders: folders(), focused, activeAt });
  const drain = async () => {
    for (const r of windows.take()) { // each request is handed out once, whoever calls
      let res;
      try { res = { ok: !!(await deliver(r)) }; } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
      windows.ack(r.id, res);
    }
  };
  const run = () => drain().catch((e) => log(`창 사이 요청: ${e.message}`));
  announce();
  ctx.subscriptions.push(
    vscode.window.onDidChangeWindowState((w) => {
      if (!!w.focused === focused) return;
      focused = !!w.focused;
      activeAt = Date.now(); // gaining and losing the focus both: the user was here until now
      ctx.workspaceState.update(KEY, activeAt);
      announce();
      if (focused) run();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => announce()), // another session shown: other folders
    { dispose: () => windows.withdraw() },
  );
  try {
    const mine = `req.${process.pid}.`;
    const w = fs.watch(windows.dir(), { persistent: false }, (_ev, name) => { if (!name || String(name).startsWith(mine)) run(); });
    ctx.subscriptions.push({ dispose: () => w.close() });
  } catch (e) { log(`창 사이 요청을 받을 수 없습니다: ${e.message}`); }
  run();
}

module.exports = { OPEN_AGENTS_CMD, relayWindow, find, send, reveal, start, usedHere, usedThere };
