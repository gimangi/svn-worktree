'use strict';
require('./hide-windows');
/**
 * Registering the @svnwt chat participant (src/agent/participant.js) and the chat session list (src/agent/chatSessions.js)
 * with a stand-in vscode. The ExtensionContext VS Code hands to an extension is not extensible; storing the participant
 * on it threw, so the icon, the follow-ups, the disposal and the per-task handler were never set up.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\participant.js
 */
const assert = require('assert');
const Module = require('module');

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);

function fakeVscode({ chat = true, sessions = true } = {}) {
  const made = [];
  const registered = [];
  const vs = {
    made, registered,
    Uri: {
      joinPath: (base, ...parts) => ({ path: [base.path, ...parts].join('/') }),
      from: (o) => o,
      file: (p) => ({ path: p }),
    },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    workspace: { getConfiguration: () => ({ get: () => undefined }) },
  };
  if (chat) {
    vs.chat = {
      createChatParticipant: (id, handler) => { const p = { id, handler, dispose() {} }; made.push(p); return p; },
    };
    if (sessions) {
      vs.chat.registerChatSessionItemProvider = (type, provider) => { registered.push(['items', type, provider]); return { dispose() {} }; };
      vs.chat.registerChatSessionContentProvider = (type, provider, participant) => { registered.push(['content', type, provider, participant]); return { dispose() {} }; };
    }
  }
  return vs;
}

/** Load the two modules against a stand-in vscode (fresh copies each time). */
function load(vs) {
  const orig = Module._load;
  Module._load = function (req, ...rest) { return req === 'vscode' ? vs : orig.call(this, req, ...rest); };
  try {
    for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]agent[\\/]/.test(k)) delete require.cache[k];
    return { ...require('../src/agent/participant'), ...require('../src/agent/chatSessions') };
  } finally { Module._load = orig; }
}

/** Like the real one: properties can be read and `subscriptions` filled, but nothing can be added. */
const extensionContext = () => Object.preventExtensions({ subscriptions: [], extensionUri: { path: '/ext' } });

async function main() {
  // ---- no chat API
  let vs = fakeVscode({ chat: false });
  let m = load(vs);
  assert.strictEqual(m.registerParticipant(extensionContext(), {}), null);
  ok('채팅 API 가 없는 VS Code 에서는 등록하지 않음');

  // ---- the participant
  vs = fakeVscode();
  m = load(vs);
  const ctx = extensionContext();
  assert.throws(() => { 'use strict'; ctx.anything = 1; }, TypeError); // the stand-in really behaves like the real context
  const calls = [];
  const service = {
    listTasks: () => [{ id: '3-t', no: 3, title: 'three', status: 'active', workPath: 'C:\\wt\\3', createdAt: '2026-12-01T00:00:00Z' }],
    resolveTask: (id) => { calls.push(['resolve', id]); return { task: service.listTasks()[0] }; },
    getSession: () => ({ entries: [] }),
  };
  const runner = { isRunning: () => true, run: async () => ({ changed: [] }) };
  const reg = m.registerParticipant(ctx, { service, runner, pickScopeFor: async () => null, afterCreate: async () => {} });
  assert.ok(reg && reg.participant === vs.made[0]);
  assert.strictEqual(reg.participant.id, 'svnwt.agent');
  assert.strictEqual(reg.participant.iconPath.path, '/ext/media/icon.png');
  assert.strictEqual(typeof reg.participant.followupProvider.provideFollowups, 'function');
  assert.deepStrictEqual(ctx.subscriptions, [reg.participant]);
  ok('확장 컨텍스트에 속성을 추가하지 않고 등록: 아이콘, 후속 제안, 해제 등록까지 됨');

  assert.deepStrictEqual(reg.participant.followupProvider.provideFollowups({}), []);
  assert.deepStrictEqual(reg.participant.followupProvider.provideFollowups({ metadata: { svnwtTask: '3-t' } }).map((f) => f.label), ['계속', '커밋하고 마무리']);
  ok('후속 제안은 작업이 걸린 응답에만');

  // ---- a request bound to one task (chat sessions)
  const said = [];
  const stream = { markdown: (t) => said.push(t), progress: () => {}, button: () => {}, reference: () => {} };
  const res = await reg.handlerFor('3-t')({ prompt: '이어서', command: undefined }, { history: [{}] }, stream, {});
  assert.deepStrictEqual(calls, [['resolve', '3-t']]);
  assert.deepStrictEqual(res, { metadata: { svnwtTask: '3-t' } });
  assert.ok(said.join('').includes('#3 에이전트가 이미 실행 중'));
  ok('handlerFor(작업) 은 그 작업으로 요청을 넘김');

  // ---- the chat session list gets the participant and the handler
  const logs = [];
  const out = m.registerChatSessions(ctx, { service, log: (x) => logs.push(x), participant: reg.participant, handlerFor: reg.handlerFor });
  assert.ok(out && typeof out.refresh === 'function');
  const content = vs.registered.find((r) => r[0] === 'content');
  assert.ok(content, 'content provider registered');
  assert.strictEqual(content[1], m.TYPE);
  assert.strictEqual(content[3], reg.participant);
  const session = await content[2].provideChatSessionContent({ path: '/3-t' });
  assert.strictEqual(typeof session.requestHandler, 'function');
  assert.deepStrictEqual(session.history, []);
  const items = await vs.registered.find((r) => r[0] === 'items')[2].provideChatSessionItems();
  assert.deepStrictEqual(items.map((i) => i.label), ['#3 three']);
  assert.ok(!logs.some((l) => /chat session content:/.test(l)), logs.join('\n'));
  ok('Chat 세션 목록(실험)에 참가자와 작업별 요청 처리기가 전달됨');

  // ---- proposal not enabled
  vs = fakeVscode({ sessions: false });
  m = load(vs);
  const logs2 = [];
  assert.strictEqual(m.registerChatSessions(extensionContext(), { service, log: (x) => logs2.push(x), participant: null, handlerFor: null }), false);
  assert.strictEqual(logs2.length, 1);
  ok('제안 API 가 없으면 세션 목록은 등록하지 않고 로그만');

  // ---- task title from the request
  const { titleFrom } = m;
  assert.strictEqual(titleFrom('README 에 에이전트가 수정했다는 설명을 추가해줘'), 'README 에 에이전트가 수정했다는 설명을 추가');
  assert.strictEqual(titleFrom('\n  로그인 오류 수정 부탁드립니다.\n자세한 내용…'), '로그인 오류 수정');
  assert.strictEqual(titleFrom('Fix the login redirect'), 'Fix the login redirect');
  assert.strictEqual(titleFrom('해줘'), '해줘'); // nothing left without the ending: kept as it is
  assert.strictEqual(titleFrom(''), '새 작업');
  const long = titleFrom('주문 목록 화면에서 날짜 필터를 바꾸면 페이지 번호가 초기화되지 않는 문제를 고쳐주세요');
  assert.ok(long.length === 36 && long.endsWith('…'), long);
  ok('작업 제목: 요청 첫 줄에서 "~해줘" 같은 어미를 떼고 36자까지');

  console.log(`\nparticipant: ${step} checks passed`);
}

main().catch((e) => { console.error('FAILED', e && e.stack); process.exit(1); });
