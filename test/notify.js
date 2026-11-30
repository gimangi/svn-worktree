'use strict';
require('./hide-windows');
/**
 * Pure parts of the extension's notifications (no VS Code needed):
 * - src/ext/steps.js: what a progress notification shows of a service step (no counts, file lists, folders)
 * - src/ext/notify.js: a button pressed long after its notification was shown (from the notification center)
 *   runs only while the state it was about still holds
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\notify.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { shortStep, shortCommand } = require('../src/ext/steps');
const { createNotify, createTaskStates } = require('../src/ext/notify');

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);

async function main() {
  // ---- steps
  const cases = [
    ['[로컬 반영 #6] 시작: README 에 에이전트 설명 추가 (상태 active) (+0.0s)', '준비 중'],
    ['[로컬 반영 #6] 작업 변경 파일 1개. working copy 상태 읽는 중: C:\\Users\\me\\wc\\trunk (+0.4s)', 'working copy 상태를 읽는 중'],
    ['[로컬 반영 #6] svn status 8개 항목, 빼 둘 변경/changelist 8개. 보관본 저장: C:\\Users\\me\\wc.svnwt\\demo\\stash\\2026-11-30T09-43-03-901Z-6-readme (+0.9s)', '다른 로컬 변경을 보관하는 중'],
    ['[커밋 준비 #6] 보관본 저장 50/200 (+3.0s)', '다른 로컬 변경을 보관하는 중 (50/200)'],
    ['[로컬 반영 #6] working copy 전체 diff 저장 (추가 보관본) (+1.2s)', '다른 로컬 변경을 보관하는 중'],
    ['[로컬 반영 #6] 다른 변경 7개 revert, changelist 해제 (+1.6s)', '다른 로컬 변경을 빼 두는 중'],
    ['[로컬 반영 #6] 이 작업 변경 (커밋 ddf48475) 을 working copy 에 반영 (+2.0s)', '이 작업을 working copy 에 올리는 중'],
    ['[로컬 반영 #6] 완료: 이 작업 파일 1개만 working copy 에 있음 (빼 둔 변경 8개) (+4.5s)', 'working copy 에 올림'],
    ['[로컬 반영 #6] 반영 불가 (app/a.cpp, app/b.cpp): 원래 상태로 되돌리는 중 (+2.2s)', '원래 상태로 되돌리는 중'],
    ['[커밋 준비 #6] 실패: svn: E155004: Working copy locked. 원래 상태로 되돌리는 중 (+2.2s)', '원래 상태로 되돌리는 중'],
    ['[커밋 정리 #6] 시작 (커밋 판정, 남은 변경 정리, 빼 두었던 변경 복구)', '준비 중'],
    ['[커밋 정리 #6] 커밋 여부 확인 (+0.1s)', 'SVN 커밋 여부를 확인하는 중'],
    ['[커밋 정리 #6] 빼 두었던 변경 7개 복구 (+0.8s)', '빼 두었던 변경을 되돌려 놓는 중'],
    ['[커밋 정리 #6] 완료: 커밋됨, 복구 7개, 보관본에 남김 1개', '마무리 중'],
    ['[커밋 준비 갱신 #6] 새 커밋까지 working copy 에 반영 (+1.0s)', '이 작업을 working copy 에 올리는 중'],
    ['[로컬 빌드] 빌드 방법을 찾음: "C:\\Program Files\\Microsoft Visual Studio\\MSBuild.exe" Web.sln', '빌드 준비 중'],
    ['빌드 중', '빌드 중'],
    ['[로컬 빌드] 실패 (exit 1) 12.3s — 로그 C:\\Users\\me\\wc.svnwt\\demo\\builds\\x.log', '빌드 실패'],
  ];
  for (const [msg, want] of cases) assert.strictEqual(shortStep(msg), want, msg);
  // every step the service can report today: no drive letter, no backslash, short
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'service.js'), 'utf8');
  const lines = [...src.matchAll(/\bstep\((`[^`]*`|'[^']*')/g)].map((m) => m[1].slice(1, -1));
  assert(lines.length > 15, `step lines found: ${lines.length}`);
  for (const l of lines) {
    const filled = l.replace(/\$\{[^}]*\}/g, 'C:\\wc\\trunk\\app\\file.cpp');
    const s = shortStep(filled);
    assert(s && s.length <= 45 && !/[A-Za-z]:\\|\\/.test(s), `${l} -> ${s}`);
  }
  assert.strictEqual(shortStep('뭔가 새 단계: C:\\a\\b\\c 를 읽는 중'), '뭔가 새 단계');
  ok(`progress steps: ${cases.length} known lines, all ${lines.length} step lines of service.js give a short name without folders`);

  assert.strictEqual(shortCommand('svn --non-interactive status --xml --ignore-externals C:\\Users\\me\\wc\\trunk'), 'svn status');
  assert.strictEqual(shortCommand('$ git -c core.quotepath=false --git-dir=C:\\x\\repo.git log --reverse --format=%s a..b'), 'git log');
  assert.strictEqual(shortCommand('C:\\TortoiseSVN\\bin\\svn.exe cat -r BASE C:\\wc\\a.cpp'), 'svn cat');
  ok('slow command: "svn status", "git log" (no arguments, no paths)');

  // ---- stale answers
  const shown = [];
  const vscode = { window: { showInformationMessage: (m) => { shown.push(m); return Promise.resolve(undefined); } } };
  const { unlessStale } = createNotify(vscode);
  assert.strictEqual(await unlessStale(Promise.resolve('되돌리기'), () => null), '되돌리기');
  assert.strictEqual(await unlessStale(Promise.resolve(undefined), () => { throw new Error('not asked'); }), undefined);
  assert.strictEqual(await unlessStale(Promise.resolve('되돌리기'), () => '#6 은(는) 이미 보관했습니다.'), undefined);
  assert.deepStrictEqual(shown, ['#6 은(는) 이미 보관했습니다. "되돌리기" 버튼은 실행하지 않았습니다.']);
  ok('unlessStale: the answer passes while the state holds; otherwise nothing runs and one line says why');

  const tasks = { '6-a': { id: '6-a', no: 6, status: 'landed', scopeId: 'demo' } };
  let marker = { task: '6-a', kind: 'stash' };
  const service = {
    resolveTask: (id) => { if (!tasks[id]) throw new Error('none'); return { task: tasks[id] }; },
    pendingCommits: () => (marker ? [marker] : []),
    testState: () => (marker && marker.kind === 'test' ? { task: marker.task } : null),
  };
  const st = createTaskStates(service);
  const t = tasks['6-a'];
  assert.strictEqual(st.prepared(t), null);
  assert.strictEqual(st.open(t), null);
  assert(/로컬에 반영돼 있지 않습니다/.test(st.applied(t)));
  marker = { task: '6-a', kind: 'test' };
  assert.strictEqual(st.applied(t), null);
  assert(/커밋 준비된 상태가 아닙니다/.test(st.prepared(t)));
  marker = { task: '7-b', kind: 'stash' }; // another task is prepared now
  assert(/커밋 준비된 상태가 아닙니다/.test(st.prepared(t)));
  marker = null;
  t.status = 'committed';
  assert.strictEqual(st.committed(t), null);
  assert(/이미 SVN 에 커밋했습니다/.test(st.prepared(t)));
  assert(/이미 SVN 에 커밋했습니다/.test(st.open(t)));
  t.status = 'archived';
  assert(/이미 보관했습니다/.test(st.committed(t)));
  assert(/이미 보관했습니다/.test(st.open(t)));
  t.status = 'active'; // 커밋 완료 취소
  assert(/다시 진행 중/.test(st.committed(t)));
  assert(/작업이 없습니다/.test(st.open({ id: 'gone', no: 9 })));
  ok('task states: prepared / applied / committed / open, each with the reason it no longer holds');

  console.log(`# ${step} ok`);
}

main().catch((e) => { console.error('FAILED', e && e.stack); process.exit(1); });
