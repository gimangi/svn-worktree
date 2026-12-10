'use strict';
require('./hide-windows');
/**
 * Background SVN checks (src/ext/svnWatch.js) with a fake VS Code and a fake service:
 * a question nobody answers must not stop the checks, the same state is not asked about twice (also not after
 * newer commits, in another window or after a reload), all scopes go into one question, "SVN 지금 확인" always
 * reacts, and an answer given much later works on the state of that moment (svn update, then rebase).
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\svn-watch.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createSvnWatch } = require('../src/ext/svnWatch');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-watch-'));
let step = 0;
let files = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);
const settle = () => new Promise((r) => setTimeout(r, 20));
const newFile = () => path.join(ROOT, `state-${++files}`, 'svnwatch.json');

/** A service with scopes `ids`; `world` (scopes, their SVN state, tasks) can be shared by two windows. */
function makeWorld(ids = ['demo']) {
  const scopes = new Map(ids.map((id) => [id, { id, name: id, home: path.join(ROOT, 'home', id), svnPath: path.join(ROOT, 'wc', id), revision: 2, baseCommit: 'base-2' }]));
  const st = new Map(ids.map((id) => [id, { server: [], wcRev: 2, behind: [] }]));
  return { scopes, st, marker: null, conflict: null, tasks: [{ id: '5-a', no: 5, title: 'a', status: 'active' }] };
}

function setup({ ids, world = makeWorld(ids), file = newFile(), focused } = {}) {
  const asked = []; // { message, buttons, answer(label) }
  const status = [];
  const commands = [];
  const picks = [];
  const bars = [];
  const vscode = {
    workspace: { getConfiguration: () => ({ get: (k, d) => d }) },
    StatusBarAlignment: { Left: 1 },
    window: {
      showInformationMessage: (message, ...rest) => new Promise((resolve) => {
        const buttons = rest.filter((x) => typeof x === 'string');
        const opts = rest.find((x) => x && typeof x === 'object') || {};
        asked.push({ message, detail: opts.detail || '', buttons, answer: resolve, kind: 'info' });
      }),
      showWarningMessage: (message, ...rest) => new Promise((resolve) => {
        asked.push({ message, buttons: rest.filter((x) => typeof x === 'string'), answer: resolve, kind: 'warn' });
      }),
      showErrorMessage: (message) => { asked.push({ message, buttons: [], answer: () => {}, kind: 'error' }); return Promise.resolve(undefined); },
      showQuickPick: (items, opts) => new Promise((resolve) => { picks.push({ items, opts, answer: resolve }); }),
      setStatusBarMessage: (m) => { status.push(m); },
      createStatusBarItem: () => { const b = { shown: false, text: '', show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} }; bars.push(b); return b; },
      onDidChangeWindowState: () => ({ dispose() {} }),
    },
    commands: { executeCommand: (...a) => { commands.push(a); return Promise.resolve(); } },
  };
  if (focused !== undefined) vscode.window.state = { focused };
  const calls = { wcRevision: 0, serverCommits: 0, refreshScope: [], syncTask: [], tasksBehind: 0 };
  const scopeOf = (id) => { const s = world.scopes.get(id); if (!s) throw new Error('no scope'); return s; };
  const service = {
    listScopes: () => [...world.scopes.values()],
    resolveScope: scopeOf,
    _commitMarker: () => world.marker,
    listTasks: () => world.tasks,
    resolveTask: (id) => { const task = world.tasks.find((t) => t.id === id); if (!task) throw new Error('no task'); return { scope: scopeOf([...world.scopes.keys()][0]), task }; },
    wcRevision: async (id) => { calls.wcRevision++; const s = scopeOf(id); const x = world.st.get(id); return { scope: id, revision: x.wcRev, base: s.revision, changed: x.wcRev !== s.revision }; },
    serverCommits: async (id) => { calls.serverCommits++; const x = world.st.get(id); return { scope: id, revision: x.wcRev, pending: x.server }; },
    tasksBehind: async (id) => { calls.tasksBehind++; return world.st.get(id).behind; },
    refreshScope: async (id, opts = {}) => {
      calls.refreshScope.push(Object.assign({ id }, opts));
      const s = scopeOf(id);
      const x = world.st.get(id);
      if (opts.svnUpdate && x.server.length) { x.wcRev = x.server[x.server.length - 1].revision; x.server = []; }
      s.revision = x.wcRev;
      s.baseCommit = `base-${x.wcRev}`;
      return { revision: s.revision, svnUpdate: 'Updated.' };
    },
    syncTask: async (id, opts = {}) => {
      calls.syncTask.push(opts.abort ? `${id}:abort` : id);
      if (opts.abort) return { ok: true };
      if (world.conflict) return { ok: false, conflicts: world.conflict };
      for (const x of world.st.values()) x.behind = x.behind.filter((t) => t.id !== id);
      return { ok: true };
    },
    checkSvnState: async () => ({ changed: [] }),
  };
  const logs = [];
  const w = createSvnWatch({ vscode, service, refreshAll: () => {}, log: (m) => logs.push(m), stateFile: file });
  const state = world.st.get([...world.scopes.keys()][0]);
  /** Another window checked the server long ago (the interval has passed). */
  const ageServer = () => { const j = JSON.parse(fs.readFileSync(file, 'utf8')); j.serverAt = 1; fs.writeFileSync(file, JSON.stringify(j)); };
  return { w, vscode, asked, status, commands, picks, bars, state, world, calls, scope: world.scopes.get([...world.scopes.keys()][0]), logs, file, ageServer };
}

