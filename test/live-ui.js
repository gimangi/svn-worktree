'use strict';
require('./hide-windows');
/**
 * 자동 반영 in the window (src/ext/live.js) with a fake VS Code and the real service: an edit in a worktree reaches the
 * working copy through the watcher, a collision is told once (the rest of the task is in), the 로컬 반영 screen
 * (src/ext/livePanel.js) shows who has which file and picks, *로컬에 반영* opens it, it shows one scope under the
 * scope's name (every scope is its own command), and turning the setting off takes everything out.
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
const { client, ICONS } = require('../src/ext/livePanel');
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
    ViewColumn: { Active: -1 },
    Uri: { file: (p) => ({ fsPath: p }) },
    StatusBarAlignment: { Left: 1 },
    QuickPickItemKind: { Separator: -1 },
    window: {
      showInformationMessage: (message, ...rest) => new Promise((resolve) => { asked.push({ message, buttons: rest.filter((x) => typeof x === 'string'), answer: resolve }); }),
      showWarningMessage: (message, ...rest) => new Promise((resolve) => { asked.push({ message, buttons: rest.filter((x) => typeof x === 'string'), answer: resolve, warn: true }); }),
      setStatusBarMessage: () => {},
      createStatusBarItem: () => { const b = { shown: false, text: '', show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} }; bars.push(b); return b; },
      onDidChangeWindowState: (l) => { focusListeners.push(l); return { dispose() {} }; },
      showQuickPick: async () => undefined,
      createWebviewPanel: (type, title) => {
        const p = {
          type, title, visible: true, posted: [], shown: 1, webview: { html: '', postMessage(m) { p.posted.push(m); return Promise.resolve(true); }, onDidReceiveMessage: () => ({ dispose() {} }) },
          reveal() { p.shown++; }, onDidDispose: () => ({ dispose() {} }), onDidChangeViewState: () => ({ dispose() {} }),
        };
        panels.push(p);
        return p;
      },
    },
    commands: { registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; }, executeCommand: async (id, ...a) => { ran.push([id, ...a]); } },
  };
  const panels = [];
  const ran = [];
  const subs = [];
  const live = createLive(s);
  const ui = createLiveUi({
    vscode, service: s, live, refreshAll: () => {}, log: (m) => { if (process.env.SVNWT_TEST_LOG) console.log('   log:', m); }, output: { appendLine() {}, show() {} },
    withCancel: (_t, fn) => fn({}), unlessStale: (q, gone) => Promise.resolve(q).then((a) => (a && !gone(a) ? a : undefined)), openTaskFile: async (id, rel) => { ran.push(['diff', id, rel]); return true; },
    onCommitted: (c) => committedSeen.push(c),
  });
  const committedSeen = [];

  const T1 = await s.createTask(scope.id, { title: 'one' });
  const T2 = await s.createTask(scope.id, { title: 'two' });
  ui.start({ subscriptions: subs });

  // 1) the agent writes in the worktree: on the working copy shortly after, with no commit
  W(tw(T1, 'A.cs'), 'A one\r\n');
  await until('T1 on the working copy', () => fs.existsSync(f('A.cs')) && R(f('A.cs')) === 'A one\r\n');
  W(tw(T2, 'B.cs'), 'B two\r\n');
  await until('T2 too', () => R(f('B.cs')) === 'B two\r\n');
  // (the file is there before the record says so: the sync puts it into the task's changelist in between)
  await until('both in the status bar', () => { ui.tick(); return bars[0] && /#\d+ #\d+/.test(bars[0].text); });
  const bar = bars[0];
  assert(bar && bar.shown && /#1 #2|#\d+ #\d+/.test(bar.text), bar && bar.text);
  const tasks = s.listTasks({ scope: scope.id });
  const row = taskRow(s, s.resolveScope(scope.id), s.resolveTask(T1.id).task, tasks, scopeWcState(s, scope.id));
  // whole on the working copy: 커밋 준비됨 by itself, nothing was pressed
  assert(/커밋 준비됨/.test(row.description), row.description);
  assert(/\.live\.ready$/.test(row.contextValue), row.contextValue); // no 로컬에 반영 / 커밋 준비 button on its row (package.json menus)
  ok('worktree edits of two tasks reach the working copy through the watcher; tree row and status bar say so');

  // 2) T2 changes T1's file too: that file waits, the rest of T2 stays in; told once
  const rowOf = (T) => taskRow(s, s.resolveScope(scope.id), s.resolveTask(T.id).task, s.listTasks({ scope: scope.id }), scopeWcState(s, scope.id));
  W(tw(T2, 'A.cs'), 'A two\r\n');
  const note = await until('collision notice', () => asked.find((x) => /겹치는 파일 1개는 반영하지 않았습니다/.test(x.message)));
  assert.strictEqual(note.message, `#${T2.no}: #${T1.no} 작업과 겹치는 파일 1개는 반영하지 않았습니다 (A.cs).`);
  assert.deepStrictEqual(note.buttons, [`#${T2.no} 파일로 반영`, '로컬 반영 보기']);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert.strictEqual(R(f('B.cs')), 'B two\r\n', 'the rest of T2 stays on the working copy');
  assert(rowOf(T2).description.includes('일부 반영 1/2'), rowOf(T2).description);
  assert(/\.live$/.test(rowOf(T2).contextValue), rowOf(T2).contextValue);
  ui.tick();
  // one scope has tasks there: the status bar item opens that scope
  assert(/\$\(warning\) 1$/.test(bar.text), bar.text);
  assert.deepStrictEqual(bar.command, { command: 'svnwt.liveBoard', title: '로컬 반영 보기', arguments: [{ scope: { id: scope.id } }] });
  ok('a file two tasks change waits for the user, told once; the rest of the task is in, row and status bar say so');

  // 3) the 로컬 반영 screen: who has which file; a click on the waiting cell moves that file alone
  note.answer('로컬 반영 보기');
  const panel = await until('the screen opens', () => panels[0]);
  const board = ui._board;
  const shown = () => panel.posted[panel.posted.length - 1].data;
  const fileOf = (rel) => shown().boards[0].files.find((x) => x.rel === rel);
  await board._message({ type: 'ready' });
  assert.strictEqual(shown().focus, T2.id);
  assert.deepStrictEqual([fileOf('Web/A.cs').cells, fileOf('Web/A.cs').contested, fileOf('Web/B.cs').cells], [{ [T1.id]: 'in', [T2.id]: 'wait' }, true, { [T2.id]: 'in' }]);
  assert.deepStrictEqual(shown().boards[0].tasks.map((x) => [x.no, x.state, x.in, x.total]), [[T1.no, 'live', 1, 1], [T2.no, 'part', 1, 2]]);
  await board._message({ type: 'pick', task: T2.id, rel: 'Web/A.cs' });
  assert.strictEqual(R(f('A.cs')), 'A two\r\n');
  assert.deepStrictEqual(fileOf('Web/A.cs').cells, { [T1.id]: 'wait', [T2.id]: 'in' });
  assert.strictEqual(shown().note.text, `A.cs: #${T2.no} 작업으로 반영했습니다.`);
  assert(rowOf(T1).description.includes('반영 대기') && /\.liveoff$/.test(rowOf(T1).contextValue), JSON.stringify(rowOf(T1)));
  await board._message({ type: 'win', task: T1.id });
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  await board._message({ type: 'openDiff', task: T1.id, rel: 'Web/A.cs' });
  assert.deepStrictEqual(ran[ran.length - 1], ['diff', T1.id, 'Web/A.cs']);
  // the page itself: drawn from what was sent, with a stand-in for the DOM
  const draw = (d) => {
    const root = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
    const listeners = [];
    const g = global;
    const keep = [g.acquireVsCodeApi, g.document, g.window, g.setInterval];
    g.acquireVsCodeApi = () => ({ postMessage() {} });
    g.document = { getElementById: () => root, body: { classList: { add() {}, remove() {}, contains: () => false } } };
    g.window = { addEventListener: (_n, l) => listeners.push(l) };
    g.setInterval = () => 0;
    try {
      client(ICONS);
      listeners[0]({ data: { type: 'data', data: JSON.parse(JSON.stringify(d)) } });
    } finally { [g.acquireVsCodeApi, g.document, g.window, g.setInterval] = keep; }
    return root.innerHTML;
  };
  {
    const html = draw(shown());
    assert(!/누르면|여기에 표시/.test(html), html); // a tooltip names what the click does; no how-to lines
    for (const x of [`#${T1.no} one`, `#${T2.no} two`, '일부 반영 1/2', '커밋 준비됨 1', 'data-act="pick"', 'data-act="solo"', 'data-act="win"', 'class="contested"', '충돌 파일', '자동 반영 끄기']) assert(html.includes(x), `${x}\n${html}`);
    assert(!/data-act="(commit|cancelCommit)"/.test(html), 'no 커밋 준비 / 커밋 준비 취소 on the screen');
    assert.strictEqual((html.match(/data-act="pick"/g) || []).length, 1);
  }
  ok('the screen shows who has which file; picking a task for a file moves that file alone, either way');

  // 3a) one task alone, and every task again (the choice for A.cs is still T1)
  await board._message({ type: 'solo', task: T2.id });
  assert.deepStrictEqual([R(f('A.cs')), R(f('B.cs'))], ['A two\r\n', 'B two\r\n']);
  assert.deepStrictEqual([shown().boards[0].solo, shown().boards[0].tasks.map((x) => x.state)], [T2.id, ['out', 'live']]);
  assert(rowOf(T1).description.includes('로컬에서 뺌') && /\.liveoff$/.test(rowOf(T1).contextValue), JSON.stringify(rowOf(T1)));
  ui.tick();
  assert(bar.text.startsWith('$(target)'), bar.text);
  await board._message({ type: 'soloOff', scope: scope.id });
  assert.deepStrictEqual([R(f('A.cs')), R(f('B.cs'))], ['A one\r\n', 'B two\r\n']);
  ok('one task alone on the working copy, then every task again as it was');

  // 3b) 로컬에 반영 (command palette, a chat command) while 자동 반영 is on: the screen, nothing changes by itself
  asked.length = 0;
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T2.id).task), true);
  assert.deepStrictEqual([asked.length, panel.shown, shown().focus, R(f('A.cs'))], [0, 2, T2.id, 'A one\r\n']);
  // the user reverts the live file in the working copy (TortoiseSVN) and comes back to the window: seen, not put again
  await board._message({ type: 'takeBack', task: T2.id }); // else T2, which waits for A.cs, would come in with it
  assert.strictEqual(R(f('B.cs')), 'B.cs base\r\n');
  svn('revert', f('A.cs'));
  for (const l of focusListeners) l({ focused: true });
  await until('the revert is seen', () => /\.liveoff$/.test(rowOf(T1).contextValue));
  assert(rowOf(T1).description.includes('로컬에서 뺌'), rowOf(T1).description);
  assert.strictEqual(R(f('A.cs')), 'A.cs base\r\n', 'not put again without being asked');
  // 로컬에 반영 of it: put again
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T1.id).task), true);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  // reverted, and 로컬에 반영 run before any sync saw it: the same
  svn('revert', f('A.cs'));
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T1.id).task), true);
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  assert(/\.live(\.ready)?$/.test(rowOf(T1).contextValue), rowOf(T1).contextValue);
  // reverted once more, the window keeps its focus (svn revert from a terminal): seen by the next check; 다시 반영 on the screen
  svn('revert', f('A.cs'));
  await until('the second revert is seen', () => /\.liveoff$/.test(rowOf(T1).contextValue));
  await board._message({ type: 'putBack', task: T1.id });
  assert.strictEqual(R(f('A.cs')), 'A one\r\n');
  ok('로컬에 반영 opens the screen; a file reverted in the working copy is not put again until asked');

  // 4) the user's own local change in the way: the file stays the user's until picked on the screen; the user's version is kept
  await board._message({ type: 'putBack', task: T2.id });
  W(f('C.cs'), 'C mine\r\n');
  W(tw(T2, 'C.cs'), 'C two\r\n');
  const note2 = await until('local collision notice', () => asked.find((x) => /로컬 변경과 겹치는 파일 1개/.test(x.message)));
  assert.deepStrictEqual(note2.buttons, ['로컬 반영 보기']);
  assert.strictEqual(R(f('C.cs')), 'C mine\r\n');
  await board._message({ type: 'ready' });
  assert.deepStrictEqual([fileOf('Web/C.cs').cells, fileOf('Web/C.cs').local], [{ [T2.id]: 'wait' }, 'in']);
  await board._message({ type: 'pick', task: T2.id, rel: 'Web/C.cs' });
  assert.strictEqual(R(f('C.cs')), 'C two\r\n');
  assert.deepStrictEqual([fileOf('Web/C.cs').local, shown().note.text], ['saved', `C.cs: #${T2.no} 작업으로 반영했습니다. 내 변경은 보관본에 있습니다.`]);
  await board._message({ type: 'pickLocal', scope: scope.id, rel: 'Web/C.cs' });
  assert.strictEqual(R(f('C.cs')), 'C mine\r\n');
  assert.strictEqual(shown().note.text, 'C.cs: 내 변경으로 되돌렸습니다.');
  ok('a file the user changed locally stays the user\'s; picked for a task and back on the screen');

  // 4b) collisions while a notice is still up: kept, then one notice for all of them
  {
    const T3 = await s.createTask(scope.id, { title: 'three' });
    const T4 = await s.createTask(scope.id, { title: 'four' });
    note2.answer(undefined); // the notice of step 4 was still up
    asked.length = 0;
    W(tw(T3, 'B.cs'), 'B three\r\n');
    const first = await until('a notice', () => asked.find((x) => x.message.startsWith(`#${T3.no}: #${T2.no} 작업과 겹치는 파일 1개`)));
    W(tw(T4, 'B.cs'), 'B four\r\n');
    W(tw(T4, 'D.cs'), 'D four\r\n');
    await until('D.cs of #4 is in', () => fs.existsSync(f('D.cs')) && R(f('D.cs')) === 'D four\r\n');
    W(tw(T3, 'D.cs'), 'D three\r\n');
    await until('both wait', () => { const a = live.taskState(T3.id); const b = live.taskState(T4.id); return a && a.wait === 2 && b && b.wait === 1; });
    await sleep(500);
    assert.strictEqual(asked.length, 1, JSON.stringify(asked.map((x) => x.message)));
    first.answer(undefined);
    const many = await until('one notice for the rest', () => asked.find((x) => x.message.startsWith('작업 2개')));
    assert.strictEqual(many.message, `작업 2개(#${T3.no}, #${T4.no}): 겹치는 파일 2개는 반영하지 않았습니다.`);
    assert.deepStrictEqual([many.buttons, asked.length], [['로컬 반영 보기'], 2]);
    many.answer(undefined);
    await s.removeTask(T3.id, { force: true });
    await s.removeTask(T4.id, { force: true });
  }
  ok('collisions while a notice is up are kept and told as one notice');

  // 4c) two scopes: the screen is one scope's (the task's, the scope row's), under the scope's name and not the
  //     folder's; every scope is its own command and leaves out a scope with nothing there
  {
    assert.deepStrictEqual([shown().view, panel.title, shown().boards.map((b) => b.name)], [scope.id, `로컬 반영: ${scope.id}`, [scope.id]]);
    W(path.join(wc, 'rel', 'Web', 'X.cs'), 'X base\r\n');
    svn('add', path.join(wc, 'rel'));
    svn('commit', '-m', 'rel', path.join(wc, 'rel')); // not the working copy whole: trunk has the tasks' files in it
    svn('update', path.join(wc, 'rel'));
    const erp = (await s.initScope(path.join(wc, 'rel'), { name: 'erp' })).scope;
    assert.strictEqual(erp.id, 'erp');
    const open = commands.get('svnwt.liveBoard');
    const all = commands.get('svnwt.liveBoardAll');
    // nothing of the new scope is there yet
    open({ kind: 'scope', scope: { id: erp.id } });
    assert.deepStrictEqual([shown().view, panel.title, shown().boards.map((b) => [b.name, b.tasks.length])], ['erp', '로컬 반영: erp', [['erp', 0]]]);
    assert(/<div class="empty">반영된 작업이 없습니다\.<\/div>/.test(draw(shown())), draw(shown()));
    all();
    assert.deepStrictEqual([shown().view, panel.title, shown().boards.map((b) => b.name)], [null, '로컬 반영', [scope.id]]);
    const U1 = await s.createTask(erp.id, { title: 'erp one' });
    W(path.join(U1.workPath, 'Web', 'X.cs'), 'X one\r\n');
    await until('the task of the second scope is in', () => R(path.join(wc, 'rel', 'Web', 'X.cs')) === 'X one\r\n' && live.state(erp.id).live.length === 1);
    all();
    assert.deepStrictEqual(shown().boards.map((b) => b.name).sort(), ['erp', scope.id].sort());
    const html = draw(shown());
    assert.deepStrictEqual((html.match(/<h2><button [^>]*>[^<]*/g) || []).map((x) => x.replace(/.*>/, '')).sort(), ['erp', scope.id].sort(), html);
    assert.strictEqual((html.match(/data-act="off"/g) || []).length, 1, 'the setting is one for every scope');
    await board._message({ type: 'openScope', scope: 'erp' }); // a click on a scope's name
    assert.deepStrictEqual([shown().view, panel.title], ['erp', '로컬 반영: erp']);
    // from a task (its row, the review, a notice): that task's scope alone
    open({ task: { id: U1.id } });
    assert.deepStrictEqual([shown().view, shown().focus, shown().boards.map((b) => b.name)], ['erp', U1.id, ['erp']]);
    open(T1.id);
    assert.deepStrictEqual([shown().view, shown().focus, shown().boards.map((b) => b.name), panel.title], [scope.id, T1.id, [scope.id], `로컬 반영: ${scope.id}`]);
    assert(!draw(shown()).includes('<h2>'), 'one scope: named in the tab title');
    // run with nothing to go by (command palette) while there are two scopes: every scope; tasks of two scopes: the status bar too
    assert.deepStrictEqual(ui._targetOf(undefined), {});
    ui.tick();
    assert.strictEqual(bar.command, 'svnwt.liveBoardAll');
    await s.removeTask(U1.id, { force: true });
    await until('the second scope is empty again', () => R(path.join(wc, 'rel', 'Web', 'X.cs')) === 'X base\r\n');
    open(T1.id);
  }
  ok('the screen is one scope\'s, under the scope\'s name; every scope is its own command');

  // 자동 반영 has the task whole on the working copy: the row says 커밋 준비됨 by itself (no 커밋 준비 to press, the live
  // menus stay), and a changelist committed in an SVN client is found by the window without anything asked of it
  {
    const T9 = await s.createTask(scope.id, { title: 'nine' });
    W(tw(T9, 'N9.cs'), 'nine\r\n');
    await until('T9 on the working copy', () => fs.existsSync(f('N9.cs')));
    await until('T9 is 커밋 준비됨', () => !!s.resolveTask(T9.id).task.prepared);
    const r9 = taskRow(s, s.resolveScope(scope.id), s.resolveTask(T9.id).task, s.listTasks({ scope: scope.id }), scopeWcState(s, scope.id));
    assert.strictEqual(r9.state, 'active');
    assert(/커밋 준비됨/.test(r9.description), r9.description);
    assert(/^task\.active.*\.live\.ready$/.test(r9.contextValue), r9.contextValue);
    ui.tick(); // the working copy as the window last saw it
    svn('commit', '--changelist', T9.changelist, '-m', 'nine', path.join(wc, 'trunk'));
    ui.tick();
    await until('the commit is seen', () => committedSeen.some((c) => c.id === T9.id));
    assert.strictEqual(s.resolveTask(T9.id).task.status, 'committed');
    assert.deepStrictEqual(committedSeen.map((c) => c.no), [T9.no]);
  }
  ok('a task whole on the working copy shows 커밋 준비됨 by itself; its changelist committed in an SVN client is seen in the background');

  // 5) turned off: every task out, the local change stays
  await vscode.workspace.getConfiguration().update('localApply.live', false);
  await until('cleared', () => R(f('A.cs')) === 'A.cs base\r\n');
  assert.strictEqual(R(f('C.cs')), 'C mine\r\n');
  assert.strictEqual(await ui.applyFirst(s.resolveTask(T1.id).task), false, 'off: the old 로컬 반영');
  await board._message({ type: 'ready' });
  assert.strictEqual(shown().enabled, false);
  ok('turning it off takes every task out');

  for (const x of subs) x.dispose();
  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
