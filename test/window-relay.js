'use strict';
require('./hide-windows');
/**
 * What an editor window puts into a chat's input, handed to the Agents window (no VS Code needed):
 * - src/core/windows.js: a window's file in the svnwt home, a request left for it, its answer
 * - src/ext/windowRelay.js: which window takes it, sending it, taking it
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\window-relay.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'svnwt-winrelay-'));
process.env.SVNWT_HOME = HOME;
const windows = require('../src/core/windows');
const relay = require('../src/ext/windowRelay');
const chatAttach = require('../src/ext/chatAttach');
const { WORKSPACE_FILE } = require('../src/ext/agentsWindow');

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const files = () => fs.readdirSync(windows.dir()).sort();

/** A pid no process has: one that just ended. */
function deadPid() { return spawnSync(process.execPath, ['-e', ''], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true }).pid; }

const fileUri = (p) => ({ scheme: 'file', fsPath: p, path: p.replace(/\\/g, '/') });
function fakeVscode({ agents = false, focused = true, commands = [], setting } = {}) {
  const ran = [];
  const state = new Map();
  const on = { focus: [] };
  const vs = {
    ran,
    Uri: { file: fileUri },
    workspace: {
      workspaceFile: agents ? fileUri(`C:\\u\\User\\${WORKSPACE_FILE}`) : undefined,
      getConfiguration: (s) => ({ get: (k) => (s === 'svnwt' && k === 'chatInAgentsWindow' ? setting : undefined) }),
    },
    window: { state: { focused }, onDidChangeWindowState: (f) => { on.focus.push(f); return { dispose() {} }; } },
    commands: { getCommands: async () => commands, executeCommand: async (id, ...args) => { ran.push([id, ...args]); } },
    setFocus(v) { vs.window.state = { focused: v }; for (const f of on.focus) f(vs.window.state); },
  };
  const ctx = { subscriptions: [], workspaceState: { get: (k) => state.get(k), update: (k, v) => { state.set(k, v); } } };
  return { vs, ctx, dispose: () => { for (const s of ctx.subscriptions) s.dispose(); } };
}