const commit = (revision, author = 'other') => ({ revision, author, date: '', msg: `commit ${revision}` });
const open = (asked, re) => asked.filter((q) => re.test(q.message));
const task = (id, no, blocked = null) => ({ id, no, title: id, behind: 1, blocked });

async function main() {
  // ---- an unanswered svn update question does not stop the checks, and newer commits do not ask again
  {
    const { w, asked, state, calls, ageServer } = setup();
    state.server = [commit(5)];
    await w.tick({ local: true, server: true });
    assert.strictEqual(open(asked, /svn update할까요/).length, 1, 'asked once');
    assert.deepStrictEqual(asked[0].buttons, ['svn update', '나중에']);
    const n = calls.wcRevision;
    await w.tick({ local: true, server: false });
    await w.tick({ local: true, server: true });
    assert.strictEqual(calls.wcRevision, n + 2, 'the working copy is still checked while the question is open');
    assert.strictEqual(calls.serverCommits, 1, 'the server is not checked again within the interval');
    ageServer();
    await w.tick({ local: true, server: true });
    assert.strictEqual(calls.serverCommits, 2, 'the server is checked again after the interval');
    assert.strictEqual(open(asked, /svn update할까요/).length, 1, 'the same revision is not asked about twice');
    state.server = [commit(5), commit(6), commit(7)];
    ageServer();
    await w.tick({ local: true, server: true });
    assert.strictEqual(open(asked, /svn update할까요/).length, 1, 'newer commits: no second question');
    assert.deepStrictEqual(w.pendingList().map((x) => [x.scope.id, x.pending.length]), [['demo', 3]], 'the count follows');
    ok('an unanswered "svn update할까요?" does not stop the checks; newer commits only change the count');

    // the user ran svn update in TortoiseSVN meanwhile: the base follows although the question is still open
    state.wcRev = 7; state.server = [];
    await w.tick({ local: true, server: false });
    assert.strictEqual(calls.refreshScope.length, 1, 'SVN base read again');
    assert.deepStrictEqual(w.pendingList(), [], 'what the working copy has now is no longer pending');
    // later commits after that: a new question
    state.server = [commit(8)];
    ageServer();
    await w.tick({ local: true, server: true });
    assert.strictEqual(open(asked, /svn update할까요/).length, 2, 'asked again once the earlier commits were in');
    ok('working copy updated by hand: the SVN base is read again, the count drops, the next commits are asked about');
  }

  // ---- status bar item: the count of all scopes, hidden when there is nothing
  {
    const { w, bars, world, ageServer } = setup({ ids: ['a', 'b'] });
    const subs = [];
    w.start({ subscriptions: subs });
    const bar = bars[0];
    assert.strictEqual(bar.shown, false);
    world.st.get('a').server = [commit(5), commit(6)];
    world.st.get('b').server = [commit(9)];
    await w.tick({ local: false, server: true });
    assert.strictEqual(bar.text, '$(cloud-download) SVN 3');
    assert(/a 2개, b 1개/.test(bar.tooltip), bar.tooltip);
    assert.strictEqual(bar.shown, true);
    world.st.get('a').server = []; world.st.get('b').server = [];
    ageServer();
    await w.tick({ local: false, server: true });
    assert.strictEqual(bar.shown, false);
    subs.forEach((s) => s.dispose());
    ok('status bar item: "SVN 3" for two scopes, hidden once there is nothing new');
  }

  // ---- several scopes: one question; "고르기…" updates the ticked ones, then rebases without asking
  {
    const { w, asked, picks, world, calls, status } = setup({ ids: ['a', 'b'] });
    world.st.get('a').server = [commit(5)];
    world.st.get('b').server = [commit(6), commit(7)];
    await w.tick({ local: true, server: true });
    const q = open(asked, /svn update할까요/);
    assert.strictEqual(q.length, 1, 'one question for both scopes');
    assert(/a 1개, b 2개/.test(q[0].message), q[0].message);
    assert.deepStrictEqual(q[0].buttons, ['모두 update', '고르기…', '나중에']);
    assert(/rebase합니다/.test(q[0].detail), q[0].detail);
    world.st.get('b').behind = [task('5-a', 5)];
    q[0].answer('고르기…');
    await settle();
    assert.strictEqual(picks.length, 1);
    assert(picks[0].items.every((i) => i.picked), 'all ticked');
    picks[0].answer([picks[0].items.find((i) => i.id === 'b')]);
    await settle();
    assert.deepStrictEqual(calls.refreshScope.map((r) => [r.id, !!r.svnUpdate]), [['b', true]]);
    assert.deepStrictEqual(calls.syncTask, ['5-a'], 'rebased without a question');
    assert.strictEqual(open(asked, /rebase할까요/).length, 0);
    assert(status.some((s) => /새 SVN 기준으로 rebase: #5/.test(s)), status.join(' | '));
    assert.deepStrictEqual(w.pendingList().map((x) => x.scope.id), ['a'], 'a is still pending');
    ok('two scopes: one question, "고르기…" updates the ticked scope and rebases its tasks without a second question');
  }

  // ---- "모두 update" with a blocked task: updated, the blocked one left for later in one status line
  {
    const { w, asked, world, calls, status } = setup({ ids: ['a', 'b'] });
    world.st.get('a').server = [commit(5)];
    world.st.get('b').server = [commit(6)];
    await w.tick({ local: true, server: true });
    world.st.get('a').behind = [task('5-a', 5, '에이전트 실행 중')];
    open(asked, /svn update할까요/)[0].answer('모두 update');
    await settle();
    assert.deepStrictEqual(calls.refreshScope.map((r) => r.id), ['a', 'b']);
    assert.deepStrictEqual(calls.syncTask, []);
    assert(status.some((s) => /나중에 rebase: #5 \(에이전트 실행 중\)/.test(s)), status.join(' | '));
    // no rebase question for that base later on
    await w.tick({ local: true, server: false });
    assert.strictEqual(open(asked, /rebase할까요/).length, 0);
    ok('"모두 update": both scopes updated; a blocked task is named once in the status bar, no rebase question');
  }

  // ---- two windows: one server check, one question, in the focused window; a reload does not ask again
  {
    const world = makeWorld();
    const file = newFile();
    const back = setup({ world, file, focused: false });
    const front = setup({ world, file, focused: true });
    world.st.get('demo').server = [commit(5)];
    await back.w.tick({ local: true, server: true });
    assert.strictEqual(back.calls.serverCommits, 1);
    assert.strictEqual(open(back.asked, /svn update할까요/).length, 0, 'not asked in the window the user is not in');
    await front.w.tick({ local: true, server: true });
    assert.strictEqual(front.calls.serverCommits, 0, 'the other window checked the server just now');
    assert.strictEqual(open(front.asked, /svn update할까요/).length, 1, 'asked in the focused window');
    back.vscode.window.state.focused = true;
    await back.w.tick({ local: true, server: false });
    assert.strictEqual(open(back.asked, /svn update할까요/).length, 0, 'not asked again in the other window');
    const reloaded = setup({ world, file, focused: true });
    await reloaded.w.tick({ local: true, server: true });
    assert.strictEqual(open(reloaded.asked, /svn update할까요/).length, 0, 'not asked again after a reload');
    ok('two windows: the server is checked once, the question shows once in the focused window, not again after a reload');

    // a base move one window noticed while the user was elsewhere: asked in the window they come back to
    world.st.get('demo').server = [];
    world.st.get('demo').wcRev = 5;
    world.st.get('demo').behind = [task('5-a', 5)];
    front.vscode.window.state.focused = false;
    back.vscode.window.state.focused = false;
    await back.w.tick({ local: true, server: false });
    assert.strictEqual(open(back.asked, /rebase할까요/).length + open(front.asked, /rebase할까요/).length, 0);
    front.vscode.window.state.focused = true;
    await front.w.tick({ local: true, server: false });
    assert.strictEqual(open(front.asked, /rebase할까요/).length, 1, 'asked once the user is back');
    await back.w.tick({ local: true, server: false });
    assert.strictEqual(open(back.asked, /rebase할까요/).length, 0);
    ok('base moved while no window had the focus: the rebase question shows in the window the user comes back to, once');
  }

  // ---- TortoiseSVN update of two scopes: one rebase question
  {
    const { w, asked, world, calls } = setup({ ids: ['a', 'b'] });
    world.st.get('a').wcRev = 4; world.st.get('a').behind = [task('5-a', 5)];
    world.st.get('b').wcRev = 3; world.st.get('b').behind = [task('6-b', 6)];
    await w.tick({ local: true, server: false });
    const rb = open(asked, /rebase할까요/);
    assert.strictEqual(rb.length, 1, 'one question');
    assert(/a r2 → r4, b r2 → r3/.test(rb[0].message), rb[0].message);
    rb[0].answer('rebase');
    await settle();
    assert.deepStrictEqual(calls.syncTask, ['5-a', '6-b']);
    ok('two scopes updated by hand: one rebase question, "rebase" rebases the tasks of both');
  }

  // ---- "SVN 지금 확인" always reacts
  {
    const { w, asked, status, state, world } = setup();
    state.server = [commit(5)];
    await w.tick({ local: true, server: true });
    await w.checkNow();
    assert.strictEqual(open(asked, /svn update할까요/).length, 2, 'asked again by the command');
    state.server = [];
    await w.checkNow();
    assert(status.some((s) => /새 커밋 없음/.test(s)), 'says when there is nothing: ' + status.join(' | '));
    world.marker = { task: '5-a' };
    status.length = 0;
    await w.checkNow();
    assert(status.some((s) => /SVN 확인 건너뜀/.test(s)), 'says when a scope was skipped: ' + status.join(' | '));
    ok('"SVN 지금 확인": asks again with a question still open, says "새 커밋 없음", says when a scope is skipped');
  }

  // ---- a late "svn update": updates, rebases at once, no rebase question
  {
    const { w, asked, state, calls } = setup();
    state.server = [commit(5)];
    await w.tick({ local: true, server: true });
    state.server = [commit(5), commit(6)];
    state.behind = [task('5-a', 5)];
    open(asked, /svn update할까요/)[0].answer('svn update'); // answered late
    await settle();
    assert.deepStrictEqual(calls.refreshScope.map((r) => !!r.svnUpdate), [true]);
    assert.strictEqual(state.wcRev, 6, 'updated to what the server has now');
    assert.deepStrictEqual(calls.syncTask, ['5-a']);
    assert.strictEqual(open(asked, /rebase할까요/).length, 0);
    await w.tick({ local: true, server: true });
    assert.strictEqual(open(asked, /rebase할까요/).length, 0, 'no rebase question afterwards either');
    ok('late "svn update": updates to the newest revision and rebases at once, no rebase question');
  }

  // ---- busy when answered: not updated, asked again once free
  {
    const { w, asked, state, world, calls, ageServer } = setup();
    state.server = [commit(5)];
    await w.tick({ local: true, server: true });
    world.marker = { task: '5-a' };
    open(asked, /svn update할까요/)[0].answer('svn update');
    await settle();
    assert.strictEqual(calls.refreshScope.length, 0);
    assert.strictEqual(open(asked, /svn update하지 않았습니다/).length, 1);
    world.marker = null;
    ageServer();
    await w.tick({ local: true, server: true });
    assert.strictEqual(open(asked, /svn update할까요/).length, 2, 'asked again');
    ok('"svn update" while a commit is prepared: not run, said once, asked again when the scope is free');
  }

  // ---- the status bar item / task list row: pick and update; nothing known: check now
  {
    const { w, picks, state, calls } = setup();
    state.server = [commit(5)];
    await w.tick({ local: false, server: true });
    const p = w.updatePending();
    await settle();
    picks[0].answer(picks[0].items);
    await p;
    assert.deepStrictEqual(calls.refreshScope.map((r) => !!r.svnUpdate), [true]);
    const n = calls.serverCommits;
    await w.updatePending();
    assert.strictEqual(calls.serverCommits, n + 1, 'nothing pending: checks the server');
    ok('updatePending: picks and updates; with nothing pending it checks now');
  }

  // ---- "rebase" answered after the tasks are no longer behind
  {
    const { w, asked, status, state, calls } = setup();
    state.wcRev = 4;
    state.behind = [task('5-a', 5)];
    await w.tick({ local: true, server: false });
    const rb = open(asked, /rebase할까요/);
    assert.strictEqual(rb.length, 1);
    state.behind = []; // rebased by hand / committed meanwhile
    rb[0].answer('rebase');
    await settle();
    assert.deepStrictEqual(calls.syncTask, []);
    assert(status.some((s) => /rebase할 작업이 없습니다/.test(s)), status.join(' | '));
    ok('"rebase" answered after the tasks caught up: nothing is rebased, one status line');
  }

  // ---- offerRebase for the commands still waits for the answer
  {
    const { w, asked, state, calls, scope } = setup();
    state.behind = [task('5-a', 5)];
    let done = false;
    const p = w.offerRebase(scope, 1, { always: true }).then((r) => { done = r; });
    await settle();
    assert.strictEqual(done, false);
    open(asked, /rebase할까요/)[0].answer('rebase');
    await p;
    assert.strictEqual(done, true);
    assert.deepStrictEqual(calls.syncTask, ['5-a']);
    ok('offerRebase (commands): waits for the answer and the rebase');
  }

  // ---- a rebase conflict question does not hold the checks either, and a late answer checks the task
  {
    const { w, asked, status, commands, state, world, calls, scope } = setup();
    state.behind = [task('5-a', 5)];
    world.conflict = ['app/a.cpp'];
    const p = w.offerRebase(scope, 1, { always: true });
    await settle();
    open(asked, /rebase할까요/)[0].answer('rebase');
    await p; // does not wait for the conflict question
    const cq = open(asked, /rebase하지 않았습니다/);
    assert.strictEqual(cq.length, 1, 'conflict reported');
    assert.deepStrictEqual(calls.syncTask, ['5-a', '5-a:abort']);
    const n = calls.wcRevision;
    await w.tick({ local: true, server: false });
    assert.strictEqual(calls.wcRevision, n + 1, 'checks go on while the conflict question is open');
    world.tasks[0].status = 'committed';
    cq[0].answer('직접 해결하기');
    await settle();
    assert.strictEqual(commands.length, 0, 'no rebase of a task that is no longer active');
    assert(status.some((s) => /진행 중인 작업이 아니라/.test(s)), status.join(' | '));
    ok('rebase conflict question: not waited for; answered after the task was committed: nothing runs');
  }

  // ---- "나중에"
  {
    const { w, asked, commands, state, calls, scope } = setup();
    state.behind = [task('5-a', 5)];
    const p = w.offerRebase(scope, 1, { always: true });
    await settle();
    open(asked, /rebase할까요/)[0].answer('나중에');
    assert.strictEqual(await p, false);
    assert.deepStrictEqual(calls.syncTask, []);
    assert.strictEqual(commands.length, 0);
    ok('"나중에": nothing happens');
  }

  // ---- a lock folder that cannot be removed (another program holds it): an error after a few seconds, no endless loop
  {
    const { sharedState } = require('../src/ext/svnWatch');
    const file = newFile();
    fs.mkdirSync(file + '.lock', { recursive: true });
    fs.writeFileSync(path.join(file + '.lock', 'held'), ''); // rmdir fails (not empty) as with a folder held open
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(file + '.lock', old, old);
    const t0 = Date.now();
    assert.throws(() => sharedState(file).update(() => 1), /잠금을 풀지 못함/);
    assert(Date.now() - t0 < 15000, `gave up after ${Date.now() - t0} ms`);
    ok(`svnwatch.json lock that cannot be removed: gives up after ${Date.now() - t0} ms instead of spinning`);
  }

  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(`# ${step} ok`);
}

main().catch((e) => { console.error('FAILED', e && e.stack); process.exit(1); });
