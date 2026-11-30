'use strict';
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');

const STATUS_LABEL = {
  active: '진행 중',
  landed: '커밋 대기',
  committed: '커밋 완료',
  archived: '보관됨',
};
// longer wording for tooltips / review header
const STATUS_TEXT = {
  active: '진행 중 (worktree 에서 작업)',
  landed: 'SVN changelist 준비됨 · 사람의 커밋 대기',
  committed: 'SVN 커밋 완료',
  archived: '보관됨 (worktree 삭제, 커밋 기록 보관)',
};
const STATUS_ICON = {
  active: new vscode.ThemeIcon('git-branch', new vscode.ThemeColor('charts.blue')),
  landed: new vscode.ThemeIcon('checklist', new vscode.ThemeColor('charts.yellow')),
  committed: new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('charts.green')),
  archived: new vscode.ThemeIcon('archive'),
};
const LOCAL_ICON = new vscode.ThemeIcon('beaker', new vscode.ThemeColor('charts.orange'));
const PREPARED_ICON = new vscode.ThemeIcon('repo-push', new vscode.ThemeColor('charts.orange'));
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
/** Stored times are UTC ISO strings: shown in the local time of this PC. */
const localTime = (s) => { const d = s ? new Date(s) : null; return d && !Number.isNaN(d.getTime()) ? d.toLocaleString() : (s || '-'); };
const FILE_ICON = { A: 'diff-added', M: 'diff-modified', D: 'diff-removed', R: 'diff-renamed', C: 'diff-added' };
// The tree and the review are re-read on every svnwt event (each agent step). The list of uncommitted worktree
// files (git status, the one thing git cannot answer from its own files) may be this old; a save / create / delete
// in a worktree, the window getting the focus and the end of a burst of events read it anew (service.worktreeTouched).
const UI_WT_MAX_AGE_MS = 5000;
const TREE_FILES_MAX = 300; // changed files listed under a task

class TaskTree {
  constructor(service) {
    this.service = service;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
    this.error = null;
  }

  refresh() { this._emitter.fire(); }

  getTreeItem(el) { return el.item; }

