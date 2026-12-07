'use strict';
require('./hide-windows');
/**
 * Pure parts of what svnwt does in VS Code's Agents window (no VS Code needed):
 * - src/ext/taskRow.js: a task's state name, description, icon and context value (shared by the tree and the task list)
 * - src/ext/agentsWindow.js: telling the Agents window apart, starting a session there, the rows of the task list
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\agents-window.js
 */
const assert = require('assert');
const { stateLabel, taskRow, scopeWcState } = require('../src/ext/taskRow');
const { isAgentsWindow, newSession, taskListRows, NEW_SESSION_CMD } = require('../src/ext/agentsWindow');

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);

const fileUri = (p) => ({ scheme: 'file', fsPath: p, path: p.replace(/\\/g, '/') });
function fakeVscode({ workspaceFile, commands = [] } = {}) {
  const ran = [];
  return {
    ran,
    workspace: { workspaceFile },
    commands: {
      getCommands: async () => commands,
      executeCommand: async (id, ...args) => { ran.push([id, ...args]); },
    },
  };
}

function fakeService({ scopes = [], tasks = [], archived = [], rules = [], local = {}, commit = {}, empty = [] } = {}) {
  return {
    listScopes: () => scopes,
    listTasks: (o) => tasks.filter((t) => !o || !o.scope || t.scopeId === o.scope),
    listArchived: (o) => archived.filter((t) => !o || !o.scope || t.scopeId === o.scope),
    listRules: () => rules,
    testState: (id) => local[id] || null,
    commitState: (id) => commit[id] || null,
    taskHasNoCommits: (s, t) => empty.includes(t.id),
  };
}

const task = (no, status, extra = {}) => ({ id: `${no}-t`, no, title: `task ${no}`, scopeId: 'demo', status, ...extra });

