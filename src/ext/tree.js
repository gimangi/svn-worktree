'use strict';
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');

// the state name, description and icon of a task row: shared with the task list quick pick
const { STATUS_LABEL, stateLabel, scopeWcState, taskRow, usageRows, archiveBlock } = require('./taskRow');
// longer wording for tooltips / review header
const STATUS_TEXT = {
  active: 'worktree에서 작업 중',
  landed: 'working copy에 반영됨, SVN 커밋 대기',
  committed: 'SVN 커밋 완료',
  archived: 'worktree를 지우고 커밋 기록만 보관',
};
/** [codicon, theme color] of a row (taskRow) as a ThemeIcon */
const themeIcon = ([id, color]) => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);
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
    // "여러 작업 보관": the ids of the checked tasks while the task rows show checkboxes, null otherwise
    this.select = null;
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
          it.tooltip = '작업과 리뷰에서 준 피드백을 Copilot·에이전트가 규칙으로 저장합니다. 규칙은 모든 작업에 지침으로 들어갑니다.';
          it.iconPath = new vscode.ThemeIcon('law');
          it.contextValue = 'rules';
          it.id = 'rules';
          return { kind: 'rules', item: it };
        };
        // What using it has added up to, once there is something to show: the first SVN commit of a task.
        // The row itself costs nothing (task files the scope rows read anyway); the numbers are read when it is opened.
        const usageNode = () => {
          const done = scopes.reduce((n, s) => n + this.service.listTasks({ scope: s.id, includeArchived: true }).filter((t) => t.committedAt).length, 0);
          if (!done) return [];
          const it = new vscode.TreeItem('사용 요약', vscode.TreeItemCollapsibleState.Collapsed);
          it.description = `SVN 커밋 ${done}개`;
          it.tooltip = '이 PC에서 svnwt로 진행한 작업을 집계합니다.';
          it.iconPath = new vscode.ThemeIcon('graph');
          it.id = 'usage';
          return [{ kind: 'usage', item: it }];
        };
        return [...scopes.map((s) => {
          const it = new vscode.TreeItem(s.id, vscode.TreeItemCollapsibleState.Expanded);
          it.description = `SVN r${s.revision}`;
          it.tooltip = new vscode.MarkdownString(`**${s.id}**\n\n- SVN 경로: \`${s.svnPath}\`\n- URL: ${s.url}\n- 기준: r${s.revision}${s.mixedRevision ? ` / mixed ${s.mixedRevision}` : ''}\n- 저장 위치: \`${s.home}\`\n- 마지막 snapshot: ${localTime(s.lastSnapshotAt)}`);
          it.iconPath = new vscode.ThemeIcon('repo');
          it.contextValue = 'scope';
          it.resourceUri = vscode.Uri.file(s.svnPath);
          return { kind: 'scope', scope: s, item: it };
        }), rulesNode(), ...usageNode()];
      }
      if (el.kind === 'usage') {
        return usageRows(this.service.usageSummary()).map((r) => {
          const it = new vscode.TreeItem(r.label);
          it.description = r.description;
          it.iconPath = new vscode.ThemeIcon(r.icon);
          it.tooltip = r.tooltip;
          return { kind: 'hint', item: it };
        });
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
          const node = { kind: 'rule', rule: r, item: it };
          it.command = { command: 'svnwt.editRule', title: '규칙 수정', arguments: [node] }; // a click shows the whole rule, ready to edit
          return node;
        });
        if (!out.length) {
          const it = new vscode.TreeItem('아직 없음. 작업이나 리뷰에서 피드백을 주면 저장됩니다');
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
          it.tooltip = `${d.dir || ''}\n\n작업마다 Copilot·에이전트에게 전달하는 .github/instructions 폴더. 다른 폴더 선택`;
          it.iconPath = new vscode.ThemeIcon('law');
          it.command = { command: 'svnwt.setInstructionsFolder', title: '프로젝트 지침 폴더 선택', arguments: [s.id] };
          out.unshift({ kind: 'hint', item: it });
        }
        const files = this.instructionFiles ? this.instructionFiles() : [];
        if (files.length) {
          const it = new vscode.TreeItem('다른 지침 파일', vscode.TreeItemCollapsibleState.Collapsed);
          it.description = `${files.length}개`;
          it.tooltip = 'Copilot이 읽는 다른 지침 파일. svnwt가 관리하지 않습니다.';
          it.iconPath = new vscode.ThemeIcon('files');
          it.id = 'instrFiles';
          out.push({ kind: 'instrFiles', files, item: it });
        }
        {
          const ex = this.service.listExamples();
          const bad = ex.filter((e) => e.kind === 'bad').length;
          const it = new vscode.TreeItem('리뷰 예시', ex.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
          it.description = ex.length ? `고친 예 ${bad} · 좋은 예 ${ex.length - bad}` : '아직 없음';
          it.tooltip = '에이전트가 처음 올린 코드와 SVN에 커밋한 코드를 비교해 만듭니다.\n고친 예: 리뷰에서 변경된 부분\n좋은 예: 변경 없이 커밋한 부분\n같은 파일·폴더를 고치는 작업에 참고 자료로 전달합니다.';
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
          it.tooltip = `${e.kind === 'bad' ? '리뷰에서 변경된 부분' : '변경 없이 커밋한 부분'}\n작업 #${e.taskNo} ${e.taskTitle || ''}\n${e.file}`;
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
          lines.push(a ? `- 커밋 ${a.commits}개 · 파일 ${a.files}개` : '- 0.4.7 이하 버전에서 보관해 커밋 기록이 없습니다');
          it.tooltip = new vscode.MarkdownString(lines.join('\n'));
          it.contextValue = 'task.archived';
          it.command = { command: 'svnwt.openReview', title: '기록 보기', arguments: [{ kind: 'task', task: t }, { preserveFocus: true }] };
          it.id = 'archived:' + t.id;
          return { kind: 'task', task: t, item: it };
        });
      }
      if ((el.kind === 'saved' || el.kind === 'savedSet') && this.saved) return this.saved.children(el) || [];
      if (el.kind === 'scope') {
        const tasks = this.service.listTasks({ scope: el.scope.id });
        const archived = this.service.listArchived({ scope: el.scope.id });
        const tail = [];
        const saved = this.saved && this.saved.scopeNode(el.scope); // 보관본 (src/ext/saved.js), when there is one
        if (saved) tail.push(saved);
        if (archived.length) {
          const it = new vscode.TreeItem('보관된 작업', vscode.TreeItemCollapsibleState.Collapsed);
          it.description = `${archived.length}개`;
          it.tooltip = '보관한 작업의 커밋 기록, 리뷰, 에이전트 대화';
          it.accessibilityInformation = { label: `보관된 작업 ${archived.length}개` };
          it.iconPath = new vscode.ThemeIcon('history');
          it.contextValue = 'archive';
          it.id = 'archive:' + el.scope.id;
          tail.push({ kind: 'archive', scope: el.scope, item: it });
        }
        if (!tasks.length) {
          // no task yet: the two ways to start one, the usual one (hand it to the agent) first
          const ag = new vscode.TreeItem('에이전트에게 작업 맡기기…');
          ag.tooltip = '작업과 worktree를 만들고 할 일을 에이전트에게 보냅니다. working copy는 변경되지 않습니다.';
          ag.command = { command: 'svnwt.agent.newTask', title: '에이전트에게 새 작업 맡기기', arguments: [el] };
          ag.iconPath = new vscode.ThemeIcon('sparkle');
          const it = new vscode.TreeItem('새 작업 만들기');
          it.description = '작업 없음';
          it.tooltip = '작업과 worktree만 만듭니다. 직접 고치거나 Copilot Chat으로 진행합니다.';
          it.command = { command: 'svnwt.createTask', title: '새 작업', arguments: [el] };
          it.iconPath = new vscode.ThemeIcon('add');
          return [{ kind: 'hint', item: ag }, { kind: 'hint', item: it }, ...tail];
        }
        // what is on the scope's working copy now: a task applied for a local test, or a prepared commit (one small file each)
        const wc = scopeWcState(this.service, el.scope.id);
        return [...tasks.slice().reverse().map((t) => {
          const it = new vscode.TreeItem(`#${t.no} ${t.title}`, vscode.TreeItemCollapsibleState.Collapsed);
          const { state, label, description, icon, contextValue } = taskRow(this.service, el.scope, t, tasks, wc);
          it.description = description;
          it.iconPath = themeIcon(icon);
          it.contextValue = contextValue;
          it.tooltip = new vscode.MarkdownString(`**#${t.no} ${t.title}**\n\n${t.description || ''}\n\n- 상태: ${label}\n- 브랜치: \`${t.branch}\`\n- worktree: \`${t.workPath}\`\n- changelist: \`${t.changelist}\`\n- 생성: ${localTime(t.createdAt)}`);
          it.command = { command: 'svnwt.openReview', title: '리뷰', arguments: [{ kind: 'task', task: t }, { preserveFocus: true }] };
          it.id = 'task:' + t.id + ':' + state;
          if (this.select) {
            const why = archiveBlock({ state, contextValue });
            if (why) it.tooltip.appendMarkdown(`\n\n보관할 수 없음: ${why}`);
            else it.checkboxState = this.select.has(t.id) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
          }
          return { kind: 'task', task: t, item: it };
        }), ...tail];
      }
      if (el.kind === 'task') {
        const info = await this.service.taskInfo(el.task.id, { checkSvn: false, wtMaxAgeMs: UI_WT_MAX_AGE_MS });
        const out = [];
        if (info.worktree && info.worktree.dirty && info.worktree.dirty.length) {
          const it = new vscode.TreeItem(`커밋되지 않은 변경 ${info.worktree.dirty.length}개`);
          it.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
          it.tooltip = `${info.worktree.dirty.slice(0, 20).map((d) => `${d.code} ${d.path}`).join('\n')}${info.worktree.dirty.length > 20 ? '\n…' : ''}\n\ngit 커밋`;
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
          const it = new vscode.TreeItem(`나머지 ${(info.files.length - TREE_FILES_MAX).toLocaleString()}개: 모든 변경 사항 보기`);
          it.iconPath = new vscode.ThemeIcon('ellipsis');
          it.tooltip = `변경된 파일 ${info.files.length.toLocaleString()}개 중 ${TREE_FILES_MAX}개만 표시했습니다. 전체는 리뷰 화면에서 봅니다.`;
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