  async getChildren(el) {
    try {
      if (!el) {
        const scopes = this.service.listScopes();
        if (!scopes.length) return [];
        const rulesNode = () => {
          const rules = this.service.listRules();
          const fresh = rules.filter((r) => Date.now() - Date.parse(r.at) < 24 * 3600 * 1000).length;
          const it = new vscode.TreeItem('규칙', vscode.TreeItemCollapsibleState.Collapsed);
          it.description = `${rules.length}개${fresh ? ` · 오늘 추가 ${fresh}` : ''}`;
          it.tooltip = '작업·리뷰에서 준 피드백이 작업 구분 없이 쌓이는 규칙. Copilot·에이전트가 묻지 않고 바로 저장하고, 모든 작업과 Copilot 채팅에 지침으로 들어갑니다. 필요 없는 규칙은 여기서 삭제.';
          it.iconPath = new vscode.ThemeIcon('law');
          it.contextValue = 'rules';
          it.id = 'rules';
          return { kind: 'rules', item: it };
        };
        return [...scopes.map((s) => {
          const it = new vscode.TreeItem(s.id, vscode.TreeItemCollapsibleState.Expanded);
          it.description = `SVN r${s.revision}`;
          it.tooltip = new vscode.MarkdownString(`**${s.id}**\n\n- SVN 경로: \`${s.svnPath}\`\n- URL: ${s.url}\n- 기준: r${s.revision}${s.mixedRevision ? ` / mixed ${s.mixedRevision}` : ''}\n- 저장 위치: \`${s.home}\`\n- 마지막 snapshot: ${localTime(s.lastSnapshotAt)}`);
          it.iconPath = new vscode.ThemeIcon('repo');
          it.contextValue = 'scope';
          it.resourceUri = vscode.Uri.file(s.svnPath);
          return { kind: 'scope', scope: s, item: it };
        }), rulesNode()];
      }
      if (el.kind === 'rules') {
        const out = this.service.listRules().slice().reverse().map((r) => {
          const it = new vscode.TreeItem(r.text);
          const isNew = Date.now() - Date.parse(r.at) < 24 * 3600 * 1000;
          it.description = `${isNew ? '새 규칙 · ' : ''}${String(r.at).slice(0, 10)}${r.taskNo ? ` · #${r.taskNo}` : ''}`;
          it.iconPath = new vscode.ThemeIcon(isNew ? 'sparkle' : 'circle-small-filled', isNew ? new vscode.ThemeColor('charts.yellow') : undefined);
          it.tooltip = new vscode.MarkdownString(`**${r.text}**${r.why ? `\n\n이유: ${r.why}` : ''}\n\n- 추가: ${r.at.replace('T', ' ').slice(0, 16)} (${r.by})${r.taskNo ? `\n- 작업: #${r.taskNo} ${r.taskTitle || ''}` : ''}${r.updatedAt ? `\n- 수정: ${r.updatedAt.replace('T', ' ').slice(0, 16)}` : ''}`);
          it.contextValue = 'rule';
          it.id = 'rule:' + r.id;
          return { kind: 'rule', rule: r, item: it };
        });
        if (!out.length) {
          const it = new vscode.TreeItem('아직 없음 — 작업이나 리뷰에 피드백을 주면 여기에 저장됩니다');
          it.iconPath = new vscode.ThemeIcon('info');
          out.push({ kind: 'hint', item: it });
        }
        for (const s of this.service.listScopes()) {
          let d = { dir: null, none: false, auto: true };
          try { d = this.service.instructionsDir(s.id); } catch (_) { /* scope gone */ }
          const base = s.wcRoot || s.svnPath;
          const shown = d.dir ? (path.relative(base, d.dir) || '.') : d.none ? '사용 안 함' : '못 찾음';
          let n = 0;
          try { if (d.dir) n = fs.readdirSync(d.dir).filter((x) => /\.md$/i.test(x)).length; } catch (_) { /* gone */ }
          const it = new vscode.TreeItem(`프로젝트 지침${this.service.listScopes().length > 1 ? ` (${s.id})` : ''}: ${shown}`);
          it.description = d.dir ? `${n}개${d.auto ? ' · 자동' : ''}` : '';
          it.tooltip = `${d.dir || ''}\n\nCopilot·에이전트가 반드시 지키도록 작업마다 전달하는 .github/instructions 폴더입니다. 눌러서 바꾸기 (working copy 아래에서 찾은 것 중 고름, 여러 개면 기본은 첫 번째).`;
          it.iconPath = new vscode.ThemeIcon('law');
          it.command = { command: 'svnwt.setInstructionsFolder', title: '프로젝트 지침 폴더 선택', arguments: [s.id] };
          out.unshift({ kind: 'hint', item: it });
        }
        const files = this.instructionFiles ? this.instructionFiles() : [];
        if (files.length) {
          const it = new vscode.TreeItem('다른 지침 파일', vscode.TreeItemCollapsibleState.Collapsed);
          it.description = `${files.length}개`;
          it.tooltip = 'Copilot 이 읽는 다른 지침 파일 (svnwt 가 관리하지 않음)';
          it.iconPath = new vscode.ThemeIcon('files');
          it.id = 'instrFiles';
          out.push({ kind: 'instrFiles', files, item: it });
        }
        {
          const ex = this.service.listExamples();
          const bad = ex.filter((e) => e.kind === 'bad').length;
          const it = new vscode.TreeItem('리뷰 예시', ex.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
          it.description = ex.length ? `고친 예 ${bad} · 좋은 예 ${ex.length - bad}` : '아직 없음';
          it.tooltip = '에이전트가 처음 리뷰 대기로 올린 코드와 SVN 에 커밋된 코드를 비교해 작업이 커밋될 때 자동으로 쌓입니다. 고친 예: 리뷰에서 바뀐 부분 (처음 → 최종). 좋은 예: 바뀌지 않고 커밋된 부분. 같은 파일·폴더를 고치는 작업에 Copilot·에이전트가 참고하도록 전달합니다.';
          it.iconPath = new vscode.ThemeIcon('mortar-board');
          it.id = 'examples';
          out.push({ kind: 'examples', item: it });
        }
        return out;
      }
      if (el.kind === 'examples') {
        try { await this.service.harvestExamples(); } catch (_) { /* show what is there */ }
        return this.service.listExamples().slice().reverse().map((e) => {
          const it = new vscode.TreeItem(`${e.kind === 'bad' ? '고친 예' : '좋은 예'}: ${e.file}`);
          it.description = `#${e.taskNo} · ${String(e.at).slice(0, 10)}`;
          it.tooltip = `${e.kind === 'bad' ? '리뷰에서 바뀐 부분' : '바뀌지 않고 커밋된 부분'}\n작업 #${e.taskNo} ${e.taskTitle || ''}\n${e.file}\n\n눌러서 보기`;
          it.iconPath = new vscode.ThemeIcon(e.kind === 'bad' ? 'diff-modified' : 'pass', new vscode.ThemeColor(e.kind === 'bad' ? 'charts.orange' : 'charts.green'));
          it.contextValue = 'example';
          it.id = 'example:' + e.id;
          it.command = { command: 'svnwt.openExample', title: '리뷰 예시 보기', arguments: [{ example: e }] };
          return { kind: 'example', example: e, item: it };
        });
      }
      if (el.kind === 'commits') {
        return el.commits.map((c) => {
          const it = new vscode.TreeItem(c.subject || c.sha.slice(0, 8));
          it.description = `${c.sha.slice(0, 8)} · ${new Date(c.date).toLocaleString()}`;
          it.tooltip = `${c.sha}\n${c.author}, ${c.date}\n${c.subject}`;
          it.iconPath = new vscode.ThemeIcon('git-commit');
          it.command = { command: 'svnwt.openCommit', title: '커밋 변경 보기', arguments: [el.task.id, c.sha] };
          return { kind: 'commit', item: it };
        });
      }
      if (el.kind === 'instrFiles') {
        return el.files.map((f) => {
          const it = new vscode.TreeItem(path.basename(f.file));
          it.description = `${f.where} · ${new Date(f.mtime).toISOString().slice(0, 10)}`;
          it.tooltip = f.file;
          it.iconPath = new vscode.ThemeIcon('markdown');
          it.resourceUri = vscode.Uri.file(f.file);
          it.command = { command: 'vscode.open', title: '열기', arguments: [vscode.Uri.file(f.file), { preview: true }] };
          return { kind: 'file', item: it };
        });
      }
      if (el.kind === 'archive') {
        return this.service.listArchived({ scope: el.scope.id }).map((t) => {
          const it = new vscode.TreeItem(`#${t.no} ${t.title}`);
          const a = t.archive;
          const before = a && a.statusBefore === 'committed' ? 'SVN 커밋됨' : a ? '커밋 안 함' : '';
          it.description = [String(t.archivedAt || '').slice(0, 10), before, a ? `커밋 ${a.commits}개` : '기록 없음'].filter(Boolean).join(' · ');
          it.iconPath = new vscode.ThemeIcon(a ? 'history' : 'archive');
          const lines = [`**#${t.no} ${t.title}**`, '', t.description || '', '', `- 생성: ${localTime(t.createdAt)}`, `- 보관: ${localTime(t.archivedAt)}`];
          if (t.committedAt) lines.push(`- SVN 커밋: ${localTime(t.committedAt)}`);
          lines.push(a ? `- 커밋 ${a.commits}개 · 파일 ${a.files}개` : '- 0.4.7 이하 버전에서 정리되어 커밋 기록이 없습니다');
          it.tooltip = new vscode.MarkdownString(lines.join('\n'));
          it.contextValue = 'task.archived';
          it.command = { command: 'svnwt.openReview', title: '기록 보기', arguments: [{ kind: 'task', task: t }, { preserveFocus: true }] };
          it.id = 'archived:' + t.id;
          return { kind: 'task', task: t, item: it };
        });
      }
      if (el.kind === 'scope') {
        const tasks = this.service.listTasks({ scope: el.scope.id });
        const archived = this.service.listArchived({ scope: el.scope.id });
        const tail = [];
        if (archived.length) {
          const it = new vscode.TreeItem('보관된 작업', vscode.TreeItemCollapsibleState.Collapsed);
          it.description = `${archived.length}개`;
          it.tooltip = '정리한 작업의 커밋 기록, 리뷰, 에이전트 대화';
          it.accessibilityInformation = { label: `보관된 작업 ${archived.length}개` };
          it.iconPath = new vscode.ThemeIcon('history');
          it.contextValue = 'archive';
          it.id = 'archive:' + el.scope.id;
          tail.push({ kind: 'archive', scope: el.scope, item: it });
        }
        if (!tasks.length) {
          const it = new vscode.TreeItem('작업 없음 — + 버튼으로 새 작업 만들기');
          it.command = { command: 'svnwt.createTask', title: '새 작업', arguments: [el] };
          it.iconPath = new vscode.ThemeIcon('info');
          return [{ kind: 'hint', item: it }, ...tail];
        }
        // what is on the scope's working copy now: a task applied for a local test, or a prepared commit (one small file each)
        let local = null;
        let commit = null;
        try { local = this.service.testState(el.scope.id); } catch (_) { /* none */ }
        try { commit = this.service.commitState(el.scope.id); } catch (_) { /* none */ }
        const onWc = (local && local.task) || (commit && commit.task) || null;
        return [...tasks.slice().reverse().map((t) => {
          const it = new vscode.TreeItem(`#${t.no} ${t.title}`, vscode.TreeItemCollapsibleState.Collapsed);
          const mineLocal = local && local.task === t.id ? local : null;
          const prepared = !mineLocal && !!commit && commit.task === t.id;
          const open = t.status === 'active' || t.status === 'landed';
          const state = mineLocal ? 'local' : prepared ? 'prepared' : t.status;
          const label = stateLabel(t, { local: mineLocal, prepared });
          const nFiles = t.landed && t.landed.files ? t.landed.files.length : null;
          it.description = label + (state === 'landed' && nFiles !== null ? ` · ${nFiles}파일` : '') + (mineLocal && mineLocal.ready && mineLocal.by === 'agent' ? ' · 에이전트 테스트' : '');
          it.iconPath = mineLocal ? (mineLocal.ready ? LOCAL_ICON : new vscode.ThemeIcon('loading~spin')) : prepared ? PREPARED_ICON : STATUS_ICON[t.status];
          // context value: task.<state>[.empty][.busy][.leftovers][.waiting][.running] (the menus in package.json match on it)
          it.contextValue = 'task.' + state;
          // nothing committed yet: nothing to apply or commit
          if (state === 'active' && this.service.taskHasNoCommits(el.scope, t)) it.contextValue += '.empty';
          // another task is on the working copy (applied or its commit prepared): no one-click apply / commit here
          if (open && !mineLocal && !prepared && onWc && onWc !== t.id) it.contextValue += '.busy';
          if (t.status === 'active' && t.waitFor && t.waitFor.tasks.length) {
            const pending = t.waitFor.tasks.filter((w) => { const o = tasks.find((x) => x.id === w.id); return o && o.status === 'landed'; });
            it.description += pending.length ? ` · #${pending.map((w) => w.no).join(', #')} 커밋 후` : ' · rebase 후 반영';
          }
          if (state === 'landed' && tasks.some((o) => o.status === 'active' && o.waitFor && o.waitFor.tasks.some((w) => w.id === t.id))) it.description += ' · 먼저 커밋';
          const nLeft = t.status === 'committed' && Array.isArray(t.leftovers) ? t.leftovers.length : 0;
          if (nLeft) {
            it.description += ` · 남은 변경 ${nLeft}`;
            it.contextValue += '.leftovers';
          }
          const ag = t.agent && t.agent.state;
          // "진행 중" says nothing next to what the agent is doing
          const rest = it.description === STATUS_LABEL.active ? '' : ' · ' + it.description;
          if (ag === 'running') {
            it.iconPath = new vscode.ThemeIcon('loading~spin');
            it.description = '에이전트 실행 중' + rest;
            it.contextValue += '.running';
          } else if (ag === 'waiting') {
            it.iconPath = new vscode.ThemeIcon('bell-dot', new vscode.ThemeColor('charts.yellow'));
            it.description = '명령 승인 대기' + rest;
            it.contextValue += '.waiting.running';
          } else if (ag === 'error') {
            it.description = '에이전트 오류' + rest;
          }
          it.tooltip = new vscode.MarkdownString(`**#${t.no} ${t.title}**\n\n${t.description || ''}\n\n- 상태: ${mineLocal || prepared ? label : (STATUS_TEXT[t.status] || t.status)}\n- 브랜치: \`${t.branch}\`\n- worktree: \`${t.workPath}\`\n- changelist: \`${t.changelist}\`\n- 생성: ${localTime(t.createdAt)}`);
          it.command = { command: 'svnwt.openReview', title: '리뷰', arguments: [{ kind: 'task', task: t }, { preserveFocus: true }] };
          it.id = 'task:' + t.id + ':' + state;
          return { kind: 'task', task: t, item: it };
        }), ...tail];
      }
      if (el.kind === 'task') {
        const info = await this.service.taskInfo(el.task.id, { checkSvn: false, wtMaxAgeMs: UI_WT_MAX_AGE_MS });
        const out = [];
        if (info.worktree && info.worktree.dirty && info.worktree.dirty.length) {
          const it = new vscode.TreeItem(`커밋되지 않은 변경 ${info.worktree.dirty.length}개`);
          it.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
          it.tooltip = `${info.worktree.dirty.slice(0, 20).map((d) => `${d.code} ${d.path}`).join('\n')}${info.worktree.dirty.length > 20 ? '\n…' : ''}\n\n눌러서 git 커밋`;
          if (['active', 'landed'].includes(el.task.status)) {
            it.contextValue = 'dirty';
            it.command = { command: 'svnwt.commitWorktree', title: 'git 커밋', arguments: [el.task.id] };
          }
          out.push({ kind: 'dirty', task: el.task, item: it });
        }
        if ((info.commits || []).length) {
          const it = new vscode.TreeItem(`커밋 ${info.commits.length}개`, vscode.TreeItemCollapsibleState.Collapsed);
          it.tooltip = '커밋별 변경 보기';
          it.iconPath = new vscode.ThemeIcon('git-commit');
          it.id = `commits:${el.task.id}`;
          out.push({ kind: 'commits', task: el.task, commits: info.commits, item: it });
        }
        if (!info.files.length) {
          const it = new vscode.TreeItem('변경된 파일 없음');
          it.iconPath = new vscode.ThemeIcon('circle-slash');
          out.push({ kind: 'hint', item: it });
        }
        // thousands of changed files (build output committed by mistake …): every refresh would send them all again
        for (const f of info.files.slice(0, TREE_FILES_MAX)) {
          const it = new vscode.TreeItem(path.posix.basename(f.path));
          it.description = `${path.posix.dirname(f.path) === '.' ? '' : path.posix.dirname(f.path)}  +${f.add || 0} -${f.del || 0}`;
          it.iconPath = new vscode.ThemeIcon(FILE_ICON[f.status] || 'file');
          it.tooltip = `${f.status} ${f.from ? f.from + ' → ' : ''}${f.path}`;
          it.command = { command: 'svnwt.openFileDiff', title: 'Diff', arguments: [el.task.id, f] };
          out.push({ kind: 'file', item: it });
        }
        if (info.files.length > TREE_FILES_MAX) {
          const it = new vscode.TreeItem(`나머지 ${(info.files.length - TREE_FILES_MAX).toLocaleString()}개 — 모든 변경 사항 보기`);
          it.iconPath = new vscode.ThemeIcon('ellipsis');
          it.tooltip = `변경된 파일 ${info.files.length.toLocaleString()}개 중 ${TREE_FILES_MAX}개만 표시했습니다. 리뷰 화면에서 모두 표시할 수 있습니다.`;
          it.command = { command: 'svnwt.openChanges', title: '모든 변경 사항 보기', arguments: [el.task.id] };
          out.push({ kind: 'hint', item: it });
        }
        return out;
      }
    } catch (e) {
      const it = new vscode.TreeItem(`오류: ${e.message.split('\n')[0]}`);
      it.tooltip = e.message;
      it.iconPath = new vscode.ThemeIcon('error');
      it.command = { command: 'svnwt.checkEnvironment', title: '환경 점검' };
      return [{ kind: 'hint', item: it }];
    }
    return [];
  }
}

module.exports = { TaskTree, STATUS_LABEL, STATUS_TEXT, UI_WT_MAX_AGE_MS, stateLabel, localTime };
