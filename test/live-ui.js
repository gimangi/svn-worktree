'use strict';
require('./hide-windows');
/**
 * 자동 반영 in the window (src/ext/live.js) with a fake VS Code and the real service: an edit in a worktree reaches the
 * working copy through the watcher, a collision is told once with *전환*, *로컬에 반영* of a live task / a task kept
 * out, and turning the setting off takes everything out.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\live-ui.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-liveui-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const { createLive } = require('../src/core/live');
const { createLiveUi } = require('../src/ext/live');
const { taskRow, scopeWcState } = require('../src/ext/taskRow');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);
async function until(what, fn, ms = 20000) {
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
  const tw = (T, rel) => path.join(T.workPath, 'Web', rel);

  // fake VS Code
  const asked = [];
  const settings = { 'localApply.live': true };
  const cfgListeners = [];
  const commands = new Map();
  const bars = [];
  const focusListeners = [];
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
      setStatusBarMessage: () => {},
      createStatusBarItem: () => { const b = { shown: false, text: '', show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} }; bars.push(b); return b; },
      onDidChangeWindowState: (l) => { focusListeners.push(l); return { dispose() {} }; },
      showQuickPick: async () => undefined,
    },
    commands: { registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; }, executeCommand: async () => {} },
  };
  const subs = [];
  const legacy = [];
  const ui = createLiveUi({
    vscode, service: s, live: createLive(s), refreshAll: () => {}, log: () => {}, output: { appendLine() {}, show() {} },
    withCancel: (_t, fn) => fn({}), unlessStale: (q, gone) => Promise.resolve(q).then((a) => (a && !gone(a) ? a : undefined)), applyLegacy: async (x) => { legacy.push(x.id); },
  });

  const T1 = await s.createTask(scope.id, { title: 'one' });
  const T2 = await s.createTask(scope.id, { title: 'two' });
  ui.start({ subscriptions: subs });

  // 1) the agent writes in the worktree: on the working copy shortly after, with no commit
  W(tw(T1, 'A.cs'), 'A one\r\n');
  await until('T1 on the working copy', () => fs.existsSync(f('A.cs')) && R(f('A.cs')) === 'A one\r\n');
  W(tw(T2, 'B.cs'), 'B two\r\n');
  await until('T2 too', () => R(f('B.cs')) === 'B two\r\n');
  ui.tick();
  const bar = bars[0];
  assert(bar && bar.shown && /#1 #2|#\d+ #\d+/.test(bar.text), bar && bar.text);
  const tasks = s.listTasks({ scope: scope.id });
  const row = taskRow(s, s.resolveScope(scope.id), s.resolveTask(T1.id).task, tasks, scopeWcState(s, scope.id));
  assert(/로컬 반영됨/.test(row.description), row.description);
  assert(/\.live$/.test(row.contextValue), row.contextValue); // no 로컬에 반영 button on its row (package.json menus)
  ok('worktree edits of two tasks reach the working copy through the watcher; tree row and status bar say so');

  // 2) T2 changes T1's file: kept out, told once, 전환 switches
  W(tw(T2, 'A.cs'), 'A two\r\n');
  const note = await until('collision notice', () => asked.find((a) => /같은 파일을 변경해 로컬에 반영하지 않았습니다/.test(a.message)));
  assert(note.message.startsWith(`#${T2.no}: #${T1.no} 작업과`), note.message);
  assert.deepStrictEqual(note.buttons, ['전환', '리뷰 열기']);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert.strictEqual(R(f('B.cs')), 'B.cs base\r\n', 'T2 went out whole');
  const row2 = taskRow(s, s.resolveScope(scope.id), s.resolveTask(T2.id).task, s.listTasks({ scope: scope.id }), scopeWcState(s, scope.id));
  assert(row2.description.includes(`충돌: #${T1.no}`), row2.description);
  assert(!/\.live/.test(row2.contextValue), row2.contextValue); // kept out: 로컬에 반영 stays, it is the switch
  note.answer('전환');
  const done = await until('switched', () => asked.find((a) => a.message === `#${T2.no} 로컬에 반영했습니다. #${T1.no} 작업은 같은 파일을 변경해 뺐습니다.`));
  assert.deepStrictEqual(done.buttons, ['빌드']);
  assert.strictEqual(R(f('A.cs')), 'A two\r\n');
  assert.strictEqual(R(f('B.cs')), 'B two\r\n');
  ok('a collision is told with 전환, and 전환 puts the task in and the other out');

  // 3) 로컬에 반영 of the live task: says so; of the task kept out: switches back
  asked.length = 0;
  const p = ui.applyFirst(s.resolveTask(T2.id).task);
  const info = await until('already live', () => asked.find((a) => /로컬에 반영돼 있습니다/.test(a.message)));
  info.answer(undefined);
  assert.strictEqual(await p, true);
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T1.id).task), true);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert.strictEqual(R(f('B.cs')), 'B.cs base\r\n');
  ok('로컬에 반영 of a task kept out switches to it');

  // 3b) the user reverts the live file in the working copy (TortoiseSVN) and comes back to the window: the row offers
  //     로컬에 반영 again, and it puts the file again instead of saying it is there
  const rowOf = (T) => taskRow(s, s.resolveScope(scope.id), s.resolveTask(T.id).task, s.listTasks({ scope: scope.id }), scopeWcState(s, scope.id));
  assert(/\.live$/.test(rowOf(T1).contextValue), rowOf(T1).contextValue);
  await ui.takeBack(s.resolveTask(T2.id).task); // else T2, kept out by T1, would come in with its A.cs
  svn('revert', f('A.cs'));
  for (const l of focusListeners) l({ focused: true });
  await until('the revert is seen', () => !/\.live/.test(rowOf(T1).contextValue));
  assert(!/로컬 반영됨/.test(rowOf(T1).description), rowOf(T1).description);
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n', 'not put again without being asked');
  asked.length = 0;
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T1.id).task), true);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert(asked.some((a) => a.message === `#${T1.no} 로컬에 반영했습니다.`) && !asked.some((a) => /반영돼 있습니다/.test(a.message)), JSON.stringify(asked.map((a) => a.message)));
  // reverted, and 로컬에 반영 run before any sync saw it (command palette, an agent): the same
  svn('revert', f('A.cs'));
  asked.length = 0;
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T1.id).task), true);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert(!asked.some((a) => /반영돼 있습니다/.test(a.message)), JSON.stringify(asked.map((a) => a.message)));
  assert(/\.live$/.test(rowOf(T1).contextValue), rowOf(T1).contextValue);
  // reverted once more, the window keeps its focus (svn revert from a terminal): seen by the next check
  svn('revert', f('A.cs'));
  await until('the second revert is seen', () => !/\.live/.test(rowOf(T1).contextValue));
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T1.id).task), true);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  ok('a live file reverted in the working copy: 로컬에 반영 is offered again and puts it back');

  // 4) the user's own local change in the way: 로컬에 반영 goes to the flow that sets local changes aside
  W(f('C.cs'), 'C mine\r\n');
  W(tw(T2, 'C.cs'), 'C two\r\n');
  await sleep(2000);
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T2.id).task), true);
  assert.deepStrictEqual(legacy, [T2.id]);
  assert.strictEqual(R(f('C.cs')), 'C mine\r\n');
  ok('a task in the way of a local change goes to the 로컬 반영 that sets local changes aside');

  // 5) turned off: every task out, the local change stays
  await vscode.workspace.getConfiguration().update('localApply.live', false);
  await until('cleared', () => R(f('A.cs')) === 'A.cs base\r\n');
  assert.strictEqual(R(f('C.cs')), 'C mine\r\n');
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T1.id).task), false, 'off: the old 로컬 반영');
  ok('turning it off takes every task out');

  for (const x of subs) x.dispose();
  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
