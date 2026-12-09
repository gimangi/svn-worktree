'use strict';
require('./hide-windows');
/**
 * Pure parts of what svnwt does in VS Code's Agents window (no VS Code needed):
 * - src/ext/taskRow.js: a task's state name, description, icon and context value (shared by the tree and the task list)
 * - src/ext/agentsWindow.js: telling the Agents window apart, starting a session there, the rows of the task list,
 *   the task of the shown session (its button in the title bar), where a request about a task goes
 * - src/ext/proposedApi.js: argv.json for the proposed API those buttons need
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\agents-window.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stateLabel, taskRow, scopeWcState, archiveCandidates } = require('../src/ext/taskRow');
const { isAgentsWindow, newSession, toShownSession, requestInShownSession, taskListRows, sessionTarget, sessionContext, NEW_SESSION_CMD, SHOWN_SESSION_CMD } = require('../src/ext/agentsWindow');
const { withProposedApi, listedInArgv, allowInArgv } = require('../src/ext/proposedApi');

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

  vs = fakeVscode({ workspaceFile: fileUri('C:\\work\\my.code-workspace'), commands: [SHOWN_SESSION_CMD] });
  assert.strictEqual(await toShownSession(vs, 'q'), false);
  vs = fakeVscode({ workspaceFile: agentsFile, commands: [NEW_SESSION_CMD] });
  assert.strictEqual(await toShownSession(vs, 'q'), false);
  assert.deepStrictEqual(vs.ran, []);
  vs = fakeVscode({ workspaceFile: agentsFile, commands: [SHOWN_SESSION_CMD] });
  assert.strictEqual(await toShownSession(vs, '이 조건이 왜 필요해?'), true);
  assert.strictEqual(await toShownSession(vs, '작업 #3 요청:\n\n', { prefill: true }), true);
  assert.deepStrictEqual(vs.ran, [[SHOWN_SESSION_CMD, { query: '이 조건이 왜 필요해?' }], [SHOWN_SESSION_CMD, { query: '작업 #3 요청:\n\n', isPartialQuery: true }]]);
  ok('보이는 세션에 보내기: Agents 창에서만, mode 없이 (이어가기는 입력란에 채워 두기만)');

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

  // ---- 여러 작업 보관: which tasks get a checkbox
  {
    const svcA = fakeService({
      scopes: [scope, { id: 'other', revision: 3 }],
      tasks: [task(1, 'committed', { leftovers: ['x'] }), task(2, 'landed', { landed: { files: ['a'] } }), task(3, 'active'),
        task(4, 'active', { agent: { state: 'running' } }), task(5, 'landed', { agent: { state: 'waiting' } }), task(6, 'active'),
        task(7, 'active', { scopeId: 'other' })],
      local: { demo: { task: '6-t', ready: true } },
    });
    const c = archiveCandidates(svcA);
    assert.deepStrictEqual(c.map((x) => `${x.scope.id} #${x.task.no} ${x.block || 'ok'}`), [
      'demo #6 로컬에 반영돼 있습니다', 'demo #5 에이전트가 실행 중입니다', 'demo #4 에이전트가 실행 중입니다',
      'demo #3 ok', 'demo #2 ok', 'demo #1 ok', 'other #7 ok',
    ]);
    const prep = archiveCandidates(fakeService({ scopes: [scope], tasks: [task(2, 'landed'), task(3, 'active')], commit: { demo: { task: '2-t' } } }));
    assert.deepStrictEqual(prep.map((x) => x.block), [null, '커밋 준비됨 상태입니다']);
    assert.deepStrictEqual(archiveCandidates(fakeService()), []);
    ok('여러 작업 보관: 로컬 반영·커밋 준비됨·에이전트 실행 중인 작업은 체크할 수 없음, scope 별 최신 작업부터');
  }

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
    'svnwt.archiveTasks',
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
  assert.ok(rows.some((x) => x.command === 'svnwt.archiveTasks'));
  assert.ok(!taskListRows(fakeService({ scopes: [scope] })).some((x) => x.command === 'svnwt.archiveTasks'));
  ok('scope 여러 개: scope 별로 묶고, 새 작업은 어느 scope 인지 물음');

  assert.ok(!rows.some((x) => x.command === 'svnwt.agent.enableAgentsButtons'));
  rows = taskListRows(two, { offerButtons: true });
  assert.strictEqual(rows[rows.length - 1].command, 'svnwt.agent.enableAgentsButtons');
  ok('제목 표시줄 버튼을 아직 쓸 수 없으면 목록 맨 아래에서 켤 수 있음');

  // ---- the task of the shown session (its button in the title bar)
  const wc = 'C:\\wc\\app';
  const wt = (t) => `C:\\data\\wt\\${t.id}`;
  const lower = (p) => p.toLowerCase();
  const under = (p, dir) => lower(p) === lower(dir) || lower(p).startsWith(lower(dir) + '\\');
  const withPaths = (svcIn, scopes) => Object.assign(svcIn, {
    listScopes: () => scopes,
    findByPath: (p) => {
      for (const s of scopes) for (const t of svcIn.listTasks({ scope: s.id })) if (under(p, wt(t))) return { scope: s, task: t, location: 'worktree' };
      const inScope = scopes.find((s) => under(p, s.svnPath));
      if (inScope) return { scope: inScope, task: null, location: 'svn' };
      return { scope: null, task: null, location: null, containedScopes: scopes.filter((s) => under(s.svnPath, p)).map((s) => s.id) };
    },
  });
  const sc = { id: 'demo', revision: 7, svnPath: wc };
  const done = task(1, 'committed');
  const act = task(2, 'active');
  const land = task(3, 'landed', { landed: { files: ['a'] } });

  let s1 = withPaths(fakeService({ tasks: [done, act] }), [sc]);
  let tg = sessionTarget(s1, [wc]);
  assert.deepStrictEqual([tg.kind, tg.task.id, tg.scope.id], ['task', '2-t', 'demo']);
  assert.strictEqual(sessionContext(s1, tg), 'task.active');
  assert.strictEqual(sessionTarget(s1, [wc + '\\src\\sub']).task.id, '2-t');
  assert.strictEqual(sessionTarget(s1, ['C:\\wc']).task.id, '2-t');
  ok('세션 폴더가 scope 의 working copy(그 안, 그것을 포함하는 폴더)이면 그 scope 의 열린 작업 하나');

  tg = sessionTarget(s1, [wt(done) + '\\src']);
  assert.deepStrictEqual([tg.kind, tg.task.id, sessionContext(s1, tg)], ['task', '1-t', 'task.committed']);
  ok('세션 폴더가 작업 worktree 이면 그 작업 (커밋 완료된 것이어도)');

  s1 = withPaths(fakeService({ tasks: [done, act, land], commit: { demo: { task: '3-t' } } }), [sc]);
  tg = sessionTarget(s1, [wc]);
  assert.deepStrictEqual([tg.kind, tg.tasks.map((t) => t.id), sessionContext(s1, tg)], ['tasks', ['2-t', '3-t'], 'tasks']);
  assert.strictEqual(sessionContext(s1, sessionTarget(s1, [wt(act)])), 'task.active.busy');
  assert.strictEqual(sessionContext(s1, sessionTarget(s1, [wt(land)])), 'task.prepared');
  ok('열린 작업이 여러 개면 고르지 않음 (작업 목록 버튼), worktree 세션은 트리 행과 같은 상태 값');

  s1 = withPaths(fakeService({ tasks: [done] }), [sc]);
  assert.deepStrictEqual([sessionTarget(s1, [wc]).kind, sessionTarget(s1, ['C:\\wc']).kind, sessionContext(s1, sessionTarget(s1, [wc]))], ['scope', 'scope', 'scope']);
  ok('scope 폴더인데 열린 작업이 없으면 작업 목록 버튼만');

  assert.deepStrictEqual([sessionTarget(s1, ['D:\\other']).kind, sessionTarget(s1, []).kind, sessionTarget(s1, undefined).kind], ['none', 'none', 'none']);
  assert.strictEqual(sessionContext(s1, { kind: 'none' }), '');
  const broken = Object.assign(withPaths(fakeService({ tasks: [act] }), [sc]), { findByPath: () => { throw new Error('unreadable'); } });
  assert.strictEqual(sessionTarget(broken, [wc]).kind, 'none');
  ok('scope 와 무관한 폴더·폴더 없는 세션이면 버튼 없음');

  // ---- where a request about a task goes
  const same = { kind: 'task', scope: sc, task: act };
  assert.strictEqual(requestInShownSession(same, act), true);
  assert.strictEqual(requestInShownSession(same, land), false);
  assert.strictEqual(requestInShownSession({ kind: 'tasks', tasks: [act, land] }, land), true);
  assert.strictEqual(requestInShownSession({ kind: 'scope' }, done), true);
  assert.strictEqual(requestInShownSession({ kind: 'none' }, act), false);
  assert.strictEqual(requestInShownSession(undefined, act), false);
  ok('작업에 대한 요청: 보이는 세션이 그 작업·그 scope 의 것이면 그 세션, 다른 작업의 세션이나 무관한 폴더면 새 세션');

  // ---- argv.json (proposed API for the buttons)
  const ID = 'svnwt.svn-worktree';
  const parse = (t) => JSON.parse(t.replace(/^\s*\/\/.*$/gm, ''));
  assert.deepStrictEqual(parse(withProposedApi('{\n}\n', ID)), { 'enable-proposed-api': [ID] });
  let a = withProposedApi('// comment\n{\n\t// keep\n\t"locale": "ko",\n\t"enable-crash-reporter": false\n}\n', ID);
  assert.deepStrictEqual(parse(a), { locale: 'ko', 'enable-crash-reporter': false, 'enable-proposed-api': [ID] });
  assert.ok(a.includes('// keep'));
  a = withProposedApi('{\n\t"enable-proposed-api": ["other.ext"],\n\t"locale": "ko"\n}', ID);
  assert.deepStrictEqual(parse(a), { 'enable-proposed-api': [ID, 'other.ext'], locale: 'ko' });
  assert.deepStrictEqual(parse(withProposedApi('{ "enable-proposed-api": [ ] }', ID)), { 'enable-proposed-api': [ID] });
  assert.strictEqual(withProposedApi(a, ID), a);
  assert.throws(() => withProposedApi('', ID));
  ok('argv.json: 없던 키 추가, 있던 목록에 추가, 주석·다른 값 유지, 이미 있으면 그대로');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'svnwt-argv-'));
  try {
    const file = path.join(tmp, '.vscode', 'argv.json');
    assert.strictEqual(listedInArgv(ID, file), false);
    assert.deepStrictEqual(allowInArgv(ID, file), { file, changed: true });
    assert.ok(listedInArgv(ID, file) && !fs.existsSync(file + '.svnwt-backup'));
    assert.deepStrictEqual(allowInArgv(ID, file), { file, changed: false });
    fs.writeFileSync(file, '{\n\t"locale": "ko"\n}\n');
    assert.strictEqual(allowInArgv(ID, file).changed, true);
    assert.strictEqual(fs.readFileSync(file + '.svnwt-backup', 'utf8'), '{\n\t"locale": "ko"\n}\n');
    assert.deepStrictEqual(parse(fs.readFileSync(file, 'utf8')), { locale: 'ko', 'enable-proposed-api': [ID] });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  ok('argv.json 파일: 없으면 만들고, 바꿀 때만 이전 내용을 .svnwt-backup 으로 보관');

  console.log(`\nagents-window: ${step} checks passed`);
}

main().catch((e) => { console.error('FAILED', e && e.stack); process.exit(1); });