async function main() {
  // ---- which window
  assert.strictEqual(isAgentsWindow(fakeVscode()), false);
  assert.strictEqual(isAgentsWindow(fakeVscode({ workspaceFile: fileUri('C:\\Users\\me\\AppData\\Roaming\\Code\\User\\agent-sessions.code-workspace') })), true);
  assert.strictEqual(isAgentsWindow(fakeVscode({ workspaceFile: fileUri('C:\\work\\my.code-workspace') })), false);
  assert.strictEqual(isAgentsWindow(fakeVscode({ workspaceFile: { scheme: 'untitled', path: 'Untitled-1' } })), false);
  ok('Agents 창은 작업 영역 파일 이름으로 구분 (편집기 창의 폴더·.code-workspace·Untitled 는 아님)');

  // ---- a session there
  const agentsFile = fileUri('C:\\u\\User\\agent-sessions.code-workspace');
  let vs = fakeVscode({ workspaceFile: fileUri('C:\\work\\my.code-workspace'), commands: [NEW_SESSION_CMD] });
  assert.strictEqual(await newSession(vs, 'q'), false);
  assert.deepStrictEqual(vs.ran, []);
  vs = fakeVscode({ workspaceFile: agentsFile, commands: [] });
  assert.strictEqual(await newSession(vs, 'q'), false);
  assert.deepStrictEqual(vs.ran, []);
  vs = fakeVscode({ workspaceFile: agentsFile, commands: [NEW_SESSION_CMD] });
  assert.strictEqual(await newSession(vs, '리뷰해줘'), true);
  assert.strictEqual(await newSession(vs, '작업 #3 요청:\n\n', { prefill: true }), true);
  assert.deepStrictEqual(vs.ran, [[NEW_SESSION_CMD, { prompt: '리뷰해줘' }], [NEW_SESSION_CMD, { prompt: '작업 #3 요청:\n\n', prefillPrompt: true }]]);
  ok('Agents 창에서만 새 세션 명령으로 요청을 보냄 (이어가기는 입력란에 채워 두기만)');

  // ---- one row
  const scope = { id: 'demo', revision: 7 };
  const none = { local: null, commit: null };
  const row = (t, tasks = [t], wc = none, svc = fakeService()) => taskRow(svc, scope, t, tasks, wc);

  let r = row(task(1, 'active'), undefined, none, fakeService({ empty: ['1-t'] }));
  assert.deepStrictEqual([r.state, r.label, r.description, r.contextValue, r.icon[0]], ['active', '진행 중', '진행 중', 'task.active.empty', 'git-branch']);
  r = row(task(1, 'active', { readyAt: '2026-12-01T00:00:00Z' }));
  assert.deepStrictEqual([r.label, r.description, r.contextValue], ['리뷰 대기', '리뷰 대기', 'task.active']);
  r = row(task(2, 'landed', { landed: { files: ['a', 'b'] } }));
  assert.deepStrictEqual([r.description, r.contextValue, r.icon[0]], ['커밋 대기 · 2파일', 'task.landed', 'checklist']);
  ok('진행 중 / 리뷰 대기 / 커밋 대기 (파일 수, 커밋 없는 작업은 .empty)');

  const t3 = task(3, 'landed', { landed: { files: ['a'] } });
  r = row(t3, [t3], { local: { task: '3-t', ready: true, by: 'agent' }, commit: null });
  assert.deepStrictEqual([r.state, r.description, r.contextValue, r.icon[0]], ['local', '로컬 반영됨 · 에이전트 테스트', 'task.local', 'beaker']);
  r = row(t3, [t3], { local: { task: '3-t', ready: false, building: true }, commit: null });
  assert.deepStrictEqual([r.description, r.icon[0]], ['빌드 중…', 'loading~spin']);
  r = row(t3, [t3], { local: null, commit: { task: '3-t' } });
  assert.deepStrictEqual([r.state, r.description, r.contextValue, r.icon[0]], ['prepared', '커밋 준비됨', 'task.prepared', 'repo-push']);
  const t4 = task(4, 'active');
  r = row(t4, [t3, t4], { local: null, commit: { task: '3-t' } });
  assert.strictEqual(r.contextValue, 'task.active.busy');
  ok('로컬 반영 / 빌드 중 / 커밋 준비됨, 다른 작업이 working copy 에 올라가 있으면 .busy');

  const first = task(5, 'landed', { landed: { files: ['a'] } });
  const waits = task(6, 'active', { waitFor: { tasks: [{ id: '5-t', no: 5 }] } });
  assert.strictEqual(row(waits, [first, waits]).description, '진행 중 · #5 커밋 후');
  assert.strictEqual(row(first, [first, waits]).description, '커밋 대기 · 1파일 · 먼저 커밋');
  assert.strictEqual(row(waits, [{ ...first, status: 'committed' }, waits]).description, '진행 중 · rebase 후 반영');
  r = row(task(7, 'committed', { leftovers: ['x', 'y'] }));
  assert.deepStrictEqual([r.description, r.contextValue], ['커밋 완료 · 남은 변경 2', 'task.committed.leftovers']);
  ok('먼저 커밋할 작업 / 그 뒤 작업, 커밋 후 남은 변경');

  r = row(task(8, 'active', { agent: { state: 'running' } }));
  assert.deepStrictEqual([r.description, r.contextValue, r.icon[0]], ['에이전트 실행 중', 'task.active.running', 'loading~spin']);
  r = row(task(8, 'landed', { landed: { files: ['a'] }, agent: { state: 'waiting' } }));
  assert.deepStrictEqual([r.description, r.contextValue, r.icon[0]], ['명령 승인 대기 · 커밋 대기 · 1파일', 'task.landed.waiting.running', 'bell-dot']);
  r = row(task(8, 'active', { readyAt: 'x', agent: { state: 'error' } }));
  assert.deepStrictEqual([r.description, r.contextValue], ['에이전트 오류 · 리뷰 대기', 'task.active']);
  assert.strictEqual(stateLabel(task(9, 'archived')), '보관됨');
  ok('에이전트 실행 중 / 명령 승인 대기 / 오류');

  // ---- the list
  let rows = taskListRows(fakeService());
  assert.deepStrictEqual(rows.map((x) => [x.kind, x.command]), [['action', 'svnwt.initScope'], ['action', 'svnwt.checkEnvironment']]);
  ok('scope 가 없으면 등록·환경 점검만');

  const svc = fakeService({
    scopes: [scope],
    tasks: [task(1, 'committed'), task(2, 'landed', { landed: { files: ['a'] } }), task(3, 'active')],
    archived: [task(0, 'archived')],
    rules: [{ id: 'r1' }, { id: 'r2' }],
    commit: { demo: { task: '2-t' } },
  });
  assert.deepStrictEqual(scopeWcState(svc, 'demo'), { local: null, commit: { task: '2-t' } });
  rows = taskListRows(svc);
  assert.deepStrictEqual(rows.map((x) => (x.kind === 'task' ? `${x.label} | ${x.description}` : x.kind === 'separator' ? `--${x.label}` : `${x.command}${x.description ? ' | ' + x.description : ''}`)), [
    '--demo · SVN r7',
    '#3 task 3 | 진행 중',
    '#2 task 2 | 커밋 준비됨',
    '#1 task 1 | 커밋 완료',
    '--',
    'svnwt.agent.newTask',
    'svnwt.createTask',
    'svnwt.checkSvn | 서버 새 커밋 · 기준 갱신 · 커밋 완료',
    'svnwt.showArchived | 1개',
    'svnwt.openRulesFile | 규칙 2개',
  ]);
  assert.deepStrictEqual(rows.find((x) => x.command === 'svnwt.createTask').args, [{ scope }]);
  ok('scope 하나: 최신 작업부터, 트리와 같은 상태 이름, 새 작업은 그 scope 로');

  const two = fakeService({ scopes: [scope, { id: 'other', revision: 3 }], tasks: [task(1, 'active')] });
  rows = taskListRows(two);
  assert.deepStrictEqual(rows.filter((x) => x.kind === 'separator').map((x) => x.label), ['demo · SVN r7', 'other · SVN r3', '']);
  const emptyHint = rows.find((x) => x.label.startsWith('작업 없음'));
  assert.deepStrictEqual([emptyHint.command, emptyHint.args[0].scope.id], ['svnwt.agent.newTask', 'other']);
  assert.deepStrictEqual(rows.find((x) => x.command === 'svnwt.createTask').args, []);
  assert.ok(!rows.some((x) => x.command === 'svnwt.showArchived'));
  ok('scope 여러 개: scope 별로 묶고, 새 작업은 어느 scope 인지 물음');

  console.log(`\nagents-window: ${step} checks passed`);
}

main().catch((e) => { console.error('FAILED', e && e.stack); process.exit(1); });
