'use strict';
/**
 * One task as a row: the same state name, description and icon in the task tree (src/ext/tree.js) and in the task
 * list quick pick (svnwt.showTasks, the list of the Agents window, which shows no extension views).
 * No `vscode` here (test/agents-window.js).
 */
const viewed = require('../core/viewed');
const { liveRecord } = require('../core/live');
const STATUS_LABEL = {
  active: '진행 중',
  landed: '커밋 대기',
  committed: '커밋 완료',
  archived: '보관됨',
};
// [codicon, theme color]
const STATUS_ICON = {
  active: ['git-branch', 'charts.blue'],
  landed: ['checklist', 'charts.yellow'],
  committed: ['pass-filled', 'charts.green'],
  archived: ['archive'],
};
const LOCAL_ICON = ['beaker', 'charts.orange'];
const PREPARED_ICON = ['repo-push', 'charts.orange'];
const SPIN_ICON = ['loading~spin'];

/**
 * The one name of a task's state, shown the same in the tree, the review header and the review's status box.
 * local: the scope's local apply when it is this task's (service.testState), prepared: its commit is prepared.
 */
function stateLabel(t, { local = null, prepared = false } = {}) {
  if (local) return local.ready ? '로컬 반영됨' : (local.building ? '빌드 중…' : '로컬에 반영하는 중…');
  if (prepared) return '커밋 준비됨';
  if (t.status === 'active' && t.readyAt) return '리뷰 대기';
  return STATUS_LABEL[t.status] || t.status;
}

/** What is on the scope's working copy now: a task applied for a local test, or a prepared commit (one small file each). */
function scopeWcState(service, scopeId) {
  let local = null;
  let commit = null;
  let live = null;
  try { local = service.testState(scopeId); } catch (_) { /* none */ }
  try { commit = service.commitState(scopeId); } catch (_) { /* none */ }
  try { live = liveRecord(service.resolveScope(scopeId)); } catch (_) { /* none */ }
  return { local, commit, live };
}

/**
 * Where 자동 반영 has the task, for what the tree row and the review offer: 'live' (on the working copy now: nothing
 * left to apply), 'part' (there, but the user reverted some of its files in the working copy: 로컬에 반영 puts them
 * again), 'out' (kept out: 로컬에 반영 puts it in) or null. While a 로컬 반영 / 커밋 준비 holds the working copy
 * the live files are set aside, so nothing is 'live' then.
 * @param {object|null} live liveRecord of the scope
 */
function liveState(live, t, { local = null, commit = null } = {}) {
  if (!live || t.status !== 'active') return null;
  if ((local && local.task) || (commit && commit.task)) return null;
  if (live.tasks && live.tasks[t.id]) return (live.tasks[t.id].held || []).length ? 'part' : 'live';
  return live.out && live.out[t.id] ? 'out' : null;
}

/**
 * @param {object} scope
 * @param {object} t the task
 * @param {object[]} tasks the scope's tasks (who waits for whom)
 * @param {{local:object|null, commit:object|null}} wc scopeWcState of the scope
 * @returns {{state:string, label:string, description:string, icon:string[], contextValue:string}}
 *   contextValue: task.<state>[.empty][.busy][.live][.leftovers][.waiting][.running] (the menus in package.json match on it)
 */
