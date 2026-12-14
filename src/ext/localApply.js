'use strict';
/**
 * 로컬 반영: put one task (pinned to a commit) on the SVN working copy with everything else set aside, build it,
 * look at it on the local site, then 커밋 준비 (changelist) or 되돌리기. Agents ask for the same through a queue
 * (svnwt_test_request); the user is asked before their request is applied (예 / 아니요 / 항상).
 *
 * While a task is applied: status bar item, commit detection (the user may commit straight from TortoiseSVN),
 * a warning when a working copy file is saved.
 */
const path = require('path');

function createLocalApply({ vscode, service, refreshAll, log, output, withCancel, withSteps, afterCommit, startCommitWatch, explainBlocked, attachToChat, saveUnsavedFor, unlessStale, taskState, liveFirst = null }) {
  let item = null;
  let timer = null;
  let busy = false;
  let lastCommitCheck = 0;
  let savedWarned = null;
  const asking = new Set();

  const cfg = () => vscode.workspace.getConfiguration('svnwt');
  const states = () => {
    const out = [];
    for (const s of service.listScopes()) { try { const st = service.testState(s.id); if (st) out.push(st); } catch (_) { /* scope gone */ } }
    return out;
  };
  const stateOf = (t) => { try { return service.testState(t.scopeId); } catch (_) { return null; } };
  const short = (sha) => (sha ? sha.slice(0, 8) : '');
  /**
   * Build output of one run. The output panel opens with its first line, that is only when a build really runs:
   * a 로컬 반영 without a build (none found, none wanted) leaves the panel alone.
   */
  const buildOutput = (head) => {
    let shown = false;
    return (line) => {
      if (!shown) {
        shown = true;
        output.appendLine(head);
        output.show(true);
        if (service.onProgress) { try { service.onProgress('빌드 중'); } catch (_) { /* progress only */ } }
      }
      output.appendLine(`  │ ${line}`);
    };
  };

  /** Build command not chosen yet for the scope: ask once (empty answer = no build). */
  async function ensureBuildChoice() { return true; } // the build is detected (MSBuild + .sln) or worked out by an agent
  async function askBuildChoiceUnused(t) {
    const scope = service.resolveScope(t.scopeId);
    if (typeof scope.localBuild === 'string') return true;
    const a = await vscode.window.showInformationMessage(
      `로컬 반영 후 실행할 빌드 명령을 정할까요? (scope ${scope.id})`,
      { modal: true, detail: '예: dotnet build Web\\Web.csproj\n또는 msbuild 경로가 들어 있는 build-local.cmd\nscope 폴더에서 cmd.exe로 실행합니다.' },
      '빌드 명령 설정…', '빌드 없이 반영');
    if (!a) return false;
    if (a === '빌드 없이 반영') { service.setLocalBuild(scope.id, ''); return true; }
    return setBuild(scope.id);
  }

  async function setBuild(scopeId) {
    const scope = service.resolveScope(scopeId || (await pickScopeId()));
    const v = await vscode.window.showInputBox({
      title: `로컬 반영 후 빌드 명령 (${scope.id})`,
      prompt: `${scope.svnPath}에서 cmd.exe로 실행합니다. 비우면 빌드하지 않습니다.`,
      value: scope.localBuild || '',
      placeHolder: 'dotnet build Web\\Web.csproj',
    });
    if (v === undefined) return false;
    service.setLocalBuild(scope.id, v);
    vscode.window.setStatusBarMessage(v.trim() ? `로컬 반영 빌드 명령: ${v.trim()}` : '로컬 반영 후 빌드하지 않습니다', 5000);
    return true;
  }

  async function pickScopeId() {
    const list = service.listScopes();
    if (list.length === 1) return list[0].id;
    const p = await vscode.window.showQuickPick(list.map((s) => ({ label: s.id, description: s.svnPath })), { title: 'scope 선택' });
    if (!p) throw new Error('scope를 고르지 않았습니다.');
    return p.label;
  }

  /** Another task holds the working copy: offer to take it back out first. */
  async function freeFor(t, st, what) {
    if (!st || st.task === t.id) return true;
    const a = await vscode.window.showWarningMessage(`#${st.no} "${st.title}" 작업이 로컬에 반영돼 있습니다. 되돌리고 #${t.no} 작업을 ${what}할까요?`, { modal: true }, `#${st.no} 되돌리고 ${what}`);
    if (!a) return false;
    const r = await endLocal(service.resolveTask(st.task).task, { quiet: true });
    return !!r;
  }

  function showBuild(b) {
    if (!b) return '';
    if (b.missing) return `, 빌드 못 함: ${b.missing}`;
    return b.ok ? `, 빌드 성공 (${(b.ms / 1000).toFixed(0)}초)` : `, 빌드 실패 (exit ${b.code})`;
  }

  /** The agent works out how to build the working copy, saves it (svnwt_local_build_set) and builds. */
  function agentBuild(t, b) {
    const scope = service.resolveScope(t.scopeId);
    const why = b && b.missing ? b.missing : b ? `빌드 실패 (exit ${b.code}), 로그: ${b.logFile}` : '';
    return attachToChat(`svnwt scope ${scope.id} 의 SVN working copy (${scope.svnPath}) 를 빌드하는 방법을 찾아줘. 지금 상태: ${why}. ` +
      'Visual Studio MSBuild 위치(vswhere)와 빌드할 .sln 을 찾고, svnwt_local_build_set 으로 명령을 저장한 뒤 svnwt_local_build_run 으로 빌드해서 결과를 알려줘. ' +
      '빌드 오류가 코드 문제면 working copy 를 고치지 말고 어떤 작업(worktree)에서 고쳐야 하는지 알려줘.');
  }

  const WHAT = { modified: '수정', merged: '수정', added: '추가', deleted: '삭제', replaced: '교체', conflicted: '충돌', missing: '없음' };
  /**
   * 로컬 반영 takes the other local changes out of the working copy until it is taken back: list them, and what the
   * user checks stays where it is (the local site's web.config etc.). The choice is remembered per scope and comes
   * checked the next time. Nothing else changed locally: no list. undefined: the list was closed (do not apply).
   */
  async function chooseKeep(t, plan) {
    if (!plan.choices.length) return [];
    const remembered = new Set(plan.remembered);
    const items = plan.choices.map((c) => {
      const dir = path.posix.dirname(c.path);
      const what = c.movedFrom ? `${c.movedFrom}에서 이동` : `${WHAT[c.item] || c.item}${c.inside ? ` (하위 ${c.inside}개 포함)` : ''}`;
      return { label: path.posix.basename(c.path), description: [what, dir === '.' ? '' : dir, c.changelist ? `changelist ${c.changelist}` : ''].filter(Boolean).join(' · '), picked: remembered.has(c.path), p: c.path };
    });
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true, ignoreFocusOut: true, matchOnDescription: true,
      title: `#${t.no} 로컬 반영: 다른 로컬 변경 ${items.length}개를 빼 둡니다${plan.always ? ` (이 작업과 겹치는 ${plan.always}개는 항상 빼 둠)` : ''}`,
      placeHolder: '그대로 둘 파일을 선택하세요. 나머지는 되돌릴 때 복구합니다.',
    });
    if (!picked) return undefined;
    const keep = picked.map((x) => x.p);
    const shown = new Set(plan.choices.map((c) => c.path));
    service.setLocalKeep(t.scopeId, [...plan.remembered.filter((p) => !shown.has(p)), ...keep]);
    return keep;
  }

  /**
   * With other local changes in the working copy: 합쳐서 반영 (they stay, files both changed are merged, a conflict
   * sets the user's version aside) or 빼 두고 반영 (the list of chooseKeep). The last answer of the scope comes first.
   * undefined: closed (do not apply).
   */
  async function chooseHow(t) {
    service._assertNoUnsavedWcOfTask(t.id, '로컬 반영을 하지'); // before the list: saving unsaved edits runs the command again
    const plan = await withSteps(`#${t.no} 다른 로컬 변경 확인 중…`, false, () => service.localApplyPlan(t.id));
    if (!plan.choices.length && !plan.always) return { keep: [], merge: false };
    const merge = { label: '합쳐서 반영', merge: true, detail: plan.overlap ? `로컬 변경을 그대로 두고 겹치는 파일 ${plan.overlap}개는 합칩니다. 충돌한 파일만 빼 둡니다.` : '로컬 변경을 그대로 두고 반영합니다.' };
    const aside = { label: '빼 두고 반영', merge: false, detail: '다른 로컬 변경을 빼 두고, 고른 파일만 남깁니다.' };
    const picked = await vscode.window.showQuickPick(plan.merge ? [merge, aside] : [aside, merge], {
      ignoreFocusOut: true, title: `#${t.no} 로컬 반영: 다른 로컬 변경이 있습니다`,
    });
    if (!picked) return undefined;
    service.setLocalMerge(t.scopeId, picked.merge);
    if (picked.merge) return { keep: [], merge: true };
    const keep = await chooseKeep(t, plan);
    return keep ? { keep, merge: false } : undefined;
  }

  /** "이 작업을 로컬에 반영" (the user's own: not asked again). Already applied at an older commit: re-apply. */
  // With 자동 반영 on, this is a switch to the task (src/ext/live.js); `legacy`: the 로컬 반영 that sets local changes aside.
  async function applyLocal(t, { legacy = false } = {}) {
    if (!t) return undefined;
    if (!legacy && liveFirst && (await liveFirst(t))) return undefined;
    const pending = service.pendingCommits().find((m) => m.kind === 'stash' && service.resolveTask(m.task).task.scopeId === t.scopeId);
    if (pending) { vscode.window.showWarningMessage(`#${service.resolveTask(pending.task).task.no} 작업이 커밋 준비된 상태입니다. 커밋하거나 커밋 준비를 취소한 뒤 반영하세요.`); return undefined; }
    const st = stateOf(t);
    if (st && st.task === t.id) {
      const info = await service.taskInfo(t.id, { checkSvn: false });
      // reverted by hand in the working copy (svn revert) since: not there any more, applied again like a new commit
      if (info.tip === st.sha && !(await service.testReverted(t.id)).length) {
        const a = await unlessStale(vscode.window.showInformationMessage(`#${t.no} 이미 로컬에 반영돼 있습니다 (${short(st.sha)}).`, '다시 빌드', '되돌리기'), () => taskState.applied(t));
        if (a === '다시 빌드') return rebuild(t);
        if (a === '되돌리기') return endLocal(t);
        return undefined;
      }
      if (!(await endLocal(t, { quiet: true }))) return undefined;
    } else if (!(await freeFor(t, st, '반영'))) return undefined;
    if (!(await ensureBuildChoice(t))) return undefined;
    const how = await chooseHow(t);
    if (!how) return undefined;
    const scope = service.resolveScope(t.scopeId);
    const buildOut = buildOutput(`── #${t.no} 로컬 반영 후 빌드${scope.localBuild && !scope.localBuildAuto ? `: ${scope.localBuild}` : ' (MSBuild·.sln 자동 찾기)'}`);
    let r;
    try {
      const q = await service.testRequest(t.id, { by: 'user' });
      r = await withCancel(`#${t.no} 로컬에 반영하는 중…`, (token) => service.testApplyItem(q.id, { token, onOutput: buildOut, keep: how.keep, merge: how.merge })).finally(refreshAll);
    } catch (e) {
      if (e.cancelled) { vscode.window.showInformationMessage(e.message); return undefined; }
      output.show(true);
      throw e;
    }
    if (!r.ok) return explainBlocked(t, r, { what: '로컬 반영' });
    reportApplied(t, r).catch((e) => log(`로컬 반영 알림: ${e.message}`)); // buttons answered later: do not hold the command
    return undefined;
  }

  async function reportApplied(t, r, { byAgent = false } = {}) {
    const conflicts = r.conflicts || [];
    const counts = [`파일 ${r.files.length}개`];
    if (r.merged && r.merged.length) counts.push(`합친 파일 ${r.merged.length}개`);
    if (conflicts.length) counts.push(`충돌로 빼 둔 파일 ${conflicts.length}개`);
    if (r.setAside > conflicts.length) counts.push(`빼 둔 변경 ${r.setAside - conflicts.length}개`);
    if (r.left && r.left.length) counts.push(`그대로 둔 변경 ${r.left.length}개`);
    const msg = `#${t.no} 로컬에 반영했습니다 (${counts.join(', ')}${showBuild(r.build)}).` +
      (byAgent ? ' 에이전트 테스트가 끝나면 되돌립니다.' : '');
    const buttons = byAgent ? ['지금 되돌리기'] : ['커밋 준비', '되돌리기'];
    if (conflicts.length) buttons.unshift('충돌 파일');
    if (r.build && !r.build.ok) buttons.unshift('에이전트에게 빌드 맡기기');
    if (r.build && !r.build.ok && r.build.logFile) buttons.unshift('빌드 로그');
    // answered later (from the notification center): only while this task is still the one applied
    const a = await unlessStale(r.build && !r.build.ok ? vscode.window.showWarningMessage(msg, ...buttons) : vscode.window.showInformationMessage(msg, ...buttons),
      (x) => (x === '빌드 로그' ? null : taskState.applied(t)));
    if (a === '빌드 로그') return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(r.build.logFile));
    if (a === '충돌 파일') return showConflicts(t, r);
    if (a === '에이전트에게 빌드 맡기기') return agentBuild(t, r.build);
    if (a === '커밋 준비') return prepare(t);
    if (a === '되돌리기' || a === '지금 되돌리기') return endLocal(t);
    return undefined;
  }

  /** Files 합쳐서 반영 could not merge: the user's set-aside version beside the task's one in the working copy. */
  async function showConflicts(t, r) {
    const items = r.conflicts.map((c) => ({ label: path.posix.basename(c.path), description: path.posix.dirname(c.path) === '.' ? '' : path.posix.dirname(c.path), detail: c.reason || '', c }));
    const pick = items.length === 1 ? items[0] : await vscode.window.showQuickPick(items, { title: `#${t.no} 충돌로 빼 둔 파일`, placeHolder: '내 변경과 작업 버전을 비교합니다. 내 변경은 되돌릴 때 복구합니다.' });
    if (!pick) return undefined;
    const abs = path.join(r.svnPath, ...pick.c.path.split('/'));
    if (!pick.c.copy) return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(abs));
    return vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(pick.c.copy), vscode.Uri.file(abs), `${path.posix.basename(pick.c.path)}: 내 변경 ↔ 작업`);
  }

  async function rebuild(t) {
    const st = t ? stateOf(t) : states()[0];
    if (!st) { vscode.window.showInformationMessage('로컬에 반영된 작업이 없습니다.'); return undefined; }
    const sc = service.resolveScope(st.scope);
    if (sc.localBuild === '') service.setLocalBuild(sc.id, null); // asked to build: detect again
    const buildOut = buildOutput(`── #${st.no} 다시 빌드${sc.localBuild ? `: ${sc.localBuild}` : ''}`);
    const b = await withCancel(`#${st.no} 빌드 중…`, (token) => service.runLocalBuild(sc.id, { token, onOutput: buildOut }));
    const a = await (b.ok ? vscode.window.showInformationMessage(`#${st.no} 빌드 성공 (${(b.ms / 1000).toFixed(0)}초)`)
      : vscode.window.showWarningMessage(`#${st.no} ${b.missing ? `빌드 못 함: ${b.missing}` : `빌드 실패 (exit ${b.code})`}`, ...(b.logFile ? ['빌드 로그'] : []), '에이전트에게 빌드 맡기기'));
    if (a === '빌드 로그') vscode.commands.executeCommand('vscode.open', vscode.Uri.file(b.logFile));
    if (a === '에이전트에게 빌드 맡기기') agentBuild(service.resolveTask(st.task).task, b);
    return undefined;
  }

  /** Take the applied task back out; everything set aside comes back. @returns the restore result (null: nothing done) */
  async function endLocal(t, { quiet = false } = {}) {
    const st = t ? stateOf(t) : states()[0];
    if (!st) { if (!quiet) vscode.window.showInformationMessage('로컬에 반영된 작업이 없습니다.'); refreshAll(); return null; }
    if (t && st.task !== t.id) { vscode.window.showInformationMessage(`#${t.no} 로컬에 반영돼 있지 않습니다 (반영된 작업: #${st.no}).`); return null; }
    const task = service.resolveTask(st.task).task;
    if (!st.ready) {
      vscode.window.showInformationMessage(`#${task.no} ${st.building ? '빌드 중' : '로컬에 반영하는 중'}입니다. 진행 알림에서 취소하거나 끝난 뒤 되돌리세요.`);
      return null;
    }
    let res;
    if (st.item) res = await withSteps(`#${task.no} 로컬 반영을 되돌리는 중…`, false, () => service.testRelease(st.item, { by: 'user', summary: '사용자가 되돌림' }).then((x) => x.restore || x));
    else res = await withSteps(`#${task.no} 로컬 반영을 되돌리는 중…`, false, () => service.endTest(task.id));
    refreshAll();
    if (res && res.committed) { await afterCommit(task, res, ''); return res; }
    report(task, res, quiet);
    return res || {};
  }

  function report(task, res, quiet) {
    if (!res) return;
    const edited = res.edited || [];
    const kept = res.kept || [];
    if (edited.length || kept.length) {
      const parts = [];
      if (edited.length) parts.push(`반영 중에 고친 작업 파일 ${edited.length}개(${edited.map((e) => e.path).join(', ')})는 보관본에 복사하고 되돌렸습니다`);
      if (kept.length) parts.push(`빼 둔 변경 ${kept.length}개(${kept.map((k) => k.path).join(', ')})는 되돌리지 못해 보관본에 있습니다`);
      vscode.window.showWarningMessage(`#${task.no}: ${parts.join('. ')}.`, '보관본 보기')
        .then((a) => { if (a && res.stash) vscode.commands.executeCommand('svnwt.saved.show', task.scopeId, `stash/${path.basename(res.stash)}`); });
    } else if (!quiet) {
      vscode.window.setStatusBarMessage(`#${task.no} 로컬 반영을 되돌렸습니다${res.restored ? ` (빼 둔 변경 ${res.restored}개 복구)` : ''}`, 6000);
    }
    if (res.errors && res.errors.length) log(`#${task.no} 되돌리기 중 오류:\n${res.errors.join('\n')}`);
  }

  /** 커밋 준비 of the applied task: add the changelist, watch the commit. */
  async function prepare(t) {
    const r = await withSteps(`#${t.no} 커밋 준비 중…`, false, () => service.prepareFromLocal(t.id)).finally(refreshAll);
    if (r.committed) return checkCommitted(true);
    try { await vscode.env.clipboard.writeText(require('fs').readFileSync(r.messageFile, 'utf8').trim()); } catch (_) { /* no message file */ }
    startCommitWatch(t);
    unlessStale(vscode.window.showInformationMessage(
      `#${t.no} 커밋 준비 완료. TortoiseSVN 커밋 창에 이 작업 파일 ${r.files.length}개만 있고, 커밋 메시지는 클립보드에 있습니다.` +
      (r.setAside ? ` 빼 둔 변경 ${r.setAside}개는 커밋 뒤에 되돌립니다.` : ''),
      '커밋 준비 취소'), () => taskState.prepared(t)).then((a) => { if (a) vscode.commands.executeCommand('svnwt.cancelCommit', t.id); });
    return undefined;
  }

  /** Committed straight from TortoiseSVN while applied: clean up like after a commit. */
  async function checkCommitted(force = false) {
    if (!force && Date.now() - lastCommitCheck < 5000) return;
    lastCommitCheck = Date.now();
    for (const st of states().filter((x) => x.phase === 'ready')) {
      let done = false;
      try { done = await service.commitDone(st.task); } catch (e) { log(`로컬 반영 커밋 확인: ${e.message}`); }
      if (!done) continue;
      const task = service.resolveTask(st.task).task;
      log(`#${task.no}: 로컬 반영 중에 SVN 커밋됨 → 정리`);
      const res = await withSteps(`#${task.no} 커밋 완료: 마무리하는 중…`, false, () => service.endCommit(task.id));
      refreshAll();
      await afterCommit(task, res, '');
    }
  }

  /** Agent requests: ask the user (예 / 아니요 / 항상) and apply. */
  async function pump() {
    for (const s of service.listScopes()) {
      let it = null;
      try { it = await service.testClaimNext(s.id); } catch (e) { log(`테스트 큐 (${s.id}): ${e.message}`); }
      if (!it || asking.has(it.id)) continue;
      asking.add(it.id);
      ask(it).catch((e) => { log(`테스트 요청 ${it.id}: ${e.message}`); output.show(true); }).finally(() => { asking.delete(it.id); refreshAll(); });
    }
  }

  async function ask(it) {
    const mode = cfg().get('localApply.agentRequests') || 'ask';
    let a = mode === 'always' ? '예' : mode === 'never' ? '아니요' : null;
    if (!a) {
      a = await vscode.window.showInformationMessage(
        `에이전트가 #${it.no} "${it.title}" 작업을 로컬에 반영해 테스트하려고 합니다 (커밋 ${short(it.sha)}${it.writes ? ', DB에 쓰는 테스트' : ''}${it.note ? `: ${it.note}` : ''}). ${service.resolveScope(service.resolveTask(it.task).task.scopeId).localMerge ? '로컬 변경과 합쳐서 반영합니다.' : '다른 로컬 변경은 테스트가 끝날 때까지 빼 둡니다.'} 반영할까요?`,
        '예', '아니요', '항상');
    }
    if (a === '항상') {
      await cfg().update('localApply.agentRequests', 'always', vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage('앞으로 에이전트의 로컬 반영 요청은 묻지 않고 반영합니다 (svnwt.localApply.agentRequests 설정)', 8000);
    }
    if (a !== '예' && a !== '항상') { await service.testReject(it.id, a === '아니요' ? '사용자가 거절했습니다.' : '사용자가 답하지 않고 닫았습니다.'); return; }
    const t = service.resolveTask(it.task).task;
    if (service.testState(t.scopeId) || service.pendingCommits().some((m) => service.resolveTask(m.task).task.scopeId === t.scopeId)) {
      await service._testUpdate(it.id, { status: 'queued' }); // the working copy got busy while asking: wait again
      return;
    }
    // unsaved edits in the working copy: ask to save them first (applying would leave those editors stale)
    try { service._assertNoUnsavedWc(t.scopeId, '로컬 반영을 하지'); } catch (e) {
      const s = e.code === 'UNSAVED' && saveUnsavedFor ? await saveUnsavedFor(e) : 'none';
      if (s !== 'saved') { await service.testReject(it.id, s === 'cancelled' ? 'working copy 에 저장하지 않은 편집이 있어 사용자가 취소했습니다.' : e.message); return; }
    }
    const scope = service.resolveScope(t.scopeId);
    // an agent's test: the build output is written, the panel stays as it is (the user did not ask for this build)
    if (scope.localBuild) output.appendLine(`── #${t.no} 로컬 반영 (에이전트 테스트) 후 빌드: ${scope.localBuild}`);
    const r = await withCancel(`#${t.no} 로컬에 반영하는 중 (에이전트 테스트)…`, (token) => service.testApplyItem(it.id, { token, keep: scope.localKeep || [], merge: !!scope.localMerge, onOutput: (line) => output.appendLine(`  │ ${line}`) }));
    refreshAll();
    if (!r.ok) { vscode.window.showWarningMessage(`#${t.no} 로컬에 반영하지 못했고, 이유는 에이전트에게 전달했습니다. ${(r.blocked || []).map((b) => b.path).join(', ')}`); return; }
    reportApplied(t, r, { byAgent: true }).catch((e) => log(`로컬 반영 알림: ${e.message}`));
  }

  function updateItem() {
    const list = states();
    if (!list.length) { if (item) item.hide(); return; }
    const st = list[0];
    if (!item) item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 101);
    item.text = st.ready ? `$(beaker) #${st.no} 로컬 반영됨${st.by === 'agent' ? ' (에이전트 테스트)' : ''}`
      : `$(sync~spin) #${st.no} ${st.building ? '빌드 중' : '로컬에 반영하는 중'}`;
    item.tooltip = `"${st.title}" (커밋 ${short(st.sha)}) 로컬 반영됨\n${st.svnPath}\n커밋 준비 · 다시 빌드 · 되돌리기`;
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    item.command = 'svnwt.localApplyMenu';
    item.show();
  }

  async function menu() {
    const st = states()[0];
    if (!st) { vscode.window.showInformationMessage('로컬에 반영된 작업이 없습니다.'); return undefined; }
    const t = service.resolveTask(st.task).task;
    if (!st.ready) { vscode.window.showInformationMessage(`#${t.no} ${st.building ? '빌드 중' : '로컬에 반영하는 중'}입니다. 끝난 뒤 다시 누르세요.`); return undefined; }
    const p = await vscode.window.showQuickPick([
      { label: '$(check) 커밋 준비', v: 'prepare', description: 'changelist 만들기' },
      { label: '$(tools) 다시 빌드', v: 'build' },
      { label: '$(discard) 되돌리기', v: 'end', description: '빼 둔 변경 복구' },
      { label: '$(preview) 리뷰 열기', v: 'review' },
    ], { title: `#${t.no} ${t.title}: 로컬 반영됨 (${short(st.sha)})` });
    if (!p) return undefined;
    if (p.v === 'prepare') return prepare(t);
    if (p.v === 'build') return rebuild(t);
    if (p.v === 'end') return endLocal(t);
    return vscode.commands.executeCommand('svnwt.openReview', t.id);
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      updateItem();
      await checkCommitted();
      await pump();
    } catch (e) { log(`로컬 반영 확인: ${e.message}`); } finally { busy = false; }
  }

  function start(ctx) {
    timer = setInterval(tick, 4000);
    ctx.subscriptions.push({ dispose: () => { clearInterval(timer); if (item) item.dispose(); } });
    ctx.subscriptions.push(vscode.window.onDidChangeWindowState((w) => { if (w.focused) { lastCommitCheck = 0; tick(); } }));
    ctx.subscriptions.push(vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme !== 'file') return;
      for (const st of states()) {
        const inside = doc.uri.fsPath.toLowerCase().startsWith(st.svnPath.toLowerCase() + path.sep);
        if (!inside || savedWarned === st.at) continue;
        savedWarned = st.at;
        vscode.window.showWarningMessage(`#${st.no} 로컬 반영 중에 working copy 파일을 저장했습니다. 이 작업 파일의 수정은 되돌릴 때 보관본으로 옮기니 worktree에서 고치세요.`);
      }
    }));
    service.testResetAsking().catch((e) => log(`테스트 큐: ${e.message}`)).finally(tick);
  }

  return { start, tick, applyLocal, endLocal, rebuild, prepare, setBuild, menu, stateOf };
}

module.exports = { createLocalApply };