async function main() {
  // ---- the files (src/core/windows.js)
  assert.deepStrictEqual(windows.list(), []);
  assert.deepStrictEqual(windows.take(), []);
  windows.announce({ kind: 'agents', focused: false, activeAt: 5 });
  const gone = deadPid();
  fs.writeFileSync(path.join(windows.dir(), `${gone}.json`), JSON.stringify({ pid: gone, kind: 'agents', focused: true, activeAt: 9 }));
  assert.deepStrictEqual(windows.list().map((w) => [w.pid, w.kind, w.focused, w.activeAt]), [[process.pid, 'agents', false, 5]]);
  assert.deepStrictEqual(files(), [`${process.pid}.json`]);
  ok('창은 svnwt 홈의 windows/<pid>.json 으로 자신을 알리고, 끝난 창의 파일은 지워짐');

  let id = windows.post(process.pid, { text: '왜 mul?', files: [] });
  const got = windows.take();
  assert.deepStrictEqual(got.map((r) => [r.id, r.text, r.files, r.from]), [[id, '왜 mul?', [], process.pid]]);
  assert.deepStrictEqual(windows.take(), []);
  windows.ack(id, { ok: true });
  assert.strictEqual((await windows.waitAck(process.pid, id)).ok, true);
  assert.deepStrictEqual(files(), [`${process.pid}.json`]);
  ok('넘긴 내용은 받는 창이 한 번만 가져가고, 보낸 창은 답을 받음 (남는 파일 없음)');

  id = windows.post(process.pid, { text: 'q' });
  assert.strictEqual(await windows.waitAck(process.pid, id, { takeMs: 150 }), null);
  assert.deepStrictEqual(windows.take(), []);
  id = windows.post(gone, { text: 'q' });
  const t0 = Date.now();
  assert.strictEqual(await windows.waitAck(gone, id, { takeMs: 4000 }), null);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepStrictEqual(files(), [`${process.pid}.json`]);
  ok('받는 창이 제때 가져가지 않거나 이미 끝났으면 거둠 (나중에 전달되지 않음)');

  id = windows.post(process.pid, { text: 'q' });
  assert.strictEqual(windows.take().length, 1);
  assert.deepStrictEqual(await windows.waitAck(process.pid, id, { takeMs: 100, runMs: 300 }), { ok: true, late: true });
  id = windows.post(process.pid, { text: 'q' });
  assert.deepStrictEqual(windows.take(process.pid, Date.now() + 2 * windows.MAX_AGE_MS), []);
  ok('가져간 뒤 답이 늦으면 넣은 것으로 봄 (두 번 넣지 않음), 오래된 것은 전달하지 않음');
  windows.withdraw();
  assert.deepStrictEqual(windows.list(), []);

  // ---- which window (src/ext/windowRelay.js)
  const win = (pid, extra = {}) => ({ pid, kind: 'agents', focused: false, activeAt: 100, ...extra });
  assert.strictEqual(relay.agentsWindowOf([win(11)]).pid, 11);
  assert.strictEqual(relay.agentsWindowOf([win(11, { activeAt: 100 }), win(12, { activeAt: 300 }), win(13, { activeAt: 200 })]).pid, 12);
  assert.strictEqual(relay.agentsWindowOf([win(11, { activeAt: 900 }), win(12, { focused: true, activeAt: 1 })]).pid, 12);
  assert.strictEqual(relay.agentsWindowOf([win(11, { activeAt: 0 })]).pid, 11);
  assert.strictEqual(relay.agentsWindowOf([{ ...win(11), kind: 'editor' }, win(process.pid)]), null);
  assert.strictEqual(relay.agentsWindowOf([]), null);
  ok('열려 있는 Agents 창으로, 여러 개면 가장 최근에 쓴 창. 편집기 창과 자기 창은 아님');

  const a1 = { uri: fileUri('C:\\wt\\3-fix\\a.c'), range: { start: { line: 9, character: 0 }, end: { line: 19, character: 12 } } };
  const asChat = { startLineNumber: 10, startColumn: 1, endLineNumber: 20, endColumn: 13 };
  assert.deepStrictEqual(relay.plainFiles([a1, fileUri('C:\\wt\\3-fix\\b.c'), { scheme: 'svnwt-git', path: '/x' }].map(chatAttach.chatFile)),
    [{ path: 'C:\\wt\\3-fix\\a.c', range: asChat }, { path: 'C:\\wt\\3-fix\\b.c' }]);
  ok('첨부 파일은 경로와 줄 범위(채팅 명령 형식)로 넘어감. 디스크에 없는 파일은 뺌');

  // ---- an Agents window takes it, an editor window sends it
  const a = fakeVscode({ agents: true, focused: false });
  const delivered = [];
  let accept = true;
  relay.start(a.ctx, { vscode: a.vs, deliver: async (r) => { delivered.push(r); return accept; } });
  let me = windows.list();
  assert.deepStrictEqual(me.map((w) => [w.pid, w.kind, w.focused, w.activeAt]), [[process.pid, 'agents', false, 0]]);
  const e = fakeVscode({ commands: [relay.OPEN_AGENTS_CMD] });
  // the same process plays both windows here: agentsWindowOf leaves the own pid out, so name the window directly
  assert.strictEqual(relay.find(e.vs), null);
  assert.strictEqual(relay.find(a.vs), null);
  const noAgents = fakeVscode();
  relay.start(noAgents.ctx, { vscode: noAgents.vs, deliver: async () => true });
  assert.strictEqual(noAgents.ctx.subscriptions.length, 0);
  ok('Agents 창만 자신을 알리고 받음. Agents 창에서는 다른 창을 찾지 않음');

  assert.strictEqual(await relay.send(e.vs, me[0], { text: '파일 `a.c` 10-20행: ', files: [chatAttach.chatFile(a1)] }), true);
  assert.deepStrictEqual(delivered, [{ text: '파일 `a.c` 10-20행: ', files: [{ path: 'C:\\wt\\3-fix\\a.c', range: asChat }] }]);
  assert.deepStrictEqual(e.vs.ran, [[relay.OPEN_AGENTS_CMD, { source: 'svnwt' }]]);
  ok('편집기 창이 넘긴 글과 첨부가 Agents 창에 전달되고, 그 창을 앞으로 가져옴');

  e.vs.ran.length = 0;
  assert.strictEqual(await relay.send(e.vs, me[0], { files: [chatAttach.chatFile(a1)] }, { reveal: false }), true);
  assert.deepStrictEqual(delivered[1], { text: '', files: [{ path: 'C:\\wt\\3-fix\\a.c', range: asChat }] });
  assert.deepStrictEqual(e.vs.ran, []);
  ok('첨부만 넘길 때(Alt+A)는 글이 비어 있고, 창을 앞으로 가져오지 않을 수 있음');

  // what the Agents window does with it: the chat command of that window, the input left alone without text
  const shown = fakeVscode({ agents: true });
  const toChat = (r) => chatAttach.attachToChat(shown.vs, r.text, { files: r.files.map((f) => (f.range ? { uri: shown.vs.Uri.file(f.path), range: f.range } : shown.vs.Uri.file(f.path))) });
  await toChat(delivered[1]);
  await toChat(delivered[0]);
  assert.deepStrictEqual(shown.vs.ran, [
    [chatAttach.CHAT_CMD, { attachFiles: [{ uri: fileUri('C:\\wt\\3-fix\\a.c'), range: asChat }] }],
    [chatAttach.CHAT_CMD, { query: '파일 `a.c` 10-20행: ', isPartialQuery: true, attachFiles: [{ uri: fileUri('C:\\wt\\3-fix\\a.c'), range: asChat }] }],
  ]);
  ok('Agents 창은 받은 것을 보이는 세션의 입력란에 넣음 (보내지 않음). 글이 없으면 입력란은 그대로 두고 첨부만');

  accept = false;
  assert.strictEqual(await relay.send(e.vs, me[0], { text: 'x' }), false);
  assert.deepStrictEqual(delivered[2], { text: 'x', files: [] });
  assert.deepStrictEqual(e.vs.ran, []);
  ok('Agents 창이 넣지 못하면 보낸 창이 자기 채팅에 넣도록 false, 창을 바꾸지 않음');

  const before = Date.now();
  a.vs.setFocus(true);
  me = windows.list();
  assert.ok(me[0].focused && me[0].activeAt >= before);
  a.vs.setFocus(false);
  me = windows.list();
  assert.deepStrictEqual([me[0].focused, me[0].activeAt >= before], [false, true]);
  assert.strictEqual(a.ctx.workspaceState.get('svnwt.window.activeAt'), me[0].activeAt);
  ok('포커스가 바뀌면 다시 알림 (마지막으로 쓴 시각은 확장 호스트가 다시 시작해도 남음)');

  a.dispose();
  assert.deepStrictEqual(windows.list(), []);
  assert.strictEqual(await relay.send(e.vs, { pid: gone }, { text: 'x' }), false);
  ok('창이 닫히면 파일이 없어지고, 닫힌 창으로 넘긴 것은 바로 false');

  // ---- from an editor window: another running process stands for the Agents window
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'ignore' });
  try {
    fs.mkdirSync(windows.dir(), { recursive: true });
    fs.writeFileSync(path.join(windows.dir(), `${other.pid}.json`), JSON.stringify({ pid: other.pid, kind: 'agents', focused: false, activeAt: 500 }));
    assert.strictEqual(relay.find(e.vs).pid, other.pid);
    assert.strictEqual(relay.find(fakeVscode({ setting: true }).vs).pid, other.pid);
    assert.strictEqual(relay.find(fakeVscode({ setting: false }).vs), null);
    assert.strictEqual(relay.find(fakeVscode({ agents: true }).vs), null);
  } finally { other.kill(); }
  ok('편집기 창: Agents 창이 열려 있으면 그 창으로. 설정 svnwt.chatInAgentsWindow 를 끄면 이 창의 채팅으로');

  await sleep(50);
  console.log(`window-relay: ${step} checks passed`);
}

main().then(() => {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force -ErrorAction SilentlyContinue'], { env: { ...process.env, T: HOME }, windowsHide: true });
}, (e) => { console.error('FAILED', e && e.stack); process.exitCode = 1; });
