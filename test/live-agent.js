'use strict';
require('./hide-windows');
/**
 * 자동 반영 from an agent (the MCP tools svnwt_live_state / _apply / _take_back / _set) with a window beside it (fake
 * VS Code, src/ext/live.js): what is on the working copy, a switch the user is asked about (예 / 아니요 / 항상) and one
 * the user told the agent to make, taking a task out, turning the setting off and on, and no window open.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\live-agent.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-liveagent-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const { createLive } = require('../src/core/live');
const { createLiveUi } = require('../src/ext/live');
const { callTool, handle } = require('../src/mcp/server'); // the MCP server: a service of its own, as in its own process
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);
async function until(what, fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}

async function main() {
  const t = await env.detect(true);
  const SVN = t.svn.path;
  const svn = (...a) => execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const web = path.join(wc, 'trunk', 'Web');
  const f = (rel) => path.join(web, rel);
  for (const x of ['A.cs', 'B.cs', 'C.cs']) W(f(x), `${x} base\r\n`);
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const live = createLive(s);
  const tw = (T, rel) => path.join(T.workPath, 'Web', rel);

  // the window (fake VS Code)
  const asked = [];
  const bar = [];
  const settings = { 'localApply.live': true };
  const cfgListeners = [];
  const vscode = {
    workspace: {
      getConfiguration: () => ({ get: (k) => settings[k], update: async (k, v) => { settings[k] = v; for (const l of cfgListeners) l({ affectsConfiguration: (x) => x === `svnwt.${k}` }); } }),
      onDidChangeConfiguration: (l) => { cfgListeners.push(l); return { dispose() {} }; },
      onDidSaveTextDocument: () => ({ dispose() {} }),
    },
    ConfigurationTarget: { Global: 1 },
    StatusBarAlignment: { Left: 1 },
    QuickPickItemKind: { Separator: -1 },
    window: {
      showInformationMessage: (message, ...rest) => new Promise((resolve) => { asked.push({ message, buttons: rest.filter((x) => typeof x === 'string'), answer: resolve }); }),
      showWarningMessage: (message, ...rest) => new Promise((resolve) => { asked.push({ message, buttons: rest.filter((x) => typeof x === 'string'), answer: resolve, warn: true }); }),
      setStatusBarMessage: (m) => { bar.push(m); },
      createStatusBarItem: () => ({ text: '', show() {}, hide() {}, dispose() {} }),
      onDidChangeWindowState: () => ({ dispose() {} }),
      showQuickPick: async () => undefined,
    },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  const subs = [];
  const ui = createLiveUi({
    vscode, service: s, live, refreshAll: () => {}, log: () => {}, output: { appendLine() {}, show() {} },
    withCancel: (_t, fn) => fn({}), unlessStale: (q, gone) => Promise.resolve(q).then((a) => (a && !gone(a) ? a : undefined)), applyLegacy: async () => {},
  });
  // the window looks at the requests every few seconds: here on every poll
  const windowSees = (what, fn, ms) => until(what, () => { ui.tick(); return fn(); }, ms);
  const question = (re) => asked.find((a) => !a.done && re.test(a.message));
  const answer = (q, a) => { q.done = true; q.answer(a); };

  const T1 = await s.createTask(scope.id, { title: 'one' });
  const T2 = await s.createTask(scope.id, { title: 'two' });
  const T3 = await s.createTask(scope.id, { title: 'three' });
  ui.start({ subscriptions: subs });
  W(tw(T1, 'A.cs'), 'A one\r\n');
  W(tw(T2, 'B.cs'), 'B two\r\n');
  await until('T1 and T2 on the working copy', () => R(f('A.cs')) === 'A one\r\n' && R(f('B.cs')) === 'B two\r\n');
  W(tw(T3, 'A.cs'), 'A three\r\n');
  await until('T3 waits for the file T1 has', () => { const x = live.taskState(T3.id); return x && x.state === 'live' && x.wait === 1; });

  // 1) what the agent sees
  const names = (await handle({ id: 1, method: 'tools/list' })).tools.map((x) => x.name);
  for (const x of ['svnwt_live_state', 'svnwt_live_apply', 'svnwt_live_take_back', 'svnwt_live_set']) assert(names.includes(x), x);
  let r = await callTool('svnwt_live_state', {});
  assert.strictEqual(r.enabled, true);
  assert.deepStrictEqual(r.scopes[0].live.map((x) => [x.no, x.files, x.waiting]), [[T1.no, 1, undefined], [T2.no, 1, undefined], [T3.no, 0, 1]], JSON.stringify(r));
  assert.deepStrictEqual(r.scopes[0].out, []);
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.strictEqual(r.task.state, 'live');
  assert(/nothing to request or release/.test(r.next), r.next);
  r = await callTool('svnwt_live_state', { task: String(T3.no) });
  assert.deepStrictEqual([r.task.state, r.task.notOnWorkingCopy], ['partial', [{ file: 'Web/A.cs', heldBy: `#${T1.no}` }]], JSON.stringify(r));
  assert(/svnwt_live_apply moves/.test(r.next) && !/held by "local"/.test(r.next), r.next);
  ok('svnwt_live_state: the tasks on the working copy, and which files of a task another task has');

  // 2) a switch the agent thinks of itself: the user is asked, and may say no
  let p = callTool('svnwt_live_apply', { task: T3.id, timeoutSec: 60 });
  let q = await windowSees('the question', () => question(/^에이전트가 /));
  assert.strictEqual(q.message, `에이전트가 #${T3.no} "three" 작업을 로컬에 반영하려고 합니다. #${T1.no} 작업과 겹치는 파일 1개를 이 작업으로 반영합니다 (A.cs). 반영할까요?`);
  assert.deepStrictEqual(q.buttons, ['예', '아니요', '항상']);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n', 'nothing switched before the answer');
  answer(q, '아니요');
  r = await p;
  assert.deepStrictEqual([r.ok, r.state, r.reason], [false, 'rejected', '사용자가 거절했습니다.'], JSON.stringify(r));
  assert(/said no/.test(r.next));
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  p = callTool('svnwt_live_apply', { task: T3.id });
  q = await windowSees('the question again', () => question(/^에이전트가 /));
  answer(q, '예');
  r = await p;
  assert.deepStrictEqual([r.ok, r.state, r.tookOut.map((x) => [x.no, x.files])], [true, 'live', [[T1.no, ['Web/A.cs']]]], JSON.stringify(r));
  assert(/files moved over from: #\d+ \(Web\/A\.cs\)/.test(r.next), r.next);
  assert.strictEqual(R(f('A.cs')), 'A three\r\n');
  assert.strictEqual(R(f('B.cs')), 'B two\r\n', 'the task that does not collide stays');
  ok('svnwt_live_apply without the user\'s word: asked in the window (예 / 아니요 / 항상), no = nothing changes, yes = switched');

  // 3) the user told the agent: no question
  const before = asked.length;
  r = await callTool('svnwt_live_apply', { task: T1.id, userAsked: true });
  assert.deepStrictEqual([r.ok, r.state, r.tookOut.map((x) => x.no)], [true, 'live', [T3.no]], JSON.stringify(r));
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert.strictEqual(asked.length, before, 'no question');
  r = await callTool('svnwt_live_apply', { task: T1.id });
  assert.deepStrictEqual([r.ok, r.state, r.tookOut], [true, 'live', []], 'already there: nothing to ask');
  ok('svnwt_live_apply with userAsked switches at once; a task already in needs no question');

  // 4) take a task out; putting it back unasked is the user's to allow
  r = await callTool('svnwt_live_take_back', { task: T2.id });
  assert(r.ok && r.stash === null, JSON.stringify(r));
  assert.strictEqual(R(f('B.cs')), 'B.cs base\r\n');
  r = await callTool('svnwt_live_state', { task: T2.id });
  assert.deepStrictEqual([r.task.state, r.task.by], ['out', 'user']);
  p = callTool('svnwt_live_apply', { task: T2.id });
  q = await windowSees('the question for a task the user took out', () => question(/^에이전트가 로컬에서 뺀/));
  assert.strictEqual(q.message, `에이전트가 로컬에서 뺀 #${T2.no} "two" 작업을 다시 반영하려고 합니다. 반영할까요?`);
  answer(q, '예');
  r = await p;
  assert(r.ok, JSON.stringify(r));
  assert.strictEqual(R(f('B.cs')), 'B two\r\n');
  ok('svnwt_live_take_back takes the task out; an agent putting it back by itself is asked about');

  // 5) 항상 (the setting of the agents' 로컬 반영 requests): no question
  settings['localApply.agentRequests'] = 'always';
  p = callTool('svnwt_live_apply', { task: T3.id });
  await windowSees('switched without a question', () => R(f('A.cs')) === 'A three\r\n');
  r = await p;
  assert(r.ok && !question(/^에이전트가 /), JSON.stringify(r));
  settings['localApply.agentRequests'] = 'ask';
  ok('with svnwt.localApply.agentRequests = always the switch is made without asking');

  // 6) the user's own local change in the way: replaced only after a yes in the window, also when the agent says the
  // user asked and with 항상; the user's version goes to the 보관본 list and comes back when the task leaves the file
  W(f('C.cs'), 'C mine\r\n');
  W(tw(T2, 'C.cs'), 'C two\r\n');
  await until('T2 waits for the file the user changed', () => { const x = live.taskState(T2.id); return x && x.state === 'live' && x.waiting['Web/C.cs'] === 'local'; });
  r = await callTool('svnwt_live_state', { task: T2.id });
  assert.deepStrictEqual([r.task.state, r.task.notOnWorkingCopy], ['partial', [{ file: 'Web/C.cs', heldBy: 'local' }]], JSON.stringify(r));
  assert(/svnwt_live_apply takes those/.test(r.next) && !/svnwt_live_apply moves/.test(r.next) && !/svnwt_test_request/.test(r.next), r.next);
  settings['localApply.agentRequests'] = 'always';
  p = callTool('svnwt_live_apply', { task: T2.id, userAsked: true });
  q = await windowSees('the question about the local change', () => question(/^에이전트가 /));
  assert.strictEqual(q.message, `에이전트가 #${T2.no} "two" 작업을 로컬에 반영하려고 합니다. 내 로컬 변경과 겹치는 파일 1개를 이 작업으로 반영합니다 (C.cs). 내 변경은 보관본에 둡니다. 반영할까요?`);
  assert.deepStrictEqual(q.buttons, ['예', '아니요']);
  assert.strictEqual(R(f('C.cs')), 'C mine\r\n', 'not replaced before the answer');
  answer(q, '아니요');
  r = await p;
  assert.deepStrictEqual([r.ok, r.state, r.localFiles], [false, 'rejected', ['Web/C.cs']], JSON.stringify(r));
  assert.strictEqual(R(f('C.cs')), 'C mine\r\n');
  settings['localApply.agentRequests'] = 'never';
  r = await (p = callTool('svnwt_live_apply', { task: T2.id }), windowSees('refused by the setting', async () => (live.requestItem((JSON.parse(R(path.join(process.env.SVNWT_HOME, 'live-control.json'))).items.slice(-1)[0] || {}).id).status === 'rejected')), p);
  assert.deepStrictEqual([r.state, R(f('C.cs'))], ['rejected', 'C mine\r\n'], JSON.stringify(r));
  settings['localApply.agentRequests'] = 'ask';
  // a local change made while the question is open is not covered by the yes: nothing is replaced, the agent asks again
  p = callTool('svnwt_live_apply', { task: T2.id });
  q = await windowSees('the question again', () => question(/^에이전트가 /));
  W(f('D.cs'), 'D mine\r\n');
  W(tw(T2, 'D.cs'), 'D two\r\n');
  await until('T2 waits for that file too', () => (live.taskState(T2.id).waiting || {})['Web/D.cs'] === 'local');
  answer(q, '예');
  r = await p;
  assert.deepStrictEqual([r.ok, r.state, r.reason, R(f('C.cs')), R(f('D.cs'))], [false, 'failed', '그 사이 다른 파일에도 로컬 변경이 생겼습니다.', 'C mine\r\n', 'D mine\r\n'], JSON.stringify(r));
  fs.unlinkSync(tw(T2, 'D.cs'));
  fs.unlinkSync(f('D.cs'));
  p = callTool('svnwt_live_apply', { task: T2.id });
  q = await windowSees('the question once more', () => question(/^에이전트가 /));
  assert(/파일 1개를 이 작업으로 반영합니다 \(C\.cs\)/.test(q.message), q.message);
  answer(q, '예');
  r = await p;
  assert.deepStrictEqual([r.ok, r.state, r.setAside], [true, 'live', ['Web/C.cs']], JSON.stringify(r));
  assert(/보관본/.test(r.next) && r.localTest && /svnwt_task_attach_screenshots/.test(r.localTest.how), r.next);
  assert.strictEqual(R(f('C.cs')), 'C two\r\n');
  assert(bar.some((m) => /내 변경은 보관본에 있습니다/.test(m)), JSON.stringify(bar));
  assert.strictEqual(s.listSaved(scope.id).length, 1);
  // the task leaves the file: the user's version is back
  fs.copyFileSync(path.join(T1.workPath, 'Web', 'C.cs'), tw(T2, 'C.cs'));
  await until('the user\'s change is back', () => R(f('C.cs')) === 'C mine\r\n');
  assert.strictEqual(s.listSaved(scope.id).length, 0);
  ok('a local change in the way: the user is asked in the window every time (예 / 아니요); yes = the task takes the file and the user\'s version waits in the 보관본 list');

  // 7) off: the window changes the setting and takes every task out
  p = callTool('svnwt_live_set', { on: false });
  await windowSees('the setting is off', () => settings['localApply.live'] === false);
  r = await p;
  assert.deepStrictEqual([r.ok, r.enabled, r.changed], [true, false, true], JSON.stringify(r));
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n', 'every task is out when the agent hears it');
  assert.strictEqual(R(f('C.cs')), 'C mine\r\n');
  assert(bar.includes('에이전트 요청으로 자동 반영을 껐습니다'), JSON.stringify(bar));
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.deepStrictEqual([r.enabled, r.task.state], [false, 'off']);
  assert.strictEqual((await callTool('svnwt_live_apply', { task: T1.id, userAsked: true })).state, 'off');
  assert.strictEqual((await callTool('svnwt_live_take_back', { task: T1.id })).state, 'off');
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n', 'nothing goes in while it is off');
  r = await callTool('svnwt_live_set', { on: false });
  assert.deepStrictEqual([r.ok, r.changed], [true, false]);
  ok('svnwt_live_set off: setting changed by the window, tasks out; the other tools say it is off');

  // 8) on again
  p = callTool('svnwt_live_set', { on: true });
  await windowSees('the setting is on', () => settings['localApply.live'] === true);
  r = await p;
  assert.deepStrictEqual([r.ok, r.enabled, r.changed], [true, true, true], JSON.stringify(r));
  await until('tasks back on the working copy', () => R(f('A.cs')) !== 'A.cs base\r\n');
  assert.strictEqual((await callTool('svnwt_live_state', {})).enabled, true);
  ok('svnwt_live_set on: the tasks come back');

  // 9) no window: the request waits, the agent is told, and the next window takes it
  for (const x of subs) x.dispose();
  r = await callTool('svnwt_live_set', { on: false, timeoutSec: 2 });
  assert.deepStrictEqual([r.ok, r.state, r.enabled], [false, 'queued', true], JSON.stringify(r));
  assert(/window with svnwt must be open/.test(r.next));
  // a window that took a request and went away: it waits again
  const file = path.join(process.env.SVNWT_HOME, 'live-control.json');
  const c = JSON.parse(R(file));
  Object.assign(c.items.find((x) => x.id === r.request), { status: 'asking', pid: 99999999 });
  fs.writeFileSync(file, JSON.stringify(c));
  p = callTool('svnwt_live_set', { on: false, timeoutSec: 30 });
  await windowSees('a window opened later turns it off', () => settings['localApply.live'] === false);
  r = await p;
  assert.deepStrictEqual([r.ok, r.enabled], [true, false], JSON.stringify(r));
  ok('with no window the request waits; a request left by a closed window is taken up by the next one');

  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
