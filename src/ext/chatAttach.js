'use strict';
/**
 * Requests from a svnwt screen (review, diff, task row, a notification) for the chat.
 *
 * The direction is chat → svnwt: a chat or Agents-window session uses svnwt through its tools (the MCP server,
 * @svnwt), and svnwt does not open a session, choose its type or mode, remember which session belongs to a task or
 * bring a session back on screen. Which session works on what is the user's business in the chat.
 * What a svnwt screen does for the chat is hand over its context: the task, the worktree, the file and lines, the
 * review findings go into the input of the chat that is on screen, not sent. The user sees where it landed, adds
 * what they want and sends it (attachToChat). One command does it in an editor window (the chat view) and in the
 * Agents window (the shown session), checked with VS Code 1.148. Without text only the files are attached and what
 * is typed in the input stays (Alt+A, the selected lines).
 * An editor window next to an open Agents window hands all of this to that window's input instead
 * (src/ext/windowRelay.js, wired in extension.js): the agent the user writes to is there.
 * Setting svnwt.reviewAskTarget = background sends a request about a task to svnwt's own agent instead; that agent
 * has no input of its own, so the text is asked in an input box first.
 *
 * No `vscode` required here; the caller passes it (test/chat-attach.js).
 */

const CHAT_CMD = 'workbench.action.chat.open';

/**
 * Goes into every chat request about an existing task. A Copilot session does not load the user-level instruction
 * files (svnwt-rules.instructions.md), and an agent that is handed the worktree path edits right away, without
 * svnwt_status: it then works without the user's rules. Told in the request, it does fetch them.
 */
const RULES_FIRST = '코드를 고치기 전에 svnwt_task_info 로 사용자가 정한 규칙(rules)과 프로젝트 지침(projectInstructions)을 받아서 모두 지킬 것.';

/** svnwt.reviewAskTarget: 'background' is svnwt's own agent; 'chat' (and 'copilot', a value of older versions) the chat. */
function asksBackground(vscode) {
  return vscode.workspace.getConfiguration('svnwt').get('reviewAskTarget') === 'background';
}

/** A request about `task` for a chat that may not know the task: which task, where its worktree is, the rules first. */
function taskRequestText(task, prompt) {
  return `SVN Worktree 작업 #${task.no} "${task.title}" (worktree: ${task.workPath}) 에 대한 요청입니다. svnwt 규칙대로 이 worktree 에서만 작업하세요. ${RULES_FIRST}\n\n${prompt}`;
}

/**
 * A file for the chat command's `attachFiles`. The command wants the lines as the workbench's own range
 * ({ startLineNumber, startColumn, endLineNumber, endColumn }, counted from 1). A `vscode.Range` (also inside a
 * `vscode.Location`) is not converted on the way: the file is attached, but as a chip without lines that the chat
 * does not treat as a file (seen in VS Code 1.148).
 */
function chatFile(f) {
  const r = f && f.range;
  if (!r || !r.start || typeof r.start.line !== 'number') return f;
  return { uri: f.uri, range: { startLineNumber: r.start.line + 1, startColumn: r.start.character + 1, endLineNumber: r.end.line + 1, endColumn: r.end.character + 1 } };
}

/**
 * `text` into the input of the chat on screen. `files`: attached there as context, `Uri` or `{ uri, range }` with
 * a `vscode.Range` (VS Code leaves out files that do not exist). The input is replaced by `text`: VS Code offers no
 * way to add to what is typed there. An empty `text` leaves the input as it is and only attaches (the command sets
 * the input only when it gets a query, read in the 1.148 bundle). No chat at all: the clipboard.
 * @returns {Promise<boolean>} false: it went to the clipboard (or, without text, nowhere)
 */
async function attachToChat(vscode, text, { files, log } = {}) {
  try {
    await vscode.commands.executeCommand(CHAT_CMD, Object.assign(text ? { query: text, isPartialQuery: true } : {}, files && files.length ? { attachFiles: files.map(chatFile) } : {}));
    return true;
  } catch (e) {
    if (!text) {
      if (log) log(`채팅: 첨부하지 못했습니다 (${e.message})`);
      vscode.window.showInformationMessage('채팅을 열 수 없어 첨부하지 못했습니다.');
      return false;
    }
    if (log) log(`채팅: 입력란에 넣지 못해 클립보드에 복사했습니다 (${e.message})`);
    await vscode.env.clipboard.writeText(text);
    vscode.window.showInformationMessage('채팅을 열 수 없어 요청을 클립보드에 복사했습니다. 채팅 입력란에 붙여 넣으세요.');
    return false;
  }
}

/**
 * The text of a request about `task`.
 * - background agent: asked here
 * - chat: nothing is asked; `value` goes into the chat's input and the user writes the rest there
 * @returns {Promise<{text:string, chat:boolean}|null>} null: cancelled
 */
async function askRequestText(vscode, task, { title, placeHolder, value = '' } = {}) {
  if (!asksBackground(vscode)) return { text: value, chat: true };
  const text = await vscode.window.showInputBox({ title, prompt: '백그라운드 에이전트에 보냅니다 (svnwt.reviewAskTarget 설정)', placeHolder, value, ignoreFocusOut: true });
  return text && text.trim() ? { text: text.trim(), chat: false } : null;
}

/**
 * `prompt` about `task`: run by the background agent (its review opens), or put into the chat's input with the task
 * named. `files`: see attachToChat. `attach(text, { files })`: the caller's way into the chat's input (extension.js:
 * the Agents window's input when one is open), attachToChat of this window without it.
 */
async function sendTaskRequest(vscode, task, prompt, { files, log, attach } = {}) {
  if (asksBackground(vscode)) {
    await vscode.commands.executeCommand('svnwt.agent.instruct', task.id, prompt);
    vscode.commands.executeCommand('svnwt.openReview', task.id);
    return;
  }
  const text = taskRequestText(task, prompt);
  if (attach) await attach(text, { files });
  else await attachToChat(vscode, text, { files, log });
}

module.exports = { CHAT_CMD, RULES_FIRST, asksBackground, taskRequestText, chatFile, attachToChat, askRequestText, sendTaskRequest };
