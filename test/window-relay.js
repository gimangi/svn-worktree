'use strict';
require('./hide-windows');
/**
 * A chat request handed from an editor window to the Agents window (no VS Code needed):
 * - src/core/windows.js: a window's file in the svnwt home, a request left for it, its answer
 * - src/ext/windowRelay.js: which Agents window a request about a task goes to, sending it, taking it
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
const { WORKSPACE_FILE, SHOWN_SESSION_CMD } = require('../src/ext/agentsWindow');

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const files = () => fs.readdirSync(windows.dir()).sort();

/** A pid no process has: one that just ended. */
function deadPid() { return spawnSync(process.execPath, ['-e', ''], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true }).pid; }

const wc = 'C:\\wc\\trunk';
const wt = (t) => `C:\\home\\scopes\\demo\\wt\\${t.id}`;
const task = (no, status = 'active') => ({ id: `${no}-t`, no, title: `task ${no}`, scopeId: 'demo', status });
const under = (p, root) => p.toLowerCase() === root.toLowerCase() || p.toLowerCase().startsWith(root.toLowerCase() + '\\');
function fakeService(tasks) {
  const scope = { id: 'demo', svnPath: wc };
  return {
    listScopes: () => [scope],
    listTasks: () => tasks,
    findByPath: (p) => {
      for (const t of tasks) if (under(p, wt(t))) return { scope, task: t, location: 'worktree' };
      if (under(p, wc)) return { scope, task: null, location: 'svn' };
      return { scope: null, task: null };
    },
  };
}
const fileUri = (p) => ({ scheme: 'file', fsPath: p, path: p.replace(/\\/g, '/') });
function fakeVscode({ agents = false, focused = true, folders = [], commands = [] } = {}) {
  const ran = [];
  const state = new Map();
  const on = { focus: [], folders: [] };
  const vs = {
    ran,
    workspace: {
      workspaceFile: agents ? fileUri(`C:\\u\\User\\${WORKSPACE_FILE}`) : undefined,
      workspaceFolders: folders.map((f) => ({ uri: fileUri(f) })),
      onDidChangeWorkspaceFolders: (f) => { on.folders.push(f); return { dispose() {} }; },
    },
    window: { state: { focused }, onDidChangeWindowState: (f) => { on.focus.push(f); return { dispose() {} }; } },
    commands: { getCommands: async () => commands, executeCommand: async (id, ...args) => { ran.push([id, ...args]); } },
    setFocus(v) { vs.window.state = { focused: v }; for (const f of on.focus) f(vs.window.state); },
    setFolders(list) { vs.workspace.workspaceFolders = list.map((f) => ({ uri: fileUri(f) })); for (const f of on.folders) f({}); },
  };
  const ctx = { subscriptions: [], workspaceState: { get: (k) => state.get(k), update: (k, v) => { state.set(k, v); } } };
  return { vs, ctx, dispose: () => { for (const s of ctx.subscriptions) s.dispose(); } };
}

