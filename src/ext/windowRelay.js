'use strict';
/**
 * What an editor window puts into a chat's input, put into the Agents window's input instead.
 *
 * Someone who works with an agent in the Agents window reads the diff in an editor window: the review, the side by
 * side diff and the task tree are there. The lines selected there (Alt+A), a question about them (Alt+Q) and the
 * other things svnwt hands to the chat belong to the request being written to that agent, not to the editor window's
 * own chat. The two windows are different processes: the Agents window announces itself and takes what is left for it
 * through files in the svnwt home (src/core/windows.js).
 * - where it goes: the open Agents window, the one used last when there are several (agentsWindowOf). No Agents
 *   window, or setting svnwt.chatInAgentsWindow off: this window's chat, as before.
 * - it goes into the input of the session that window shows and is not sent. svnwt does not open, pick or remember a
 *   session: which session is on screen there is the user's business.
 * - what that window does not take within a few seconds goes into this window's chat.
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
 * @param {Array<{pid:number, kind:string, focused:boolean, activeAt:number}>} wins windows.list()
 * @returns {object|null} the Agents window used last (never this window)
 */
function agentsWindowOf(wins) {
  return (wins || []).filter((w) => w && w.kind === 'agents' && w.pid !== process.pid).sort((a, b) => lastUsed(b) - lastUsed(a))[0] || null;
}

/** @returns {object|null} the Agents window that takes this window's chat input; null: this window's own chat */
function find(vscode) {
  if (agentsWindow.isAgentsWindow(vscode)) return null;
  try {
    if (vscode.workspace.getConfiguration('svnwt').get('chatInAgentsWindow') === false) return null;
    return agentsWindowOf(windows.list());
  } catch (_) { return null; }
}

/** Files as they cross to the other process: a path, and the lines in the chat command's own form (chatAttach.chatFile). */
function plainFiles(files) {
  const out = [];
  for (const f of files || []) {
    const uri = f && f.uri ? f.uri : f;
    if (!uri || uri.scheme !== 'file' || !uri.fsPath) continue;
    out.push(f.uri && f.range ? { path: uri.fsPath, range: f.range } : { path: uri.fsPath });
  }
  return out;
}

/**
 * Hand `text` and `files` to that window and wait until they are in its input.
 * `reveal`: bring that window to the front afterwards (the user goes on writing there).
 * @returns {Promise<boolean>} false: the window did not take it (closed, busy)
 */
async function send(vscode, win, { text = '', files = [] }, { log = () => {}, wait, reveal: front = true } = {}) {
  let r = null;
  try { r = await windows.waitAck(win.pid, windows.post(win.pid, { text, files: plainFiles(files) }), wait); } catch (e) { log(`Agents 창에 전달 실패: ${e.message}`); return false; }
  if (!r || !r.ok) { log(`Agents 창이 받지 않아 이 창의 채팅에 넣습니다${r && r.error ? ` (${r.error})` : ''}`); return false; }
  if (front) await reveal(vscode, log);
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
 * Agents window: announce this window and put what is left for it into the input of the shown session.
 * @param {(req:{text:string, files:Array<{path:string, range?:object}>}) => Promise<boolean>|boolean} deliver false:
 *   it could not be put there; the sender then keeps it in its own window
 */
function start(ctx, { vscode, log = () => {}, deliver }) {
  if (!agentsWindow.isAgentsWindow(vscode)) return;
  const KEY = 'svnwt.window.activeAt'; // survives a restart of the extension host while the window is in the back
  let focused = !!vscode.window.state.focused;
  let activeAt = focused ? Date.now() : Number(ctx.workspaceState.get(KEY)) || 0;
  const announce = () => windows.announce({ kind: 'agents', focused, activeAt });
  const drain = async () => {
    for (const r of windows.take()) { // each request is handed out once, whoever calls
      let res;
      try { res = { ok: !!(await deliver({ text: String(r.text || ''), files: Array.isArray(r.files) ? r.files : [] })) }; } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
      windows.ack(r.id, res);
    }
  };
  const run = () => drain().catch((e) => log(`창 사이 전달: ${e.message}`));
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
    { dispose: () => windows.withdraw() },
  );
  try {
    const mine = `req.${process.pid}.`;
    const w = fs.watch(windows.dir(), { persistent: false }, (_ev, name) => { if (!name || String(name).startsWith(mine)) run(); });
    ctx.subscriptions.push({ dispose: () => w.close() });
  } catch (e) { log(`다른 창이 넘기는 내용을 받을 수 없습니다: ${e.message}`); }
  run();
}

module.exports = { OPEN_AGENTS_CMD, agentsWindowOf, find, plainFiles, send, reveal, start };
