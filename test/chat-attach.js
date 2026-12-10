'use strict';
/**
 * Requests from a svnwt screen for the chat (src/ext/chatAttach.js): context goes into the input of the chat on
 * screen and is not sent; svnwt opens no session. With svnwt.reviewAskTarget = background: the background agent.
 *   Code.exe(node) test/chat-attach.js
 */
const assert = require('assert');
const { CHAT_CMD, asksBackground, taskRequestText, attachToChat, askRequestText, sendTaskRequest } = require('../src/ext/chatAttach');

let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);
const fakeVscode = ({ target, fail = false, typed } = {}) => {
  const v = {
    ran: [], boxes: [], clip: null, said: [],
    workspace: { getConfiguration: (s) => ({ get: (k) => (s === 'svnwt' && k === 'reviewAskTarget' ? target : undefined) }) },
    commands: { executeCommand: async (id, ...args) => { v.ran.push([id, ...args]); if (fail && id === CHAT_CMD) throw new Error('no chat'); } },
    window: {
      showInputBox: async (o) => { v.boxes.push(o); return typed; },
      showInformationMessage: (m) => { v.said.push(m); },
    },
    env: { clipboard: { writeText: async (t) => { v.clip = t; } } },
  };
  return v;
};
const task = { id: 'app/3-fix', no: 3, title: '로그인 재시도', workPath: 'C:\\wt\\3-fix' };

(async () => {
  assert.deepStrictEqual([undefined, 'chat', 'copilot', 'background'].map((t) => asksBackground(fakeVscode({ target: t }))), [false, false, false, true]);
  ok('svnwt.reviewAskTarget: background 만 백그라운드 에이전트, 값이 없거나 chat·copilot(이전 값) 이면 채팅');

  const text = taskRequestText(task, '여기 null 체크 추가');
  assert.strictEqual(text, 'svnwt 작업 #3 "로그인 재시도" (worktree: C:\\wt\\3-fix)\n\n여기 null 체크 추가');
  assert(!/규칙|rules/.test(text), text);
  ok('작업 요청 문구: 작업 번호·제목, worktree 경로, 그 뒤에 요청. 규칙 안내는 넣지 않음 (Copilot 홈 파일·pre-commit hook·도구 결과로 감)');

  let vs = fakeVscode();
  assert.strictEqual(await attachToChat(vs, '리뷰해줘'), true);
  const file = { uri: { fsPath: 'C:\\wt\\3-fix\\a.c' }, range: { start: { line: 9, character: 0 }, end: { line: 19, character: 12 } } };
  // what the chat command takes: its own range, counted from 1 (a vscode.Range gives a chip without lines)
  const sent = { uri: file.uri, range: { startLineNumber: 10, startColumn: 1, endLineNumber: 20, endColumn: 13 } };
  await attachToChat(vs, '파일 `a.c` 10-20행: ', { files: [file] });
  await attachToChat(vs, 'x', { files: [] });
  await attachToChat(vs, '파일 전체', { files: [file.uri] });
  assert.deepStrictEqual(vs.ran, [
    [CHAT_CMD, { query: '리뷰해줘', isPartialQuery: true }],
    [CHAT_CMD, { query: '파일 `a.c` 10-20행: ', isPartialQuery: true, attachFiles: [sent] }],
    [CHAT_CMD, { query: 'x', isPartialQuery: true }],
    [CHAT_CMD, { query: '파일 전체', isPartialQuery: true, attachFiles: [file.uri] }],
  ]);
  assert(vs.ran.every((r) => r[0] === CHAT_CMD && !('mode' in r[1])), 'one command, no mode');
  ok('채팅에 넣기: 보이는 채팅의 입력란에만 (보내지 않음, 새 세션·세션 종류·mode 없음), 파일은 첨부로 (줄 범위는 1부터 세는 형식으로 바꿔서)');

  vs = fakeVscode();
  assert.strictEqual(await attachToChat(vs, '', { files: [file] }), true);
  assert.deepStrictEqual(vs.ran, [[CHAT_CMD, { attachFiles: [sent] }]]);
  vs = fakeVscode({ fail: true });
  assert.strictEqual(await attachToChat(vs, '', { files: [file] }), false);
  assert.deepStrictEqual([vs.clip, vs.said.length], [null, 1]);
  ok('글 없이 첨부만 (Alt+A): query 를 주지 않아 입력란에 적어 둔 글이 그대로 남음. 채팅이 없으면 알림만');

  vs = fakeVscode({ target: 'chat' });
  const via = [];
  await sendTaskRequest(vs, task, '여기 고쳐줘', { files: [file], attach: async (t, o) => { via.push([t, o]); } });
  assert.deepStrictEqual(via, [[taskRequestText(task, '여기 고쳐줘'), { files: [file] }]]);
  assert.deepStrictEqual(vs.ran, []);
  ok('작업 요청은 호출한 쪽이 준 길(attach)로 입력란에: 편집기 창은 열려 있는 Agents 창으로 넘김');

  vs = fakeVscode({ fail: true });
  const logged = [];
  assert.strictEqual(await attachToChat(vs, '요청', { log: (m) => logged.push(m) }), false);
  assert.strictEqual(vs.clip, '요청');
  assert.strictEqual(vs.said.length, 1);
  assert.strictEqual(logged.length, 1);
  ok('채팅을 열 수 없으면 클립보드에 복사하고 알림');

  vs = fakeVscode({ target: 'chat', typed: '쓰이지 않음' });
  assert.deepStrictEqual(await askRequestText(vs, task, { title: 't', value: '보류한 파일 2개' }), { text: '보류한 파일 2개', chat: true });
  assert.deepStrictEqual(await askRequestText(vs, task, { title: 't' }), { text: '', chat: true });
  assert.deepStrictEqual(vs.boxes, []);
  ok('채팅으로 갈 때는 svnwt 가 입력 상자를 띄우지 않음 (할 말은 채팅에 적음)');

  vs = fakeVscode({ target: 'background', typed: '  테스트 추가  ' });
  assert.deepStrictEqual(await askRequestText(vs, task, { title: 't', placeHolder: 'p', value: 'v' }), { text: '테스트 추가', chat: false });
  assert.strictEqual(vs.boxes.length, 1);
  assert(/백그라운드 에이전트에 보냅니다/.test(vs.boxes[0].prompt) && vs.boxes[0].value === 'v' && vs.boxes[0].placeHolder === 'p');
  assert.strictEqual(await askRequestText(fakeVscode({ target: 'background', typed: undefined }), task, {}), null);
  assert.strictEqual(await askRequestText(fakeVscode({ target: 'background', typed: '   ' }), task, {}), null);
  ok('백그라운드 에이전트로 갈 때는 입력 상자에서 받고, 취소·빈 값이면 보내지 않음');

  vs = fakeVscode({ target: 'chat' });
  await sendTaskRequest(vs, task, '리뷰 지적을 고쳐줘', { files: [file] });
  assert.deepStrictEqual(vs.ran, [[CHAT_CMD, { query: taskRequestText(task, '리뷰 지적을 고쳐줘'), isPartialQuery: true, attachFiles: [sent] }]]);
  vs = fakeVscode({ target: 'background' });
  await sendTaskRequest(vs, task, '리뷰 지적을 고쳐줘');
  assert.deepStrictEqual(vs.ran, [['svnwt.agent.instruct', task.id, '리뷰 지적을 고쳐줘'], ['svnwt.openReview', task.id]]);
  ok('작업 요청: 채팅이면 작업을 밝힌 문구를 입력란에, 백그라운드면 에이전트에게 지시하고 리뷰 화면');

  console.log(`\nchat-attach: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