async function main() {
  // ---- the files (src/core/windows.js)
  assert.deepStrictEqual(windows.list(), []);
  assert.deepStrictEqual(windows.take(), []);
  windows.announce({ kind: 'agents', folders: [wc], focused: false, activeAt: 5 });
  const gone = deadPid();
  fs.writeFileSync(path.join(windows.dir(), `${gone}.json`), JSON.stringify({ pid: gone, kind: 'agents', folders: [wc], focused: true, activeAt: 9 }));
  const live = windows.list();
  assert.deepStrictEqual(live.map((w) => [w.pid, w.kind, w.folders, w.focused, w.activeAt]), [[process.pid, 'agents', [wc], false, 5]]);
  assert.deepStrictEqual(files(), [`${process.pid}.json`]);
  ok('창은 svnwt 홈의 windows/<pid>.json 으로 자신을 알리고, 끝난 창의 파일은 지워짐');

  let id = windows.post(process.pid, { taskId: '2-t', prompt: '왜 mul?', prefill: false });
  const got = windows.take();
  assert.deepStrictEqual(got.map((r) => [r.id, r.taskId, r.prompt, r.prefill, r.from]), [[id, '2-t', '왜 mul?', false, process.pid]]);
  assert.deepStrictEqual(windows.take(), []);
  windows.ack(id, { ok: true });
  assert.strictEqual((await windows.waitAck(process.pid, id)).ok, true);
  assert.deepStrictEqual(files(), [`${process.pid}.json`]);
  ok('요청은 받는 창이 한 번만 가져가고, 보낸 창은 답을 받음 (남는 파일 없음)');

  id = windows.post(process.pid, { taskId: '2-t', prompt: 'q' });
  assert.strictEqual(await windows.waitAck(process.pid, id, { takeMs: 150 }), null);
  assert.deepStrictEqual(windows.take(), []);
  id = windows.post(gone, { taskId: '2-t', prompt: 'q' });
  const t0 = Date.now();
  assert.strictEqual(await windows.waitAck(gone, id, { takeMs: 4000 }), null);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepStrictEqual(files(), [`${process.pid}.json`]);
  ok('받는 창이 제때 가져가지 않거나 이미 끝났으면 요청을 거둠 (나중에 전달되지 않음)');

  id = windows.post(process.pid, { taskId: '2-t', prompt: 'q' });
  assert.strictEqual(windows.take().length, 1);
  assert.deepStrictEqual(await windows.waitAck(process.pid, id, { takeMs: 100, runMs: 300 }), { ok: true, late: true });
  id = windows.post(process.pid, { taskId: '2-t', prompt: 'q' });
  assert.deepStrictEqual(windows.take(process.pid, Date.now() + 2 * windows.MAX_AGE_MS), []);
  ok('가져간 뒤 답이 늦으면 보낸 것으로 봄 (두 번 보내지 않음), 오래된 요청은 전달하지 않음');
  windows.withdraw();
  assert.deepStrictEqual(windows.list(), []);

  // ---- which window (src/ext/windowRelay.js)
  const t2 = task(2);
  const t3 = task(3);
  const one = fakeService([t2]);
  const two = fakeService([t2, t3]);
  const win = (pid, folders, extra = {}) => ({ pid, kind: 'agents', folders, focused: false, activeAt: 100, ...extra });
  assert.strictEqual(relay.relayWindow(one, [win(11, [wc])], t2).pid, 11);
  assert.strictEqual(relay.relayWindow(two, [win(11, [wt(t3)]), win(12, [wt(t2)])], t2).pid, 12);
  assert.strictEqual(relay.relayWindow(one, [win(11, [wc], { activeAt: 100 }), win(12, [wc], { activeAt: 300 }), win(13, [wc], { activeAt: 200 })], t2).pid, 12);
  assert.strictEqual(relay.relayWindow(one, [win(11, [wc], { activeAt: 900 }), win(12, [wc], { focused: true, activeAt: 1 })], t2).pid, 12);
  ok('그 작업의 세션을 보여 주는 Agents 창으로 (worktree 세션, 또는 열린 작업이 하나뿐인 scope 세션), 여러 개면 가장 최근에 쓴 창');

  assert.strictEqual(relay.relayWindow(two, [win(11, [wc])], t2), null); // several open tasks: whose session?
  assert.strictEqual(relay.relayWindow(two, [win(11, [wt(t3)])], t2), null);
  assert.strictEqual(relay.relayWindow(one, [win(11, ['D:\\other']), win(12, [])], t2), null);
  assert.strictEqual(relay.relayWindow(one, [{ ...win(11, [wc]), kind: 'editor' }, win(process.pid, [wc])], t2), null);
  assert.strictEqual(relay.relayWindow(one, [], t2), null);
  assert.strictEqual(relay.relayWindow(one, [win(11, [wc])], null), null);
  ok('다른 작업의 세션·열린 작업이 여러 개인 scope 세션·무관한 폴더·자기 창으로는 보내지 않음');

  // ---- an Agents window takes requests, an editor window sends them
  const a = fakeVscode({ agents: true, focused: false, folders: [wc], commands: [SHOWN_SESSION_CMD] });
  const delivered = [];
  let accept = true;
  relay.start(a.ctx, { vscode: a.vs, deliver: async (r) => { delivered.push([r.taskId, r.prompt, r.prefill]); return accept; } });
  let me = windows.list();
  assert.deepStrictEqual(me.map((w) => [w.pid, w.kind, w.folders, w.focused, w.activeAt]), [[process.pid, 'agents', [wc], false, 0]]);
  const e = fakeVscode({ commands: [relay.OPEN_AGENTS_CMD] });
  // the same process plays both windows here: relayWindow leaves the own pid out, so name the window directly
  assert.strictEqual(relay.find(e.vs, one, t2), null);
  assert.strictEqual(relay.find(a.vs, one, t2), null);
  ok('Agents 창만 자신을 알림 (세션 폴더, 포커스). Agents 창에서는 다른 창을 찾지 않음');

  assert.strictEqual(await relay.send(e.vs, me[0], { task: t2, prompt: '[리뷰 중 요청] …' }), true);
  assert.deepStrictEqual(delivered, [['2-t', '[리뷰 중 요청] …', false]]);
  assert.deepStrictEqual(e.vs.ran, [[relay.OPEN_AGENTS_CMD, { source: 'svnwt' }]]);
  ok('편집기 창이 보낸 요청이 Agents 창에 전달되고, 그 창을 앞으로 가져옴');

  accept = false;
  e.vs.ran.length = 0;
  assert.strictEqual(await relay.send(e.vs, me[0], { task: t2, prompt: 'x', prefill: true }), false);
  assert.deepStrictEqual(delivered[1], ['2-t', 'x', true]);
  assert.deepStrictEqual(e.vs.ran, []);
  ok('Agents 창이 받지 않으면 (그새 다른 세션) 보낸 창이 직접 처리하도록 false, 창을 바꾸지 않음');

  const before = Date.now();
  a.vs.setFocus(true);
  me = windows.list();
  assert.ok(me[0].focused && me[0].activeAt >= before);
  a.vs.setFocus(false);
  a.vs.setFolders([wt(t3)]);
  me = windows.list();
  assert.deepStrictEqual([me[0].focused, me[0].folders, me[0].activeAt >= before], [false, [wt(t3)], true]);
  assert.strictEqual(a.ctx.workspaceState.get('svnwt.window.activeAt'), me[0].activeAt);
  ok('포커스가 바뀌거나 다른 세션을 보이면 다시 알림 (마지막으로 쓴 시각은 확장 호스트가 다시 시작해도 남음)');

  a.dispose();
  assert.deepStrictEqual(windows.list(), []);
  assert.strictEqual(await relay.send(e.vs, { pid: gone }, { task: t2, prompt: 'x' }), false);
  ok('창이 닫히면 파일이 없어지고, 닫힌 창으로 보낸 요청은 바로 false');

  // ---- which place was used last
  // another running process stands for the Agents window
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'ignore' });
  try {
    const theirs = (extra) => fs.writeFileSync(path.join(windows.dir(), `${other.pid}.json`), JSON.stringify({ pid: other.pid, kind: 'agents', folders: [wc], focused: false, activeAt: 500, ...extra }));
    theirs();
    relay.usedThere();
    let f = relay.find(e.vs, one, t2);
    assert.deepStrictEqual([f.win.pid, f.preferred], [other.pid, true]);
    relay.usedHere(600);
    assert.strictEqual(relay.find(e.vs, one, t2).preferred, false);
    theirs({ activeAt: 700 });
    assert.strictEqual(relay.find(e.vs, one, t2).preferred, true);
    relay.usedHere(800);
    theirs({ focused: true });
    assert.strictEqual(relay.find(e.vs, one, t2).preferred, true);
    theirs();
    assert.strictEqual(relay.find(e.vs, one, t2).preferred, false);
    relay.usedThere();
    assert.strictEqual(relay.find(e.vs, one, t2).preferred, true);
    assert.strictEqual(relay.find(e.vs, two, t2), null);
    assert.strictEqual(relay.find(e.vs, one, null), null);
  } finally { other.kill(); }
  ok('이 창의 채팅에 마지막으로 보낸 뒤에 Agents 창을 썼으면 Agents 창으로, 아니면 이 창으로 (입력창에서 고른 쪽이 그대로 유지됨)');

  await sleep(50);
  console.log(`window-relay: ${step} checks passed`);
}

main().then(() => {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force -ErrorAction SilentlyContinue'], { env: { ...process.env, T: HOME }, windowsHide: true });
}, (e) => { console.error('FAILED', e && e.stack); process.exitCode = 1; });