function taskRow(service, scope, t, tasks, { local, commit, live = null }) {
  const onWc = (local && local.task) || (commit && commit.task) || null;
  const mineLocal = local && local.task === t.id ? local : null;
  const prepared = !mineLocal && !!commit && commit.task === t.id;
  const open = t.status === 'active' || t.status === 'landed';
  const state = mineLocal ? 'local' : prepared ? 'prepared' : t.status;
  const label = stateLabel(t, { local: mineLocal, prepared });
  const nFiles = t.landed && t.landed.files ? t.landed.files.length : null;
  let description = label + (state === 'landed' && nFiles !== null ? ` · ${nFiles}파일` : '') + (mineLocal && mineLocal.ready && mineLocal.by === 'agent' ? ' · 에이전트 테스트' : '');
  // 자동 반영 (src/core/live.js): on the working copy with the other tasks, or kept out by a collision
  if (live && t.status === 'active' && !mineLocal && !prepared) {
    const out = live.out && live.out[t.id];
    const held = live.tasks && live.tasks[t.id] ? (live.tasks[t.id].held || []).length : 0;
    if (live.tasks && live.tasks[t.id]) description += ` · 로컬 반영됨${held ? ` · 되돌린 파일 ${held}개` : ''}`;
    else if (out && out.by !== 'user') description += ` · 충돌: ${out.with.map((w) => (w === 'local' ? '로컬 변경' : `#${(tasks.find((x) => x.id === w) || {}).no || '?'}`)).join(', ')}`;
  }
  // how far the user got reading the diff (확인 / 보류, counted by the review: src/core/viewed.js)
  if (open) {
    try {
      const sm = viewed.readOf(scope, t.id).sum;
      if (sm && sm.total && (sm.ok || sm.hold)) description += (sm.ok === sm.total ? ' · 모두 확인' : ` · 확인 ${sm.ok}/${sm.total}`) + (sm.hold ? ` · 보류 ${sm.hold}` : '');
    } catch (_) { /* no marks */ }
  }
  let icon = mineLocal ? (mineLocal.ready ? LOCAL_ICON : SPIN_ICON) : prepared ? PREPARED_ICON : (STATUS_ICON[t.status] || ['circle-outline']);
  let contextValue = 'task.' + state;
  // nothing committed yet: nothing to apply or commit
  if (state === 'active' && service.taskHasNoCommits(scope, t)) contextValue += '.empty';
  // another task is on the working copy (applied or its commit prepared): no one-click apply / commit here
  const busy = open && !mineLocal && !prepared && onWc && onWc !== t.id;
  if (busy) contextValue += '.busy';
  // 자동 반영 has it on the working copy already: no 로컬에 반영 (커밋 준비 / 빌드 / 로컬에서 빼기 instead)
  if (liveState(live, t, { local, commit }) === 'live') contextValue += '.live';
  if (t.status === 'active' && t.waitFor && t.waitFor.tasks.length) {
    const pending = t.waitFor.tasks.filter((w) => { const o = tasks.find((x) => x.id === w.id); return o && o.status === 'landed'; });
    description += pending.length ? ` · #${pending.map((w) => w.no).join(', #')} 커밋 후` : ' · rebase 후 반영';
  }
  if (state === 'landed' && tasks.some((o) => o.status === 'active' && o.waitFor && o.waitFor.tasks.some((w) => w.id === t.id))) description += ' · 먼저 커밋';
  const nLeft = t.status === 'committed' && Array.isArray(t.leftovers) ? t.leftovers.length : 0;
  if (nLeft) {
    description += ` · 남은 변경 ${nLeft}`;
    contextValue += '.leftovers';
  }
  const ag = t.agent && t.agent.state;
  // "진행 중" says nothing next to what the agent is doing
  const rest = description === STATUS_LABEL.active ? '' : ' · ' + description;
  if (ag === 'running') {
    icon = SPIN_ICON;
    description = '에이전트 실행 중' + rest;
    contextValue += '.running';
  } else if (ag === 'waiting') {
    icon = ['bell-dot', 'charts.yellow'];
    description = '명령 승인 대기' + rest;
    contextValue += '.waiting.running';
  } else if (ag === 'error') {
    description = '에이전트 오류' + rest;
  }
  return { state, label, description, icon, contextValue };
}

/**
 * Why a task cannot be archived from the "여러 작업 보관" list (null: it can). Applied or prepared on the working
 * copy, or an agent still working in its worktree: archiving would pull the files from under them.
 * @param {{state:string, contextValue:string}} row taskRow
 */
function archiveBlock({ state, contextValue }) {
  if (state === 'local') return '로컬에 반영돼 있습니다';
  if (state === 'prepared') return '커밋 준비됨 상태입니다';
  if (/\.running/.test(contextValue)) return '에이전트가 실행 중입니다';
  return null;
}

/**
 * Every task not archived yet, as in the tree (per scope, newest first), with its row and archiveBlock.
 * @returns {Array<{scope:object, task:object, row:object, block:string|null}>}
 */
function archiveCandidates(service) {
  const out = [];
  for (const s of service.listScopes()) {
    const tasks = service.listTasks({ scope: s.id });
    const wc = scopeWcState(service, s.id);
    for (const t of tasks.slice().reverse()) {
      const row = taskRow(service, s, t, tasks, wc);
      out.push({ scope: s, task: t, row, block: archiveBlock(row) });
    }
  }
  return out;
}

/**
 * "사용 요약": what service.usageSummary() counted, as rows (tree node, quick pick of the Agents window).
 * Only what has a number to show; nothing before the first SVN commit of a task.
 * @returns {Array<{label:string, description:string, icon:string, tooltip:string}>}
 */
function usageRows(u) {
  if (!u || !u.committed) return [];
  const day = u.since && !Number.isNaN(Date.parse(u.since)) ? new Date(u.since).toLocaleDateString() : '';
  const rows = [{
    label: `SVN에 커밋한 작업 ${u.committed}개`, description: `최근 7일 ${u.committedLast7Days}개${day ? ` · ${day}부터` : ''}`, icon: 'check-all',
    tooltip: '작업마다 worktree에서 고치고, 확인한 작업만 working copy에 올려 커밋했습니다.',
  }];
  if (u.maxParallel >= 2) {
    rows.push({ label: `동시에 진행한 작업 최대 ${u.maxParallel}개`, description: `지금 ${u.active}개 진행 중`, icon: 'git-branch',
      tooltip: 'working copy 하나에서 여러 작업이 서로의 변경에 섞이지 않고 진행됐습니다.' });
  }
  if (u.reviewFindings) {
    rows.push({ label: `커밋 전에 리뷰에서 찾은 문제 ${u.reviewFindings}건`, description: `리뷰 ${u.reviews}회`, icon: 'search',
      tooltip: 'SVN에 올리기 전에 Copilot·에이전트 리뷰가 남긴 코멘트와 규칙·지침 위반 수입니다.' });
  }
  if (u.rules || u.examples) {
    rows.push({ label: `다음 작업에 적용되는 규칙 ${u.rules}개`, description: u.examples ? `리뷰 예시 ${u.examples}개` : '', icon: 'law',
      tooltip: '한 번 준 피드백은 규칙과 리뷰 예시로 남아 이후 모든 작업에 전달됩니다.' });
  }
  return rows;
}

module.exports = { STATUS_LABEL, stateLabel, scopeWcState, liveState, taskRow, usageRows, archiveBlock, archiveCandidates };
