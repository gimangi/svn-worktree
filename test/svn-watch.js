'use strict';
require('./hide-windows');
/**
 * Background SVN checks (src/ext/svnWatch.js) with a fake VS Code and a fake service:
 * a question nobody answers must not stop the checks, the same state is not asked about twice,
 * "SVN 지금 확인" always reacts, and an answer given much later works on the state of that moment.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\svn-watch.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createSvnWatch } = require('../src/ext/svnWatch');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-watch-'));
let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);
const settle = () => new Promise((r) => setTimeout(r, 20));

function setup() {
  const asked = []; // { message, buttons, answer(label) }
  const status = [];
  const commands = [];
  const vscode = {
    workspace: { getConfiguration: () => ({ get: (k, d) => d }) },
    StatusBarAlignment: { Left: 1 },
    window: {
      showInformationMessage: (message, ...rest) => new Promise((resolve) => {
        const buttons = rest.filter((x) => typeof x === 'string');
        asked.push({ message, buttons, answer: resolve, kind: 'info' });
      }),
      showWarningMessage: (message, ...rest) => new Promise((resolve) => {
        asked.push({ message, buttons: rest.filter((x) => typeof x === 'string'), answer: resolve, kind: 'warn' });
      }),
      showErrorMessage: (message) => { asked.push({ message, buttons: [], answer: () => {}, kind: 'error' }); return Promise.resolve(undefined); },
      setStatusBarMessage: (m) => { status.push(m); },
      createStatusBarItem: () => ({ show() {}, dispose() {}, text: '' }),
      onDidChangeWindowState: () => ({ dispose() {} }),
    },
    commands: { executeCommand: (...a) => { commands.push(a); return Promise.resolve(); } },
  };
  const scope = { id: 'demo', name: 'demo', home: path.join(ROOT, 'home'), svnPath: path.join(ROOT, 'wc'), revision: 2, baseCommit: 'base-2' };
  const state = { server: [], wcRev: 2, behind: [], marker: null, tasks: [{ id: '5-a', no: 5, title: 'a', status: 'active' }] };
  const calls = { wcRevision: 0, serverCommits: 0, refreshScope: [], syncTask: [], tasksBehind: 0 };
  const service = {
    listScopes: () => [scope],
    resolveScope: () => scope,
    _commitMarker: () => state.marker,
    listTasks: () => state.tasks,
    resolveTask: (id) => { const task = state.tasks.find((t) => t.id === id); if (!task) throw new Error('no task'); return { scope, task }; },
    wcRevision: async () => { calls.wcRevision++; return { scope: scope.id, revision: state.wcRev, base: scope.revision, changed: state.wcRev !== scope.revision }; },
    serverCommits: async () => { calls.serverCommits++; return { scope: scope.id, revision: state.wcRev, pending: state.server }; },
    tasksBehind: async () => { calls.tasksBehind++; return state.behind; },
    refreshScope: async (id, opts = {}) => {
      calls.refreshScope.push(opts);
      if (opts.svnUpdate && state.server.length) { state.wcRev = state.server[state.server.length - 1].revision; state.server = []; }
      scope.revision = state.wcRev;
      scope.baseCommit = `base-${state.wcRev}`;
      return { revision: scope.revision, svnUpdate: 'Updated.' };
    },
    syncTask: async (id, opts = {}) => {
      calls.syncTask.push(opts.abort ? `${id}:abort` : id);
      if (opts.abort) return { ok: true };
      if (state.conflict) return { ok: false, conflicts: state.conflict };
      state.behind = state.behind.filter((t) => t.id !== id);
      return { ok: true };
    },
    checkSvnState: async () => ({ changed: [] }),
  };
  const logs = [];
  const w = createSvnWatch({ vscode, service, refreshAll: () => {}, log: (m) => logs.push(m) });
  return { w, asked, status, commands, state, calls, scope, logs };
}

const commit = (revision) => ({ revision, author: 'other', date: '', msg: `commit ${revision}` });
const open = (asked, re) => asked.filter((q) => re.test(q.message));

async function main() {
  // ---- an unanswered svn update question does not stop the checks
  {
    const { w, asked, state, calls } = setup();
    state.server = [commit(5)];
    await w.tick({ local: true, server: true });
    assert.strictEqual(open(asked, /svn update 할까요/).length, 1, 'asked once');
    assert.deepStrictEqual(asked[0].buttons, ['svn update', '나중에']);
    const n = calls.wcRevision;
    await w.tick({ local: true, server: false });
    await w.tick({ local: true, server: true });
    assert.strictEqual(calls.wcRevision, n + 2, 'the working copy is still checked while the question is open');
    assert.strictEqual(calls.serverCommits, 2, 'the server is still checked');
    assert.strictEqual(open(asked, /svn update 할까요/).length, 1, 'the same revision is not asked about twice');
    ok('an unanswered "svn update 할까요?" does not stop the checks, and is not asked again for the same revision');

    // the user ran svn update in TortoiseSVN meanwhile: the base follows although the question is still open
    state.wcRev = 5; state.server = [];
    await w.tick({ local: true, server: false });
    assert.strictEqual(calls.refreshScope.length, 1, 'SVN base read again');
    ok('working copy updated by hand while the question is open: the SVN base is read again');
  }

  // ---- "SVN 지금 확인" always reacts
  {
    const { w, asked, status, state } = setup();
    state.server = [commit(5)];
    await w.tick({ local: true, server: true });
    await w.checkNow();
    assert.strictEqual(open(asked, /svn update 할까요/).length, 2, 'asked again by the command');
    state.server = [];
    await w.checkNow();
    assert(status.some((s) => /새 커밋 없음/.test(s)), 'says when there is nothing: ' + status.join(' | '));
    state.marker = { task: '5-a' };
    status.length = 0;
    await w.checkNow();
    assert(status.some((s) => /확인하지 않았습니다/.test(s)), 'says when a scope was skipped: ' + status.join(' | '));
    ok('"SVN 지금 확인": asks again with a question still open, says "새 커밋 없음", says when a scope is skipped');
  }

  // ---- a newer revision is asked about; the answer runs svn update and then asks about the rebase
  {
    const { w, asked, state, calls } = setup();
    state.server = [commit(5)];
    await w.tick({ local: true, server: true });
    state.server = [commit(5), commit(6)];
    await w.tick({ local: true, server: true });
    assert.strictEqual(open(asked, /svn update 할까요/).length, 2, 'new revision: asked again');
    state.behind = [{ id: '5-a', no: 5, title: 'a', behind: 1, blocked: null }];
    asked[0].answer('svn update'); // the older question, answered late
    await settle();
    assert.deepStrictEqual(calls.refreshScope, [{ svnUpdate: true }]);
    const rb = open(asked, /rebase 할까요/);
    assert.strictEqual(rb.length, 1, 'rebase question after the update');
    assert(/r2 → r6/.test(rb[0].message), rb[0].message);
    // the checks go on while the rebase question is open, and it is not asked twice for the same base
    const n = calls.wcRevision;
    await w.tick({ local: true, server: true });
    assert.strictEqual(calls.wcRevision, n + 1);
    assert.strictEqual(open(asked, /rebase 할까요/).length, 1);
    rb[0].answer('rebase');
    await settle();
    assert.deepStrictEqual(calls.syncTask, ['5-a']);
    ok('newer server revision asked about; a late "svn update" updates and asks about the rebase once; "rebase" rebases');
  }

  // ---- "rebase" answered after the tasks are no longer behind
  {
    const { w, asked, status, state, calls } = setup();
    state.wcRev = 4;
    state.behind = [{ id: '5-a', no: 5, title: 'a', behind: 1, blocked: null }];
    await w.tick({ local: true, server: false });
    const rb = open(asked, /rebase 할까요/);
    assert.strictEqual(rb.length, 1);
    state.behind = []; // rebased by hand / committed meanwhile
    rb[0].answer('rebase');
    await settle();
    assert.deepStrictEqual(calls.syncTask, []);
    assert(status.some((s) => /rebase 할 작업이 없습니다/.test(s)), status.join(' | '));
    ok('"rebase" answered after the tasks caught up: nothing is rebased, one status line');
  }

  // ---- offerRebase for the commands still waits for the answer
  {
    const { w, asked, state, calls, scope } = setup();
    state.behind = [{ id: '5-a', no: 5, title: 'a', behind: 1, blocked: null }];
    let done = false;
    const p = w.offerRebase(scope, 1, { always: true }).then((r) => { done = r; });
    await settle();
    assert.strictEqual(done, false);
    open(asked, /rebase 할까요/)[0].answer('rebase');
    await p;
    assert.strictEqual(done, true);
    assert.deepStrictEqual(calls.syncTask, ['5-a']);
    ok('offerRebase (commands): waits for the answer and the rebase');
  }

  // ---- a rebase conflict question does not hold the checks either, and a late answer checks the task
  {
    const { w, asked, status, commands, state, calls, scope } = setup();
    state.behind = [{ id: '5-a', no: 5, title: 'a', behind: 1, blocked: null }];
    state.conflict = ['app/a.cpp'];
    const p = w.offerRebase(scope, 1, { always: true });
    await settle();
    open(asked, /rebase 할까요/)[0].answer('rebase');
    await p; // does not wait for the conflict question
    const cq = open(asked, /rebase 하지 않았습니다/);
    assert.strictEqual(cq.length, 1, 'conflict reported');
    assert.deepStrictEqual(calls.syncTask, ['5-a', '5-a:abort']);
    const n = calls.wcRevision;
    await w.tick({ local: true, server: false });
    assert.strictEqual(calls.wcRevision, n + 1, 'checks go on while the conflict question is open');
    state.tasks[0].status = 'committed';
    cq[0].answer('직접 해결하기');
    await settle();
    assert.strictEqual(commands.length, 0, 'no rebase of a task that is no longer active');
    assert(status.some((s) => /진행 중인 작업이 아니라/.test(s)), status.join(' | '));
    ok('rebase conflict question: not waited for; answered after the task was committed: nothing runs');
  }

  // ---- "나중에"
  {
    const { w, asked, commands, state, calls, scope } = setup();
    state.behind = [{ id: '5-a', no: 5, title: 'a', behind: 1, blocked: null }];
    const p = w.offerRebase(scope, 1, { always: true });
    await settle();
    open(asked, /rebase 할까요/)[0].answer('나중에');
    assert.strictEqual(await p, false);
    assert.deepStrictEqual(calls.syncTask, []);
    assert.strictEqual(commands.length, 0);
    ok('"나중에": nothing happens');
  }

  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(`# ${step} ok`);
}

main().catch((e) => { console.error('FAILED', e && e.stack); process.exit(1); });
