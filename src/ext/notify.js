'use strict';
/**
 * Notifications whose buttons are pressed later.
 *
 * VS Code hides a notification after a few seconds and keeps it in the notification center; an extension cannot
 * close it. So "커밋 취소", "되돌리기", "보관" … stay there, and can be pressed, long after the task was committed,
 * archived or put back. `unlessStale` asks, at the moment a button is pressed, whether the question still applies:
 * when it does not, nothing runs and one line says why.
 */
function createNotify(vscode) {
  /**
   * @param {Thenable<string|undefined>} question the pending showInformationMessage / showWarningMessage
   * @param {(answer:string)=>string|null|undefined} gone why the answer no longer applies (a sentence), or nothing
   * @returns {Promise<string|undefined>} the answer, or undefined when it was dismissed or no longer applies
   */
  async function unlessStale(question, gone) {
    const a = await question;
    if (!a) return undefined;
    let why = null;
    try { why = gone(a); } catch (e) { why = e && e.message; }
    if (!why) return a;
    vscode.window.showInformationMessage(`${why} "${a}" 버튼은 실행하지 않았습니다.`);
    return undefined;
  }
  return { unlessStale };
}

/** Why a notification about a task in some state no longer applies (null: it still does). */
function createTaskStates(service) {
  const task = (id) => { try { return service.resolveTask(id).task; } catch (_) { return null; } };
  const name = (t) => `#${t.no}`;
  return {
    /** 커밋 준비됨: the working copy holds only this task and waits for the commit. */
    prepared(t) {
      const cur = task(t.id);
      if (!cur) return `${name(t)} 작업이 없습니다.`;
      if (service.pendingCommits().some((m) => m.task === t.id && m.kind !== 'test')) return null;
      if (cur.status === 'active' && cur.prepared) return null; // marked while 자동 반영 has it on the working copy
      return cur.status === 'committed' || cur.status === 'archived' ? `${name(t)}: 이미 SVN에 커밋한 작업입니다.` : `${name(t)}: 커밋 준비 상태가 아닙니다.`;
    },
    /** 로컬 반영됨 */
    applied(t) {
      const cur = task(t.id);
      if (!cur) return `${name(t)} 작업이 없습니다.`;
      let st = null;
      try { st = service.testState(cur.scopeId); } catch (_) { /* scope gone */ }
      return st && st.task === t.id ? null : `${name(t)}: 로컬에 반영돼 있지 않습니다.`;
    },
    /** 커밋 완료, not archived yet */
    committed(t) {
      const cur = task(t.id);
      if (!cur) return `${name(t)} 작업이 없습니다.`;
      if (cur.status === 'committed') return null;
      return cur.status === 'archived' ? `${name(t)}: 이미 보관한 작업입니다.` : `${name(t)}: 다시 진행 중인 작업입니다.`;
    },
    /** 진행 중 / 커밋 대기, with its worktree */
    open(t) {
      const cur = task(t.id);
      if (!cur) return `${name(t)} 작업이 없습니다.`;
      if (cur.status === 'active' || cur.status === 'landed') return null;
      return cur.status === 'archived' ? `${name(t)}: 이미 보관한 작업입니다.` : `${name(t)}: 이미 SVN에 커밋한 작업입니다.`;
    },
  };
}

module.exports = { createNotify, createTaskStates };
