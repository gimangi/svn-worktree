'use strict';
require('./hide-windows');
/**
 * Background housekeeping (src/ext/housekeeping.js) with a fake VS Code and a fake service: leftover worktree folders
 * are swept silently, committed tasks are archived or asked about once, scope data next to a working copy is offered
 * to be moved once and the window's folders follow the move.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\housekeeping.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createHousekeeping } = require('../src/ext/housekeeping');
const { isInside } = require('../src/core/service');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-house-'));
let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);
const settle = () => new Promise((r) => setTimeout(r, 20));

function setup({ settings = {} } = {}) {
  const asked = [];
  const status = [];
  const logs = [];
  const state = new Map();
  const cfg = Object.assign({ archiveAfterCommit: 'ask', storageFolder: '' }, settings);
  const folders = [];
  const terminals = [];
  const folderEvents = [];
  const ask = (kind) => (message, ...rest) => new Promise((resolve) => { asked.push({ message, buttons: rest.filter((x) => typeof x === 'string'), opts: rest.find((x) => x && typeof x === 'object') || {}, answer: resolve, kind }); });
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    Uri: { file: (p) => ({ scheme: 'file', fsPath: p }) },
    workspace: {
      getConfiguration: () => ({ get: (k, d) => (k in cfg ? cfg[k] : d), update: async (k, v) => { cfg[k] = v; } }),
      get workspaceFolders() { return folders; },
      updateWorkspaceFolders: (start, del, ...add) => { folders.splice(start, del, ...add.map((a) => ({ uri: a.uri, name: a.name }))); folderEvents.push([start, del, add.map((a) => a.uri.fsPath)]); return true; },
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    window: {
      showInformationMessage: ask('info'), showWarningMessage: ask('warn'), showErrorMessage: ask('error'),
      setStatusBarMessage: (m) => { status.push(m); },
      get terminals() { return terminals; },
      onDidChangeWindowState: () => ({ dispose() {} }),
    },
  };
  const tasks = [];
  const calls = { sweep: 0, removeTask: [], relocate: [], removedFromWorkspace: [], storage: [] };
  const svc = {
    sweepResult: { removed: [], left: [] },
    misplaced: [],
    root: path.join(ROOT, 'scopes'),
    sweepWorktrees: async () => { calls.sweep++; return svc.sweepResult; },
    listTasks: () => tasks,
    resolveTask: (id) => { const task = tasks.find((t) => t.id === id); if (!task) throw new Error('no task'); return { task }; },
    removeTask: async (id, opts) => { calls.removeTask.push([id, opts]); const t = tasks.find((x) => x.id === id); t.status = 'archived'; return { warnings: [], worktreeLeft: t.inUse ? t.worktree : null }; },
    storageRoot: () => svc.root,
    setStorageRoot: async (dir) => { calls.storage.push(dir); if (/inside-wc/.test(dir)) throw new Error('저장 폴더는 SVN working copy 밖이어야 합니다.'); return { storageRoot: dir || svc.root, changed: !!dir }; },
    misplacedScopes: () => svc.misplaced,
    relocateScope: async (id, opts = {}) => {
      calls.relocate.push({ id, foldersAtThatTime: folders.map((f) => f.uri.fsPath) });
      const s = svc.misplaced.find((x) => x.id === id);
      if (s.fails) throw new Error('복사 실패');
      if (s.holders) {
        const a = await opts.onRenameBlocked({ code: 'EPERM', holders: s.holders });
        calls.relocate[calls.relocate.length - 1].answer = a;
        if (a !== 'retry' && a !== 'copy') throw Object.assign(new Error('저장 위치를 옮기지 않았습니다. 원래 위치를 그대로 씁니다.'), { cancelled: true });
      }
      svc.misplaced = svc.misplaced.filter((x) => x.id !== id);
      return { scope: id, moved: true, from: s.home, home: path.join(svc.root, id), how: 'rename', oldLeft: false };
    },
  };
  const ctx = { subscriptions: [], globalState: { get: (k, d) => (state.has(k) ? state.get(k) : d), update: async (k, v) => { state.set(k, v); } } };
  let refreshed = 0;
  const hk = createHousekeeping({
    vscode, service: svc, isInside, log: (m) => logs.push(m), refreshAll: () => { refreshed++; },
    withSteps: (title, cancellable, fn) => fn({ cancelled: false }),
    removeFromWorkspace: async (t) => { calls.removedFromWorkspace.push(t.id); },
    nextFolderChange: async () => {},
  });
  return { hk, vscode, svc, ctx, asked, status, logs, cfg, folders, terminals, folderEvents, tasks, calls, refreshed: () => refreshed };
}

const task = (no, extra = {}) => Object.assign({ id: `${no}-t`, no, title: `t${no}`, status: 'committed', worktree: path.join(ROOT, 'wt', `${no}-t`), committedAt: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString() }, extra);

async function main() {
  // ---------------------------------------------------------------- sweep
  {
    const x = setup();
    await x.hk.sweep();
    assert.strictEqual(x.asked.length, 0);
    assert.strictEqual(x.refreshed(), 0, 'nothing removed: nothing redrawn');
    x.svc.sweepResult = { removed: [{ path: 'C:\\a\\wt\\1-x', no: 1 }], left: [{ path: 'C:\\a\\wt\\2-y', inUse: [{ code: 'EBUSY', path: 'C:\\a\\wt\\2-y\\sub' }] }] };
    await x.hk.sweep();
    await x.hk.sweep();
    assert.strictEqual(x.asked.length, 0, 'never a notification');
    assert.strictEqual(x.logs.filter((l) => /남아 있던 폴더 삭제/.test(l)).length, 2);
    assert.strictEqual(x.logs.filter((l) => /아직 사용 중/.test(l)).length, 1, 'the same folder in use is logged once');
    assert.strictEqual(x.refreshed(), 2);
    ok('sweep: silent, logs what went, says once what is still in use');
  }

  // ---------------------------------------------------------------- archive
  {
    const x = setup();
    const t = task(1, { inUse: true });
    x.tasks.push(t);
    const closed = [];
    x.terminals.push(
      { name: 'svnwt #1', creationOptions: { cwd: path.join(t.worktree, 'sub') }, dispose() { closed.push(this.name); } },
      { name: 'mine', creationOptions: { cwd: path.join(ROOT, 'elsewhere') }, dispose() { closed.push(this.name); } },
      { name: 'uri', creationOptions: { cwd: { fsPath: t.worktree } }, dispose() { closed.push(this.name); } },
      { name: 'no cwd', creationOptions: {}, dispose() { closed.push(this.name); } },
    );
    const r = await x.hk.archive(t, { force: true });
    assert.deepStrictEqual(closed, ['svnwt #1', 'uri'], 'only terminals started in that worktree');
    assert.deepStrictEqual(x.calls.removedFromWorkspace, [t.id]);
    assert.deepStrictEqual(x.calls.removeTask, [[t.id, { force: true }]]);
    assert.strictEqual(r.worktreeLeft, t.worktree);
    ok('archive: closes the worktree\'s terminals, takes the folder out of the window, then archives');
  }

  // ---------------------------------------------------------------- after a commit
  {
    const x = setup();
    const t = task(2);
    x.tasks.push(t);
    assert.strictEqual(await x.hk.archiveIfAlways(t), false, 'ask: nothing by itself');
    x.cfg.archiveAfterCommit = 'always';
    const left = task(3, { leftovers: ['a.txt'] });
    x.tasks.push(left);
    assert.strictEqual(await x.hk.archiveIfAlways(left), false, 'changes left out of the commit: still asked');
    assert.strictEqual(await x.hk.archiveIfAlways(t), true);
    assert.strictEqual(t.status, 'archived');
    assert.strictEqual(await x.hk.archiveIfAlways(t), false, 'already archived');
    ok('archiveAfterCommit: always archives right after the commit, not a task with leftovers');
  }

  // ---------------------------------------------------------------- committed tasks nobody archived
  {
    const x = setup();
    x.tasks.push(task(4), task(5), task(6, { committedAt: new Date().toISOString() }), task(7, { leftovers: ['x'] }), task(8, { status: 'active' }));
    const p = x.hk.checkCommitted(x.ctx);
    await settle();
    assert.strictEqual(x.asked.length, 1);
    assert(/작업 2개\(#4 "t4", #5 "t5"\)/.test(x.asked[0].message), x.asked[0].message);
    assert.deepStrictEqual(x.asked[0].buttons, ['모두 보관', '항상 보관', '나중에']);
    x.asked[0].answer('나중에');
    await p;
    assert.strictEqual(x.calls.removeTask.length, 0);
    await x.hk.checkCommitted(x.ctx);
    assert.strictEqual(x.asked.length, 1, 'not asked again about the same tasks');
    x.tasks.push(task(9));
    const p2 = x.hk.checkCommitted(x.ctx);
    await settle();
    assert.strictEqual(x.asked.length, 2);
    assert(/작업 1개\(#9/.test(x.asked[1].message), x.asked[1].message);
    x.asked[1].answer('항상 보관');
    await p2;
    assert.strictEqual(x.cfg.archiveAfterCommit, 'always');
    assert.deepStrictEqual(x.calls.removeTask.map((c) => c[0]).sort(), ['4-t', '5-t', '6-t', '9-t'], 'every committed task without leftovers');
    assert(x.status.some((m) => /보관/.test(m)));
    ok('committed tasks left over: asked once per task, a day after the commit; "항상 보관" sets the setting');
  }
  {
    const x = setup({ settings: { archiveAfterCommit: 'never' } });
    x.tasks.push(task(4));
    await x.hk.checkCommitted(x.ctx);
    assert.strictEqual(x.asked.length + x.calls.removeTask.length, 0);
    x.cfg.archiveAfterCommit = 'always';
    await x.hk.checkCommitted(x.ctx);
    assert.deepStrictEqual(x.calls.removeTask.map((c) => c[0]), ['4-t']);
    assert.strictEqual(x.asked.length, 0);
    ok('never: left alone; always: archived at start without a question');
  }

  // ---------------------------------------------------------------- scope data next to the working copy
  {
    const x = setup();
    await x.hk.offerRelocate(x.ctx);
    assert.strictEqual(x.asked.length, 0, 'nothing to move: nothing asked');
    const home = path.join(ROOT, 'outer', 'inner.svnwt', 'web');
    fs.mkdirSync(path.join(x.svc.root, 'web', 'wt', '3-a'), { recursive: true }); // where the worktree is after the move
    x.svc.misplaced = [{ id: 'web', name: 'web', home, insideWc: path.join(ROOT, 'outer'), blocked: null }];
    x.folders.push(
      { uri: { scheme: 'file', fsPath: path.join(ROOT, 'outer', 'inner') }, name: 'inner' },
      { uri: { scheme: 'file', fsPath: path.join(home, 'wt', '3-a') }, name: '[svnwt] #3 a' },
      { uri: { scheme: 'file', fsPath: path.join(ROOT, 'other') }, name: 'other' },
    );
    const p = x.hk.offerRelocate(x.ctx);
    await settle();
    assert.strictEqual(x.asked.length, 1);
    assert(/SVN 변경 내역에 보입니다/.test(x.asked[0].message) && x.asked[0].message.includes(x.svc.root), x.asked[0].message);
    assert.deepStrictEqual(x.asked[0].buttons, ['옮기기', '나중에']);
    x.asked[0].answer('나중에');
    await p;
    assert.strictEqual(x.calls.relocate.length, 0);
    await x.hk.offerRelocate(x.ctx);
    assert.strictEqual(x.asked.length, 1, 'asked once per scope');
    const p2 = x.hk.offerRelocate(x.ctx, { always: true }); // the command
    await settle();
    assert.strictEqual(x.asked.length, 2);
    x.asked[1].answer('옮기기');
    await p2;
    assert.strictEqual(x.calls.relocate.length, 1);
    assert.deepStrictEqual(x.calls.relocate[0].foldersAtThatTime, [path.join(ROOT, 'outer', 'inner'), path.join(ROOT, 'other')], 'the worktree folder is out of the window while its data moves');
    assert.deepStrictEqual(x.folders.map((f) => [f.uri.fsPath, f.name]), [
      [path.join(ROOT, 'outer', 'inner'), 'inner'], [path.join(ROOT, 'other'), 'other'], [path.join(x.svc.root, 'web', 'wt', '3-a'), '[svnwt] #3 a'],
    ], 'and back at its new path, under the same name');
    assert(x.asked.some((a) => a.kind === 'info' && /옮겼습니다/.test(a.message)));
    ok('scope data in a working copy: asked once, the window\'s worktree folder follows the move');
  }
  {
    const x = setup();
    const home = path.join(ROOT, 'wc.svnwt', 'web');
    x.svc.misplaced = [
      { id: 'busy', name: 'busy', home: path.join(ROOT, 'wc.svnwt', 'busy'), insideWc: null, blocked: '에이전트 실행 중 (#3)' },
      { id: 'first', name: 'first', home: path.join(ROOT, 'wc.svnwt', 'first'), insideWc: null, blocked: null },
      { id: 'web', name: 'web', home, insideWc: null, blocked: null, fails: true },
    ];
    x.folders.push(
      { uri: { scheme: 'file', fsPath: path.join(ROOT, 'wc.svnwt', 'first', 'wt', '1-a') }, name: '[svnwt] #1 a' },
      { uri: { scheme: 'file', fsPath: path.join(home, 'wt', '2-b') }, name: '[svnwt] #2 b' },
    );
    fs.mkdirSync(path.join(home, 'wt', '2-b'), { recursive: true });
    const p = x.hk.offerRelocate(x.ctx);
    await settle();
    assert(/working copy 옆 폴더/.test(x.asked[0].message), x.asked[0].message);
    x.asked[0].answer('옮기기');
    await p;
    assert.deepStrictEqual(x.calls.relocate.map((c) => c.id), ['web'], 'a blocked scope and one open as the first folder are not moved');
    assert(x.asked.some((a) => a.kind === 'warn' && /에이전트 실행 중/.test(a.message)));
    assert(x.asked.some((a) => a.kind === 'warn' && /첫 폴더/.test(a.message)));
    assert(x.asked.some((a) => a.kind === 'error' && /복사 실패/.test(a.message)));
    assert.deepStrictEqual(x.folders.map((f) => f.uri.fsPath), [path.join(ROOT, 'wc.svnwt', 'first', 'wt', '1-a'), path.join(home, 'wt', '2-b')], 'a failed move puts the folder back where it was');
    ok('move refused or failed: said why, the window is as before');
  }
  {
    const x = setup();
    const home = path.join(ROOT, 'wc.svnwt', 'held');
    const holders = {
      windows: [{ pid: 11, folders: [path.join(home, 'wt', '4-c')], terminals: [{ name: 'pwsh', pid: 12 }] }],
      processes: [{ pid: 13, name: 'devenv.exe', how: 'file', detail: 'Microsoft Visual Studio 2022' }, { pid: 14, name: 'cmd.exe', how: 'cwd', detail: path.join(home, 'wt', '4-c') }],
    };
    x.svc.misplaced = [{ id: 'held', name: 'held', home, insideWc: null, blocked: null, holders }];
    const p = x.hk.relocate(['held']);
    await settle();
    const q = x.asked.find((a) => a.kind === 'warn');
    assert(q && /held: 다른 프로그램이 svnwt 데이터 폴더를 쓰고 있습니다/.test(q.message), JSON.stringify(x.asked));
    assert.deepStrictEqual(q.buttons, ['다시 시도', '복사해서 옮기기']);
    assert.strictEqual(q.opts.modal, true);
    assert.deepStrictEqual(q.opts.detail.split('\n\n')[0].split('\n'), ['VS Code 창: 4-c', 'VS Code 터미널: pwsh', 'Microsoft Visual Studio 2022 (PID 13)', 'cmd.exe (PID 14)']);
    q.answer(undefined); // the modal's 취소
    await p;
    assert.strictEqual(x.calls.relocate[0].answer, null);
    assert(!x.asked.some((a) => a.kind === 'error'), 'cancelled: no error');
    x.svc.misplaced[0].holders = holders;
    const p2 = x.hk.relocate(['held']);
    await settle();
    x.asked.filter((a) => a.kind === 'warn')[1].answer('다시 시도');
    await p2;
    assert.strictEqual(x.calls.relocate[1].answer, 'retry');
    ok('folder in use: asked with retry / copy, cancel says nothing more');
  }

  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(`# ${step} ok`);
}

main().catch((e) => { console.error(e); process.exit(1); });
