'use strict';
const vscode = require('vscode');
const { STATUS_TEXT, UI_WT_MAX_AGE_MS, stateLabel } = require('./tree');
const viewed = require('../core/viewed');
const viewedUi = require('./viewed');
const { liveState, liveCount, liveCommit } = require('./taskRow');
const { liveRecord, editedOf } = require('../core/live');
const localTest = require('../core/localTest');

const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const VERDICT = { approve: ['승인', 'ok'], request_changes: ['변경 요청', 'bad'], comment: ['코멘트', 'info'] };
const CHECK = { ok: ['통과', 'ok'], violation: ['위반', 'bad'], not_applicable: ['해당 없음', 'muted'] };
const CHECK_KIND = { rule: '규칙', instruction: 'instructions', checklist: '점검', other: '기타' };
// severity of a review comment as the reviewer gives it (svnwt_task_review_submit) -> [label, badge class]
const SEVERITY = { blocker: ['차단', 'bad'], major: ['중요', 'bad'], minor: ['사소', 'muted'], info: ['참고', 'muted'] };
const REVIEWER = { copilot: 'Copilot', agent: '에이전트' };
const STATUS_CLASS = { active: 'info', landed: 'warn', committed: 'ok', archived: 'muted' };
// shown as the tooltip of the small "단축키" link next to the file list
const KEYS_TIP = '리뷰 화면: ↑↓ 이동 · Enter 열기 · Space 확인 · H 보류\ndiff: Alt+↓ / Alt+↑ 다음·이전 변경 (파일 끝에서 다음 파일로)\nSpace 블록 확인/확인 취소 · Shift+Space 블록 보류 (우클릭 메뉴에도 있음)\nAlt+Shift+↓ / Alt+Shift+↑ 다음·이전 안 읽은 블록 (보류 포함, 파일을 넘어감) · Alt+Enter 파일 확인하고 다음 파일 · Alt+Shift+Enter 파일 보류\nAlt+E 편집 모드 (편집 중 Alt+↑/↓는 줄 이동) · Esc 리뷰 화면';
const PV_TIP = '미리보기 탭입니다. 다른 작업을 열면 이 탭에 열립니다.';
/** "#6" of a task id like "6-readme" (what the tree shows). */
/** Names of the first files of a list, for one line. */
const fileNames = (files, max = 3) => (files.length <= max ? files : [...files.slice(0, max), `외 ${files.length - max}개`]).map((x) => String(x).split('/').pop()).join(', ');
const taskNo = (id) => { const m = /^(\d+)-/.exec(String(id || '')); return m ? '#' + m[1] : String(id || ''); };
const FILE_ROWS_MAX = 300; // changed files listed in the review until "모두 표시"
// tooltip of the mark at the start of a file row (확인 / 보류, src/core/viewed.js)
const VIEW_TIP = { todo: '확인 표시 (Space)', ok: '확인 취소 (Space)', changed: '확인 표시 (Space)', hold: '확인 표시 (Space)' };

/**
 * PR-like review panel for one task.
 * Tabs behave like editor preview tabs: opening another task reuses the preview tab; a tab becomes
 * a kept tab once you work in it (any button/link) or via "리뷰를 새 탭으로 열기".
 */
class ReviewPanel {
  static panels = new Map();
  static preview = null;

  static show(ctx, taskId, { preserveFocus = false, newTab = false } = {}) {
    const existing = ReviewPanel.panels.get(taskId);
    if (existing) {
      if (newTab) existing.keep();
      existing.panel.reveal(undefined, preserveFocus);
      existing.update();
      return existing;
    }
    const pv = ReviewPanel.preview;
    if (!newTab && pv && !pv.disposed) {
      ReviewPanel.panels.delete(pv.taskId);
      pv.retarget(taskId);
      ReviewPanel.panels.set(taskId, pv);
      pv.panel.reveal(undefined, preserveFocus);
      return pv;
    }
    const p = new ReviewPanel(ctx, taskId, preserveFocus);
    ReviewPanel.panels.set(taskId, p);
    if (!newTab) ReviewPanel.preview = p;
    return p;
  }

  /**
   * A review tab VS Code kept over a window reload (registerWebviewPanelSerializer in extension.js): show its task
   * in that tab again. The page keeps the task id in its state (vscode.setState, see shell).
   */
  static revive(ctx, panel, taskId) {
    const old = ReviewPanel.panels.get(taskId);
    if (old && !old.disposed) { panel.dispose(); return old; } // already open again
    const p = new ReviewPanel(ctx, taskId, true, panel);
    ReviewPanel.panels.set(taskId, p);
    return p;
  }

  keep() {
    if (ReviewPanel.preview === this) {
      ReviewPanel.preview = null;
      this.update();
    }
  }

  get isPreview() { return ReviewPanel.preview === this; }

  retarget(taskId) {
    this.taskId = taskId;
    this.parts = null; // another task: the page is loaded anew (push)
    this.allFiles = false;
    this.onlyLeft = false;
    try {
      const home = this.ctx.service.resolveTask(taskId).scope.home;
      this.panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.file(home)] };
    } catch (_) { /* ignore */ }
    this.update();
  }

  /** Is this task's review on screen right now (its tab in front)? */
  static isShowing(taskId) {
    return [...ReviewPanel.panels.values(), ReviewPanel.preview].some((p) => p && !p.disposed && p.taskId === taskId && p.panel.visible);
  }

  /** Re-read the shown reviews; hidden ones (other tabs) are re-read when they are shown again. */
  static refreshAll() {
    const all = new Set([...ReviewPanel.panels.values(), ReviewPanel.preview].filter(Boolean));
    for (const p of all) {
      if (p.disposed) continue;
      if (p.panel.visible) p.update(); else p.stale = true;
    }
  }

  /** Re-read only some reviews (each one runs several git commands): those `pred` picks. */
  static refreshWhere(pred) {
    const all = new Set([...ReviewPanel.panels.values(), ReviewPanel.preview].filter(Boolean));
    for (const p of all) if (!p.disposed && pred(p)) p.update();
  }

  constructor(ctx, taskId, preserveFocus = false, restored = null) {
    this.ctx = ctx;
    this.taskId = taskId;
    let roots = [];
    let title = `#${taskId}`; // until the first read (a cold start takes seconds): the task's own name, not its id
    try {
      const r = ctx.service.resolveTask(taskId);
      roots = [vscode.Uri.file(r.scope.home)];
      title = `#${r.task.no} ${r.task.title}`;
    } catch (_) { /* resolved later */ }
    this.panel = restored || vscode.window.createWebviewPanel('svnwt.review', title, { viewColumn: vscode.ViewColumn.Active, preserveFocus },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: roots });
    if (restored) restored.webview.options = { enableScripts: true, localResourceRoots: roots };
    this.panel.iconPath = new vscode.ThemeIcon('git-pull-request');
    this.panel.onDidDispose(() => {
      this.disposed = true;
      if (ReviewPanel.panels.get(this.taskId) === this) ReviewPanel.panels.delete(this.taskId);
      if (ReviewPanel.preview === this) ReviewPanel.preview = null;
    });
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
    this.panel.onDidChangeViewState((e) => { if (e.webviewPanel.visible && this.stale) { this.stale = false; this.update(); } });
    this.update();
  }

  async onMessage(m) {
    const c = this.ctx;
    if (m.cmd === 'ready') { if (m.task === this.taskId) this.onReady(); return undefined; }
    if (m.cmd !== 'scrolled') this.keep();
    if (typeof m.cmd === 'string' && m.cmd.startsWith('openTask:')) m = { cmd: 'openTask', task: m.cmd.slice('openTask:'.length) };
    try {
      switch (m.cmd) {
        case 'keep': return undefined;
        case 'commitChoose': return vscode.commands.executeCommand('svnwt.commitSvnChoose', this.taskId);
        case 'cancelCommit': return vscode.commands.executeCommand('svnwt.cancelCommit', this.taskId);
        case 'refreshPrepare': return vscode.commands.executeCommand('svnwt.refreshPrepare', this.taskId);
        case 'openChanges': return vscode.commands.executeCommand('svnwt.openChanges', this.taskId);
        case 'openDiff': return vscode.commands.executeCommand('svnwt.openFileDiff', this.taskId, m.file, { beside: true, width: m.width });
        case 'openCommit': return vscode.commands.executeCommand('svnwt.openCommit', this.taskId, m.sha);
        case 'openFile': return c.openTaskFile(this.taskId, m.file, m.line, { beside: true });
        case 'askCopilot': return vscode.commands.executeCommand('svnwt.askCopilotReview', this.taskId);
        case 'land': return vscode.commands.executeCommand('svnwt.land', this.taskId);
        case 'unland': return vscode.commands.executeCommand('svnwt.unland', this.taskId);
        case 'commitSvn': return vscode.commands.executeCommand('svnwt.commitSvn', this.taskId);
        case 'reopen': return vscode.commands.executeCommand('svnwt.reopenTask', this.taskId);
        case 'applyLocal': return vscode.commands.executeCommand('svnwt.applyLocal', this.taskId);
        case 'commitWorktree': return vscode.commands.executeCommand('svnwt.commitWorktree', this.taskId);
        case 'endLocal': return vscode.commands.executeCommand('svnwt.endLocal', this.taskId);
        case 'rebuildLocal': return vscode.commands.executeCommand('svnwt.rebuildLocal', this.taskId);
        case 'liveBoard': return vscode.commands.executeCommand('svnwt.liveBoard', this.taskId);
        case 'liveBuild': return vscode.commands.executeCommand('svnwt.liveBuild', this.taskId);
        case 'liveTake': return vscode.commands.executeCommand('svnwt.liveTake', this.taskId);
        case 'liveTakeBack': return vscode.commands.executeCommand('svnwt.liveTakeBack', this.taskId);
        case 'copyCmd': return vscode.commands.executeCommand('svnwt.copyCommitCommand', this.taskId);
        case 'sync': return vscode.commands.executeCommand('svnwt.syncTask', this.taskId);
        case 'worktree': return vscode.commands.executeCommand('svnwt.openWorktree', this.taskId);
        case 'terminal': return vscode.commands.executeCommand('svnwt.openTerminal', this.taskId);
        case 'remove': return vscode.commands.executeCommand('svnwt.removeTask', this.taskId);
        case 'discardLeftovers': return vscode.commands.executeCommand('svnwt.discardLeftovers', this.taskId);
        case 'discardScope': return vscode.commands.executeCommand('svnwt.discardScopeChanges', this.taskId);
        case 'purge': return vscode.commands.executeCommand('svnwt.purgeTask', this.taskId);
        case 'rename': return vscode.commands.executeCommand('svnwt.renameTask', this.taskId);
        case 'rebaseLand': return vscode.commands.executeCommand('svnwt.rebaseAndLand', this.taskId);
        case 'openTask': return vscode.commands.executeCommand('svnwt.openReview', m.task);
        case 'shortcuts': return vscode.commands.executeCommand('svnwt.showShortcuts');
        case 'agentRebase': return vscode.commands.executeCommand('svnwt.resolveRebaseWithAgent', this.taskId);
        case 'refresh': c.service.worktreeTouched(this.taskId); return this.update();
        case 'showAllFiles': this.allFiles = true; return this.update();
        case 'viewed': return vscode.commands.executeCommand('svnwt.viewedToggle', this.taskId, m.path);
        case 'hold': return vscode.commands.executeCommand('svnwt.viewedHold', this.taskId, m.path);
        case 'onlyLeft': this.onlyLeft = !this.onlyLeft; return this.update();
        case 'viewedMany': return vscode.commands.executeCommand('svnwt.viewedMany', this.taskId, m.paths);
        case 'openLeft': return vscode.commands.executeCommand('svnwt.viewedOpenLeft', this.taskId);
        case 'askHolds': return vscode.commands.executeCommand('svnwt.viewedAskHolds', this.taskId);
        case 'checkSvn': return vscode.commands.executeCommand('svnwt.checkSvn', this.taskId);
        case 'instruct': return vscode.commands.executeCommand('svnwt.agent.instruct', this.taskId);
        case 'delegate': return vscode.commands.executeCommand('svnwt.delegateTask', this.taskId);
        case 'startChat': return vscode.commands.executeCommand('svnwt.agent.openChat', this.taskId);
        case 'openArtifact': return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(m.file), { preview: true, viewColumn: vscode.ViewColumn.Beside });
        case 'agentAllow': return vscode.commands.executeCommand('svnwt.agent.answer', this.taskId, 'allow');
        case 'agentAllowAlways': return vscode.commands.executeCommand('svnwt.agent.answer', this.taskId, 'always');
        case 'agentDeny': return vscode.commands.executeCommand('svnwt.agent.answer', this.taskId, 'deny');
        case 'agentStop': return vscode.commands.executeCommand('svnwt.agent.stop', this.taskId);
        case 'fixReview': return vscode.commands.executeCommand('svnwt.fixReview', this.taskId);
        default: return undefined;
      }
    } catch (e) {
      vscode.window.showErrorMessage(e.message);
      return undefined;
    }
  }

  /**
   * One update at a time per panel; asked again meanwhile = one more run after it. Without this, updates slower
   * than the refresh interval (git on a big worktree, a busy virus scanner) piled up their git processes.
   */
  update(checkSvn = false) {
    if (this.updating) { this.rerun = { checkSvn: !!checkSvn || !!(this.rerun && this.rerun.checkSvn) }; return this.updating; }
    this.updating = (async () => {
      try { await this._update(checkSvn); } finally {
        this.updating = null;
        const r = this.rerun;
        this.rerun = null;
        if (r && !this.disposed) this.update(r.checkSvn);
      }
    })();
    return this.updating;
  }

  async _update(checkSvn = false) {
    // Updates overlap while an agent works (every tool step fires one). Only the most recently started
    // update may render; an older, slower one finishing later would show stale data (e.g. before a commit).
    const gen = (this.gen = (this.gen || 0) + 1);
    const taskId = this.taskId;
    let parts;
    try {
      const info = await this.ctx.service.taskInfo(this.taskId, { checkSvn, wtMaxAgeMs: UI_WT_MAX_AGE_MS });
      if (gen !== this.gen) return;
      if (info.task.status !== 'archived') {
        // blocks read in files that changed since: counted for the files as they are now (once per change)
        try { await viewed.recount(this.ctx.service, this.taskId, info.files || []); } catch (_) { /* read-only home */ }
        if (gen !== this.gen) return;
        try { info.viewed = viewed.summary(info.files || [], viewed.read(this.ctx.service, this.taskId), { isLow: viewedUi.isLow() }); } catch (_) { /* no marks */ }
        if (info.viewed) viewedUi.counts(this.taskId, info.viewed.n);
      }
      // 자동 반영: on the working copy, or kept out and by what (one small file)
      try {
        const rec = liveRecord(this.ctx.service.resolveScope(info.task.scopeId));
        info.live = { state: liveState(rec, info.task, { local: info.testInProgress, commit: info.commitInProgress }), out: (rec && rec.out && rec.out[info.task.id]) || null, n: liveCount(rec, info.task.id), solo: (rec && rec.solo) || null };
        const le = rec && rec.tasks && rec.tasks[info.task.id];
        if (info.live.state === 'live') Object.assign(info.live, { commit: liveCommit(rec, info.task), behind: (le && le.behind) || [], edited: editedOf(le), changelist: (le && le.cl) || info.task.changelist || `svnwt-${info.task.no}` });
      } catch (_) { /* none */ }
      const reviews = this.ctx.service.listReviews(this.taskId);
      const runs = this.ctx.service.listArtifacts(this.taskId);
      // a run made before the last commit is still about the task as it is when the content is what was tested (a test
      // on the local site sees uncommitted edits, and they are committed afterwards): asked only when such a run exists
      info.runState = null;
      if (info.task.status !== 'archived' && runs.some((r) => r.state && r.commit && r.commit !== info.tip)) {
        try { info.runState = await localTest.stateOf(this.ctx.service, this.ctx.service.resolveScope(info.task.scopeId), info.task, { maxAgeMs: UI_WT_MAX_AGE_MS }); } catch (_) { /* by commit */ }
        if (gen !== this.gen) return;
      }
      let activity = null;
      try { if (info.task.agent) activity = this.ctx.service.agentActivity(this.taskId); } catch (_) { /* no session */ }
      this.panel.title = `#${info.task.no} ${info.task.title}`;
      parts = this.render(info, reviews, runs, activity);
    } catch (e) {
      if (gen !== this.gen) return;
      parts = [['error', `<div class="error">${esc(e.message)}</div>`]];
    }
    if (this.disposed || taskId !== this.taskId) return;
    this.parts = parts;
    this.push();
  }

  /**
   * Show this.parts, the sections of the page as [name, html].
   * The page is loaded once per task (webview.html). After that only the sections whose html changed are sent to it
   * and replaced in place: the scroll position, the focus and what is being typed stay, images and videos of the
   * other sections are not loaded again. Setting webview.html on every change reloaded the whole page each time (an
   * agent at work changes it every few seconds: its conversation, a commit, an uncommitted file); with a big page
   * (hundreds of files, test screenshots) the window's memory grew by hundreds of MB within a minute.
   */
  push() {
    if (this.disposed || !this.parts) return;
    if (!this.loaded || this.loaded.taskId !== this.taskId) {
      this.loaded = { taskId: this.taskId, parts: new Map(this.parts) }; // what webview.html holds
      this.sent = null; // what the page shows; known once it says it is loaded ('ready')
      this.panel.webview.html = this.shell(this.parts);
      return;
    }
    if (!this.sent) return; // still loading: onReady sends what changed meanwhile
    const order = this.parts.map(([name]) => name);
    const changed = {};
    let n = 0;
    for (const [name, html] of this.parts) if (this.sent.get(name) !== html) { changed[name] = html; n++; }
    if (!n && order.join('\n') === [...this.sent.keys()].join('\n')) return;
    this.sent = new Map(this.parts);
    this.panel.webview.postMessage({ type: 'parts', order, changed });
  }

  /**
   * The page was loaded: by push, or by VS Code from the html it was given last (the tab moved to another group or
   * window). Either way it shows what webview.html holds; send what changed since.
   */
  onReady() {
    if (!this.loaded) return;
    this.sent = new Map(this.loaded.parts);
    this.push();
  }

  /** Small link in the header of a preview tab (opening another task reuses the tab): keeps the tab for this task. */
  pvLink() { return this.isPreview ? ` · <a href="#" data-cmd="keep" class="pv" title="${esc(PV_TIP)}">탭 유지</a>` : ''; }

  /** Small link next to the file list: the keys as its tooltip, the keyboard shortcuts editor on click. */
  keysLink() { return ` <a href="#" data-cmd="shortcuts" class="keys" title="${esc(KEYS_TIP)}">단축키</a>`; }

  renderRuns(runs, tip, state = null) {
    if (!runs.length) return '';
    const wv = this.panel.webview;
    const pretty = (caption) => {
      // "report-shows-add-and-mul-chromium · test-failed-1.png" -> name "report shows add and mul", browser, failed?
      const [folder, file = ''] = caption.split(' · ');
      const m = /^(.*?)-(chromium|firefox|webkit|msedge|chrome)(?:-\w+)?$/.exec(folder);
      return { name: (m ? m[1] : folder).replace(/[-_]+/g, ' '), browser: m ? m[2] : '', failed: /failed/i.test(file), file };
    };
    return runs.slice().reverse().map((r, idx) => {
      const st = r.status === 'passed' ? '<span class="badge ok">통과</span>' : r.status === 'failed' ? '<span class="badge bad">실패</span>' : '';
      const stale = r.commit && r.commit !== tip && localTest.isStale(r, { tip, state }) !== false ? '<span class="muted">(이전 커밋 기준)</span>' : '';
      const failed = (r.failedTests || []).length ? `<div class="muted">실패한 테스트: ${esc(r.failedTests.join(', '))}</div>` : '';
      const items = r.items.map((it) => {
        const src = wv.asWebviewUri(vscode.Uri.file(it.file));
        const c = pretty(it.caption);
        const media = it.kind === 'video'
          ? `<video src="${src}" controls preload="metadata"></video>`
          : `<img src="${src}" loading="lazy" alt="${esc(c.name)}">`;
        return `<figure class="shot${c.failed ? ' failed' : ''}" data-file="${esc(it.file)}" title="${esc(it.caption)}">${media}
          <figcaption>${c.failed ? '<span class="minus">✗</span> ' : ''}${esc(c.name)}${c.browser ? ` <span class="muted">${esc(c.browser)}</span>` : ''}</figcaption></figure>`;
      }).join('');
      return `<details class="run" ${idx === 0 ? 'open' : ''}><summary><b>${esc(r.title)}</b> ${st} <span class="muted">${esc(new Date(r.at).toLocaleString())} · ${r.items.length}개</span> ${stale}</summary>
        ${r.summary ? `<div class="body">${esc(r.summary)}</div>` : ''}${failed}<div class="gallery">${items}</div></details>`;
    }).join('');
  }

  /**
   * Status box: the task's state under the one name the tree and the header use (stateLabel), what happens next,
   * the one primary action of that state and the few others that belong to it. Rare ones are links under the buttons.
   */
  renderNext(info, files, { latest = null, activity = null } = {}) {
    const t = info.task;
    const dirty = (info.worktree && info.worktree.dirty) || [];
    const notes = [];
    const open = ['active', 'landed'].includes(t.status);
    const ag = open && t.agent ? t.agent.state : null;
    const agentBusy = ag === 'running' || ag === 'waiting';
    if (info.worktree && (info.worktree.rebasing || info.worktree.merging)) notes.push(['warn', 'rebase가 충돌로 멈춰 있습니다. 에이전트에게 맡기거나 worktree에서 충돌을 해결하세요.']);
    // while the agent works these are its edits in progress: it commits them itself
    if (dirty.length && t.status !== 'committed' && !agentBusy) notes.push(['warn', `worktree에 git 커밋하지 않은 변경 ${dirty.length}개가 있습니다. ${info.live && info.live.state ? 'working copy에는 반영돼 있습니다.' : '커밋한 내용만 SVN에 반영합니다.'}`]);
    const local = info.testInProgress;
    const mineLocal = local && local.mine ? local : null;
    // alone on the working copy for its commit (자동 반영: `live.commit` below, nothing is set aside then)
    const prepared = !!(info.commitInProgress && info.commitInProgress.mine);
    let title = stateLabel(t, { local: mineLocal, prepared });
    let text = '';
    let buttons = [];
    const links = []; // [cmd, label, class]
    const live = info.live || {};
    if (local && !local.mine && ['active', 'landed'].includes(t.status)) notes.push(['warn', `${taskNo(local.task)} 작업이 로컬에 반영돼 있습니다. 이 작업을 반영하거나 커밋 준비하면 그 작업을 되돌립니다.`]);
    if (mineLocal && !local.ready) {
      text = local.building ? '빌드 중입니다. 출력은 출력 패널(SVN Worktree)에 나옵니다.' : '다른 로컬 변경을 빼 두고 이 작업을 working copy에 반영하는 중입니다.';
      buttons = [['openChanges', '모든 변경 사항 보기']];
    } else if (mineLocal) {
      text = 'working copy에 이 작업만 반영돼 있습니다. 되돌리면 빼 둔 변경이 돌아옵니다.';
      buttons = [['commitSvn', '커밋 준비', 'primary'], ['rebuildLocal', '다시 빌드'], ['endLocal', '되돌리기'], ['openChanges', '모든 변경 사항 보기']];
      if (local.sha && info.tip !== local.sha) {
        notes.push(['warn', `반영한 뒤 새 git 커밋이 생겼습니다. working copy에는 ${local.sha.slice(0, 8)}까지만 있습니다.`]);
        buttons.splice(1, 0, ['applyLocal', '새 커밋으로 다시 반영']);
      }
    } else if (t.status === 'active') {
      if (!files.length) {
        text = agentBusy ? '에이전트가 작업하고 있습니다. git 커밋한 변경이 아직 없습니다.'
          : 'git 커밋한 변경이 아직 없습니다.';
        if (!agentBusy) buttons = [['delegate', '에이전트에게 맡기기…', 'primary'], ['worktree', 'worktree 열기…']];
      } else if (live.state === 'live') {
        // 자동 반영 has it there in its changelist: 커밋 준비됨 by itself, something to do only when it is not
        const rest = [['liveBoard', '로컬 반영 보기'], ['liveBuild', '빌드'], ['openChanges', '모든 변경 사항 보기']];
        if (live.commit === 'behind') {
          title = 'rebase 필요';
          text = `SVN에서 변경된 파일 ${live.behind.length}개와 겹칩니다 (${fileNames(live.behind)}).`;
          buttons = [['rebaseLand', 'rebase', 'primary'], ...rest];
        } else if (live.commit === 'edited') {
          text = `working copy에서 직접 수정된 파일 ${live.edited.length}개가 있습니다 (${fileNames(live.edited)}).`;
          buttons = [['liveTake', '이 작업 파일로 반영', 'primary'], ...rest];
        } else {
          if (live.commit === 'ready') title = '커밋 준비됨';
          text = `working copy에 반영돼 있습니다 (changelist ${live.changelist}, 파일 ${live.n.in}개).`;
          buttons = [['liveBuild', '빌드'], ['liveBoard', '로컬 반영 보기'], ['openChanges', '모든 변경 사항 보기'], ['askCopilot', 'Copilot 리뷰 요청']];
        }
        links.push(['liveTakeBack', '로컬에서 빼기']);
      } else if (live.state) {
        // 자동 반영 has the task, but not every file of it is on the working copy: which, and picking them, is the 로컬 반영 screen
        const on = live.state === 'part';
        const soloNo = live.solo && live.solo !== info.task.id ? taskNo(live.solo) : null;
        text = on ? `파일 ${live.n.total}개 중 ${live.n.in}개가 working copy에 반영돼 있습니다 (자동 반영).`
          : live.state === 'wait' ? '변경한 파일이 모두 다른 작업이나 로컬 변경과 겹쳐 반영하지 않았습니다 (자동 반영).'
            : live.out && live.out.by === 'solo' && soloNo ? `${soloNo} 작업만 반영 중이라 로컬에서 뺐습니다 (자동 반영).` : '로컬에서 뺀 작업입니다 (자동 반영).';
        buttons = [['liveBoard', '로컬 반영 보기', 'primary'], ...(live.state === 'out' ? [] : [['liveTake', '이 작업 파일로 반영']]), ...(on ? [['liveBuild', '빌드']] : []), ['openChanges', '모든 변경 사항 보기'], ['askCopilot', 'Copilot 리뷰 요청']];
        if (on) links.push(['liveTakeBack', '로컬에서 빼기']);
      } else {
        text = '로컬에 반영하면 working copy에 이 작업만 남겨 빌드합니다. 다른 로컬 변경은 빼 두었다가 되돌립니다.';
        buttons = [['applyLocal', '로컬에 반영', 'primary'], ['commitSvn', '커밋 준비'], ['openChanges', '모든 변경 사항 보기'], ['askCopilot', 'Copilot 리뷰 요청']];
      }
      const waitFor = info.waitFor || [];
      if (files.length && waitFor.length && !info.waitReady) {
        const pending = waitFor.filter((w) => !w.ready);
        title = `#${pending.map((w) => w.no).join(', #')} 커밋 후 진행`;
        text = `${pending.map((w) => `#${w.no} "${w.title}"`).join(', ')} 작업과 같은 부분(${[...new Set(pending.flatMap((w) => w.files))].join(', ')})을 고쳤습니다. 그 작업을 SVN에 커밋한 뒤 이 작업을 rebase해 커밋 준비합니다.`;
        buttons = [...pending.slice(0, 2).map((w) => [`openTask:${w.id}`, `#${w.no} 리뷰 열기`, 'primary']), ['commitSvn', '커밋 준비'], ['openChanges', '모든 변경 사항 보기']];
      } else if (files.length && waitFor.length) {
        title = 'rebase 후 커밋 준비';
        text = `기다리던 작업(${waitFor.map((w) => `#${w.no}`).join(', ')})이 ${waitFor.every((w) => w.status === 'committed') ? '커밋되었습니다' : '정리되었습니다'}. 최신 SVN 기준으로 rebase한 뒤 커밋 준비합니다.`;
        buttons = [['rebaseLand', 'rebase 후 커밋 준비', 'primary'], ['openChanges', '모든 변경 사항 보기']];
      }
      if (!info.baseIsLatest && !waitFor.length) {
        notes.push(['info', `작업을 시작한 뒤 SVN 기준이 ${info.svnBaseCommitsBehind}번 변경됐습니다.`]);
        links.push(['sync', '최신 SVN 기준으로 rebase']);
      }
    } else if (t.status === 'landed' && prepared) {
      text = info.commitInProgress.external
        ? 'TortoiseSVN 커밋 창에서 커밋하세요. 이 작업의 파일만 있고 커밋 메시지는 클립보드에 있습니다. 빼 둔 변경은 커밋 뒤에 되돌립니다.'
        : '커밋 진행 중입니다.';
      buttons = [['cancelCommit', '커밋 준비 취소']];
      if (t.landed && info.tip !== t.landed.commit) {
        notes.push(['warn', '커밋 준비한 뒤 새 git 커밋이 생겼습니다. working copy에는 이전 내용이 있습니다.']);
        buttons = [['refreshPrepare', '커밋 준비 갱신', 'primary'], ['cancelCommit', '커밋 준비 취소']];
      }
    } else if (t.status === 'landed') {
      const shared = Object.keys((t.landed && t.landed.shared) || {});
      text = `파일 ${(t.landed && t.landed.files.length) || 0}개가 working copy에 반영돼 있습니다 (changelist ${t.changelist}). 커밋 준비하면 다른 로컬 변경은 빼 둡니다.`;
      if (shared.length) notes.push(['info', `다른 작업과 같이 고친 파일 ${shared.length}개(${shared.join(', ')})는 이 작업의 변경만 커밋합니다.`]);
      if (info.commitInProgress && !info.commitInProgress.mine) notes.push(['warn', `${taskNo(info.commitInProgress.task)} 작업이 커밋 준비돼 있습니다. 그 커밋이 끝나거나 취소된 뒤에 진행하세요.`]);
      if ((info.waitingOnMe || []).length) notes.push(['info', `같은 부분을 고친 ${info.waitingOnMe.map((w) => `#${w.no} "${w.title}"`).join(', ')} 작업이 이 작업의 커밋을 기다립니다.`]);
      // "커밋 준비" puts the task on the working copy anew from its git commits, newer ones included
      if (t.landed && info.tip !== t.landed.commit) notes.push(['warn', 'changelist를 만든 뒤 새 git 커밋이 생겼습니다. 커밋 준비하면 새 커밋까지 반영합니다.']);
      buttons = [['commitSvn', '커밋 준비', 'primary'], ['openChanges', '모든 변경 사항 보기'], ['askCopilot', 'Copilot 리뷰 요청']];
      if (info.commit) links.push(['commitChoose', '다른 방법으로 커밋…']);
    } else if (t.status === 'committed') {
      const left = info.leftovers || [];
      text = 'SVN에 커밋했습니다. 보관하면 worktree를 지우고 커밋 기록·리뷰·대화는 "보관된 작업"에 남깁니다.';
      buttons = [['remove', '보관', 'primary'], ['openChanges', '변경 사항 보기']];
      if (left.length) {
        notes.push(['warn', `커밋에서 빠진 파일 ${left.length}개가 남아 있습니다: ${left.join(', ')}`]);
        buttons = [['discardLeftovers', '남은 변경 버리기', 'primary'], ['remove', '보관'], ['openChanges', '변경 사항 보기']];
      }
      links.push(['discardScope', 'SVN 남은 변경 정리…'], ['reopen', '커밋 완료 취소']);
    }
    // the latest review asked for changes and nothing was committed since: the next step is to have them made
    const plain = open && !mineLocal && !prepared;
    if (plain && !agentBusy && latest && latest.verdict === 'request_changes') {
      const nc = (latest.comments || []).length;
      const nv = (latest.checks || []).filter((c) => c.result === 'violation').length;
      const what = [nc ? `코멘트 ${nc}개` : '', nv ? `규칙·지침 위반 ${nv}개` : ''].filter(Boolean).join(', ') || '요약 참고';
      if (!latest.commit || latest.commit === info.tip) {
        text = `리뷰에서 변경을 요청했습니다 (${what}). 반영을 요청하면 에이전트가 worktree에서 고치고 커밋합니다.`;
        buttons = [['fixReview', '리뷰 지적 반영 요청', 'primary'], ...buttons.map(([c, l]) => [c, l])];
      } else {
        notes.push(['info', '변경을 요청한 리뷰 뒤에 새 커밋이 있습니다. 반영됐는지 보려면 리뷰를 다시 요청하세요.']);
        buttons = buttons.map(([c, l, k]) => (c === 'askCopilot' ? [c, 'Copilot 리뷰 다시 요청', k] : [c, l, k]));
      }
    }
    if (dirty.length && open && !agentBusy && !(info.worktree.rebasing || info.worktree.merging)) {
      buttons = [['commitWorktree', `변경 ${dirty.length}개 git 커밋…`, 'primary'], ...buttons.map(([c, l]) => [c, l])];
    }
    // the task's agent: what it is doing, the command it waits for (answered here), its last answer
    let agentHtml = '';
    if (agentBusy && plain) {
      // applying or committing half-done work is not the next step: what is left is watching and stopping
      text = '에이전트가 작업하고 있습니다.';
      buttons = files.length ? [['openChanges', '모든 변경 사항 보기']] : [];
    }
    if (ag === 'waiting') {
      if (plain) title = '명령 승인 대기';
      buttons = buttons.map(([c, l]) => [c, l]);
      agentHtml = `<div class="note note-warn agent"><b>에이전트가 worktree에서 이 명령을 실행하려고 합니다.</b><pre class="cmd">${esc(t.agent.waitingFor || '')}</pre>
        <div class="actions"><button data-cmd="agentAllow" class="primary">실행</button><button data-cmd="agentAllowAlways" title="창을 닫을 때까지 이 작업은 묻지 않음">이 작업에서 항상 허용</button><button data-cmd="agentDeny" title="실행하지 않음. 에이전트는 다른 방법을 찾거나 멈춥니다">거부</button><button data-cmd="agentStop">에이전트 중지</button></div></div>`;
    } else if (ag === 'running') {
      if (plain) title = '에이전트 실행 중';
      buttons = buttons.map(([c, l]) => [c, l]);
      agentHtml = `<div class="note note-info agent"><span class="spin"></span>${esc((activity && activity.step) || '시작하는 중…')}
        <div class="actions"><button data-cmd="agentStop">에이전트 중지</button></div></div>`;
    } else if (plain && t.agent && activity && (activity.answer || ag === 'error')) {
      const a = activity.answer;
      const first = a ? (a.text.split('\n').map((l) => l.trim()).find(Boolean) || '') : '';
      const more = a && a.text.trim() !== first;
      const when = a && a.at ? ` <span class="muted">${esc(new Date(a.at).toLocaleString())}</span>` : '';
      const err = ag === 'error' ? `<div class="minus">에이전트 오류: ${esc(t.agent.lastError || (activity.note || ''))}</div>` : '';
      // The agent answered and changed nothing: it asked something or could not go on. Its answer is what the user
      // has to read (open, not folded to one line) and answering it is the next step, not handing the task over anew.
      const asked = !!a && t.status === 'active' && !files.length && !dirty.length;
      const said = !a ? '' : more
        ? `<details class="answer"${asked ? ' open' : ''}><summary><b>에이전트 답변</b>${when} · ${esc(first)}</summary><div class="body">${esc(a.text)}</div></details>`
        : `<div><b>에이전트 답변</b>${when} · ${esc(first)}</div>`;
      if (asked) {
        text = '에이전트가 변경 없이 답했습니다. 답변을 읽고 이어서 지시하세요.';
        buttons = [['instruct', '이어서 지시…', 'primary'], ['worktree', 'worktree 열기…']];
      }
      agentHtml = `<div class="note note-info agent">${err}${said}${asked ? '' : '<div class="sub"><a href="#" data-cmd="instruct">이어서 지시…</a></div>'}</div>`;
    }
    if (info.worktree && (info.worktree.rebasing || info.worktree.merging) && !agentBusy) buttons = [['agentRebase', '에이전트에게 맡기기', 'primary'], ...buttons.map(([c, l]) => [c, l])];
    const sub = links.length ? `<div class="sub">${links.map(([c, l, k]) => `<a href="#" data-cmd="${c}"${k ? ` class="${k}"` : ''}>${esc(l)}</a>`).join(' · ')}</div>` : '';
    const state = mineLocal ? 'local' : prepared ? 'prepared' : t.status;
    return `<div class="next next-${esc(state)}"><div class="next-title">${esc(title)}</div><div class="next-text">${esc(text)}</div>
      ${notes.map(([k, n]) => `<div class="note note-${k}">${esc(n)}</div>`).join('')}${agentHtml}
      ${buttons.length ? `<div class="actions">${buttons.map(([c, l, k]) => `<button data-cmd="${c}" class="${k || ''}">${esc(l)}</button>`).join('')}</div>` : ''}${sub}</div>`;
  }

  /** Read-only history of an archived task. */
  renderArchived(info, { files, add, del, fileRows, commitRows, reviewHtml, runs, descHtml }) {
    const t = info.task;
    const d = (s) => (s ? esc(new Date(s).toLocaleString()) : '-');
    const a = t.archive || null;
    const svn = a && a.statusBefore === 'committed' ? `SVN 커밋 ${d(t.committedAt)}` : 'SVN 커밋 안 함';
    return [
      ['header', `<header>
        <h1>#${t.no} ${esc(t.title)} <a href="#" data-cmd="rename" class="rename" title="이름 변경">✎</a> <span class="badge muted" title="${esc(STATUS_TEXT.archived)}">보관됨</span></h1>
        <div class="meta">생성 ${d(t.createdAt)} · ${svn} · 보관 ${d(t.archivedAt)}</div>
        <div class="meta">${info.history ? `커밋 ${info.commits.length}개 · 파일 ${files.length}개 <span class="plus">+${add}</span> <span class="minus">-${del}</span>` : '<span class="muted">0.4.7 이하 버전에서 보관해 git 커밋 기록이 없고 리뷰만 있습니다.</span>'}</div>
        <div class="meta muted">worktree는 지웠습니다 · <a href="#" data-cmd="purge" class="danger">기록 삭제</a>${this.pvLink()}</div>
      </header>`],
      ['desc', descHtml],
      ['files', info.history ? `<section><h2>변경된 파일 <span class="muted">(${files.length})</span>${files.length ? this.keysLink() : ''}</h2>${files.length ? `<table class="files">${fileRows}</table>` : '<p class="muted">없음</p>'}</section>` : ''],
      ['commits', info.history ? `<section><h2>커밋 <span class="muted">(${info.commits.length})</span></h2>${commitRows ? `<ol class="commits" reversed>${commitRows}</ol>` : '<p class="muted">없음</p>'}</section>` : ''],
      ['reviews', reviewHtml ? `<section><h2>리뷰</h2>${reviewHtml}</section>` : ''],
      ['runs', runs.length ? `<section><h2>테스트 화면 <span class="muted">(${runs.length}회)</span></h2>${this.renderRuns(runs, info.tip)}</section>` : ''],
    ].filter(([, html]) => html);
  }

  render(info, reviews, runs = [], activity = null) {
    const t = info.task;
    const files = info.files || [];
    const add = files.reduce((a, f) => a + (f.add || 0), 0);
    const del = files.reduce((a, f) => a + (f.del || 0), 0);
    const latest = reviews[reviews.length - 1];
    const lastRun = runs[runs.length - 1];

    // A task with thousands of changed files (build output committed by mistake …): each row is a dozen DOM nodes
    // and the table is rebuilt whenever one file changes. The first rows only, the rest on request.
    // 확인 / 보류 marks (not for an archived task): the mark column, "남은 것만", the files rarely read
    const vs = info.viewed || null;
    const vOf = (f) => (vs && vs.by[f.path]) || { state: 'todo' };
    const cols = vs ? 4 : 3;
    // comments of the latest review per file (a badge on the row, the text as its tooltip)
    const latestRev = reviews[reviews.length - 1];
    const cmOf = new Map();
    for (const c of (latestRev && latestRev.comments) || []) { if (!cmOf.has(c.file)) cmOf.set(c.file, []); cmOf.get(c.file).push(c); }
    const cmStale = !!(latestRev && latestRev.commit && latestRev.commit !== info.tip);
    const row = (f, { inGroup = null } = {}) => {
      const v = vOf(f);
      const mark = !vs ? '' : v.state === 'hold' ? ` <span class="badge warn">${v.held ? `블록 보류 ${v.held}` : '보류'}</span>${v.note ? ` <span class="muted note">${esc(v.note)}</span>` : ''}`
        : v.state === 'changed' ? ' <span class="badge info">변경됨</span>' : '';
      const low = vs && v.low ? ` <span class="badge muted">${v.low === 'whitespace' ? '공백만' : '생성'}</span>` : '';
      const cms = cmOf.get(f.path) || (f.from && cmOf.get(f.from)) || [];
      const cm = cms.length ? ` <span class="badge ${cmStale ? 'muted' : 'info'} cm" title="${esc(cms.map((c) => `${c.line ? c.line + ': ' : ''}${String(c.body).split('\n')[0]}`).join('\n'))}">코멘트 ${cms.length}</span>` : '';
      // a file read in part: the share of its changed lines read
      const blk = vs && v.state !== 'ok' && v.lines && v.lines.read ? ` <span class="muted blk">${Math.min(99, Math.floor((v.lines.read * 100) / v.lines.total))}%</span>` : '';
      const label = `${f.from ? `<span class="muted">${esc(f.from)} → </span>` : ''}${esc(f.path)}`;
      return `
      <tr class="file nav${vs ? ` v-${v.state}` : ''}${vs && vs.last === f.path ? ' last' : ''}${inGroup !== null ? ' in' : ''}" tabindex="0" data-file='${esc(JSON.stringify(f))}'${inGroup !== null ? ` data-in="${esc(inGroup)}"` : ''}${vs && vs.last === f.path ? ' title="마지막으로 본 파일"' : ''}>
        ${vs ? `<td class="vck" title="${esc(VIEW_TIP[v.state])}"><span class="vm"></span></td>` : ''}<td><span class="st st-${esc(f.status)}">${esc(f.status)}</span></td>
        <td class="path">${label}${t.landed && t.landed.shared && t.landed.shared[f.path] ? ` <span class="badge info" title="같이 고친 작업: ${esc(t.landed.shared[f.path])}">공유</span>` : ''}${low}${mark}${cm}${blk}</td>
        <td class="num">${vs ? `<a href="#" class="vhold" title="${v.state === 'hold' ? '보류 풀기' : '보류'} (H)">${v.state === 'hold' ? '보류 풀기' : '보류'}</a> ` : ''}<span class="plus">+${f.add || 0}</span> <span class="minus">-${f.del || 0}</span>${f.binary ? ' <span class="muted">binary</span>' : ''}</td>
      </tr>`;
    };
    /** The files rarely read: one row with a mark for all of them; its rows fold under it (the page remembers). */
    const groupRow = (key, label, list, { fold = false, tip = '' } = {}) => {
      const ok = list.filter((f) => vOf(f).state === 'ok').length;
      const st = ok === list.length ? 'ok' : ok ? 'part' : 'todo';
      const add = list.reduce((x, f) => x + (f.add || 0), 0);
      const del = list.reduce((x, f) => x + (f.del || 0), 0);
      return `
      <tr class="dir nav g-${st}" tabindex="0" data-dir="${esc(key)}" data-paths='${esc(JSON.stringify(list.map((f) => f.path)))}'${fold ? ' data-fold="1"' : ''} title="${esc(tip || 'Enter 접기·펼치기 · Space 모두 확인')}">
        <td class="vck" title="모두 확인 표시/취소 (Space)"><span class="vm"></span></td><td><span class="tw">▾</span></td>
        <td class="path">${esc(label)} <span class="muted">(${list.length}${ok ? ` · 확인 ${ok}` : ''})</span></td>
        <td class="num"><span class="plus">+${add}</span> <span class="minus">-${del}</span></td>
      </tr>`;
    };
    const left = (list) => (vs && this.onlyLeft ? list.filter((f) => vOf(f).state !== 'ok') : list);
    const lowFiles = vs ? files.filter((f) => vOf(f).low) : [];
    const mainFiles = vs ? files.filter((f) => !vOf(f).low) : files;
    const list = left(mainFiles);
    const lowShown = left(lowFiles);
    const shown = this.allFiles ? list : list.slice(0, FILE_ROWS_MAX);
    const moreRow = shown.length < list.length
      ? `<tr class="more"><td colspan="${cols}" class="muted">나머지 ${(list.length - shown.length).toLocaleString()}개는 표시하지 않았습니다 · <a href="#" data-cmd="showAllFiles">모두 표시</a> · <a href="#" data-cmd="openChanges">모든 변경 사항 보기</a></td></tr>`
      : !list.length && !lowShown.length && files.length ? `<tr class="more"><td colspan="${cols}" class="muted">모두 확인했습니다 · <a href="#" data-cmd="onlyLeft">모두 보기</a></td></tr>` : '';
    // one flat list with full paths: rows grouped under folder rows read as too much (2026-12-10)
    let fileRows = shown.map((f) => row(f)).join('');
    if (lowShown.length) {
      fileRows += groupRow(':low', '볼 필요가 적은 파일', lowShown, { fold: true, tip: '생성 파일(svnwt.reviewLowFiles)과 공백만 변경된 파일\nEnter 접기·펼치기 · Space 모두 확인' })
        + lowShown.map((f) => row(f, { inGroup: ':low' })).join('');
    }
    fileRows += moreRow;
    const viewHead = this.viewHead(vs);

    const commitRows = (info.commits || []).map((c) => `
      <li class="commit nav" tabindex="0" data-sha="${esc(c.sha)}" title="이 커밋의 변경 보기"><code>${esc(c.sha.slice(0, 8))}</code> ${esc(c.subject)} <span class="muted">· ${esc(c.author)}, ${esc(new Date(c.date).toLocaleString())}</span></li>`).join('');

    const reviewHtml = reviews.slice().reverse().map((r) => {
      const [label, cls] = VERDICT[r.verdict] || [r.verdict, 'info'];
      const stale = r.commit && r.commit !== info.tip ? '<span class="muted">(이전 커밋 기준)</span>' : '';
      const cm = (r.comments || []).map((c) => `
        <li class="sev-${esc(c.severity)}"><a href="#" class="loc" data-file="${esc(c.file)}" data-line="${esc(c.line || '')}">${esc(c.file)}${c.line ? ':' + esc(c.line) : ''}</a>
        <span class="badge ${(SEVERITY[c.severity] || [])[1] || 'muted'}">${esc((SEVERITY[c.severity] || [c.severity])[0])}</span>${info.viewed && info.viewed.by[c.file] && info.viewed.by[c.file].state === 'ok' ? ' <span class="badge muted">파일 확인됨</span>' : ''}
        <div class="body">${esc(c.body)}</div></li>`).join('');
      const checks = r.checks || [];
      const checkLi = (c) => {
        const [cl, ccls] = CHECK[c.result] || [c.result, 'muted'];
        return `<li><span class="badge ${ccls}">${esc(cl)}</span> <span class="muted">${esc(CHECK_KIND[c.kind] || c.kind)}</span> ${esc(c.item || c.ref)}${c.note ? `<div class="body">${esc(c.note)}</div>` : ''}</li>`;
      };
      const viol = checks.filter((c) => c.result === 'violation');
      const rest = checks.filter((c) => c.result !== 'violation');
      const checkHtml = checks.length
        ? `${viol.length ? `<ul class="comments">${viol.map(checkLi).join('')}</ul>` : ''}<details><summary class="muted">확인한 항목 ${checks.length}개 (위반 ${viol.length})</summary><ul class="comments">${rest.map(checkLi).join('')}</ul></details>`
        : '';
      return `<div class="review"><div class="rh"><span class="badge ${cls}">${esc(label)}</span> <b>${esc(REVIEWER[r.reviewer] || r.reviewer)}</b> <span class="muted">${esc(new Date(r.at).toLocaleString())}</span> ${stale}</div>
        <div class="body">${esc(r.summary)}</div>${cm ? `<ul class="comments">${cm}</ul>` : ''}${checkHtml}</div>`;
    }).join('');

    // an agent's task is named after its request: the same text twice says nothing
    const descHtml = t.description && t.description.trim() !== String(t.title).trim() ? `<section><h2>설명</h2><div class="body">${esc(t.description)}</div></section>` : '';
    if (t.status === 'archived') return this.renderArchived(info, { files, add, del, fileRows, commitRows, reviewHtml, runs, descHtml });

    const local = info.testInProgress && info.testInProgress.mine ? info.testInProgress : null;
    const prepared = !!(info.commitInProgress && info.commitInProgress.mine);
    return [
      ['header', `<header>
        <h1>#${t.no} ${esc(t.title)} <a href="#" data-cmd="rename" class="rename" title="이름 변경">✎</a> <span class="badge ${local || prepared ? 'warn' : STATUS_CLASS[t.status]}" title="${esc(local || prepared ? '' : (STATUS_TEXT[t.status] || ''))}">${esc(stateLabel(t, { local, prepared }))}</span>
          ${lastRun && lastRun.status ? `<span class="badge ${lastRun.status === 'passed' ? 'ok' : 'bad'}">테스트 ${lastRun.status === 'passed' ? '통과' : '실패'}</span>` : ''}
          ${latest ? `<span class="badge ${latest.commit && latest.commit !== info.tip ? 'muted' : ((VERDICT[latest.verdict] || [])[1] || 'info')}"${latest.commit && latest.commit !== info.tip ? ' title="리뷰 뒤에 새 커밋이 있습니다"' : ''}>리뷰: ${esc((VERDICT[latest.verdict] || [latest.verdict])[0])}</span>` : ''}</h1>
        <div class="meta">SVN r${esc(info.scope.revision)} 기준 · 커밋 ${info.commits.length}개 · 파일 ${files.length}개 <span class="plus">+${add}</span> <span class="minus">-${del}</span></div>
        <div class="meta muted" title="${esc(t.workPath)}">worktree <code>${esc(t.branch)}</code> · <a href="#" data-cmd="worktree">열기</a> · <a href="#" data-cmd="terminal">터미널</a>${t.status === 'landed' && !local && !prepared ? ' · <a href="#" data-cmd="unland" class="danger">SVN 반영 되돌리기</a>' : ''}${this.pvLink()}</div>
      </header>`],
      ['next', this.renderNext(info, files, { latest, activity })],
      ['desc', descHtml],
      // sections with nothing in them are left out: the status box already says what is missing
      ['files', files.length ? `<section><h2>변경된 파일 <span class="muted">(${files.length})</span>${viewHead}${this.keysLink()}</h2>${this.viewBar(vs)}<table class="files">${fileRows}</table></section>` : ''],
      ['commits', commitRows ? `<section><h2>커밋 <span class="muted">(${info.commits.length})</span></h2><ol class="commits" reversed>${commitRows}</ol></section>` : ''],
      ['runs', runs.length ? `<section><h2>테스트 화면 <span class="muted">(${runs.length}회)</span></h2>${this.renderRuns(runs, info.tip, info.runState)}</section>` : ''],
      ['reviews', reviews.length ? `<section><h2>리뷰</h2>${reviewHtml}</section>` : ''],
    ].filter(([, html]) => html);
  }

  /** "확인 62% · 보류 1 · 남은 9개만" next to the file list title: the share of the changed lines read. */
  viewHead(vs) {
    if (!vs || !vs.n.total) return '';
    const n = vs.n;
    const all = n.ok === n.total;
    const tip = 'Space 확인 · H 보류 · diff에서 Space 블록 확인 · Shift+Space 블록 보류';
    const counts = `<span class="vprog${all ? ' done' : ''}" title="${esc(tip)}">확인 ${n.pct}%${n.hold ? ` · 보류 ${n.hold}` : ''}${n.changed ? ` · 변경됨 ${n.changed}` : ''}</span>`;
    const filter = this.onlyLeft ? ' · <a href="#" data-cmd="onlyLeft" class="vfilter">모두 보기</a>'
      : n.ok && !all ? ` · <a href="#" data-cmd="onlyLeft" class="vfilter">남은 ${n.left}개만</a>` : '';
    // once marks are in use: what is left as one multi-file diff, the held files as a question to the agent
    const more = (n.ok || n.hold) && !all ? ' · <a href="#" data-cmd="openLeft" class="vfilter" title="확인 안 한 파일을 diff 하나로 엽니다. 변경됨 파일은 확인한 뒤의 변경만 보여 줍니다.">남은 파일 diff</a>' : '';
    const ask = n.hold ? ' · <a href="#" data-cmd="askHolds" class="vfilter" title="보류한 파일과 메모를 채팅 입력란에 넣습니다">보류 질문</a>' : '';
    return ` ${counts}${filter}${more}${ask}`;
  }

  /** Thin bar under the file list title: the share of the changed lines read. */
  viewBar(vs) {
    if (!vs || !vs.n.total || !vs.n.pct) return '';
    return `<div class="vbar"><i style="width:${vs.n.pct}%"></i></div>`;
  }

  /** The page for `parts` ([name, html] sections). Its script replaces sections in place when push sends new ones. */
  shell(parts) {
    const body = `<div id="parts">${parts.map(([name, html]) => `<div class="part" data-part="${esc(name)}">${html}</div>`).join('')}</div>`;
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${this.panel.webview.cspSource} data:; media-src ${this.panel.webview.cspSource};">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 20px 40px; max-width: 1100px; }
  h1 { font-size: 1.5em; font-weight: 600; margin: 18px 0 6px; }
  h2 { font-size: 1.1em; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 4px; margin-top: 26px; }
  .meta { margin: 3px 0; }
  .muted { color: var(--vscode-descriptionForeground); }
  code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  .badge { display: inline-block; font-size: 0.72em; padding: 2px 8px; border-radius: 10px; vertical-align: middle; margin-left: 4px; font-weight: 500; }
  .badge.ok { background: var(--vscode-testing-iconPassed, #2ea043); color: #fff; }
  .badge.bad { background: var(--vscode-errorForeground, #d73a49); color: #fff; }
  .badge.warn { background: var(--vscode-editorWarning-foreground, #bf8700); color: #000; }
  .badge.info { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .badge.muted { background: var(--vscode-input-background); color: var(--vscode-descriptionForeground); }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 2px; align-items: center; }
  a { color: var(--vscode-textLink-foreground); text-decoration: none; } a:hover { text-decoration: underline; }
  a.danger { color: var(--vscode-errorForeground); }
  .next { border: 1px solid var(--vscode-panel-border); border-left: 4px solid var(--vscode-focusBorder); border-radius: 4px; padding: 10px 14px; margin: 16px 0 8px; }
  .next-landed, .next-local, .next-prepared { border-left-color: var(--vscode-editorWarning-foreground); } .next-committed { border-left-color: var(--vscode-testing-iconPassed, #2ea043); }
  .next-title { font-weight: 600; font-size: 1.05em; margin-bottom: 3px; }
  .note { margin: 6px 0; padding: 4px 8px; border-radius: 3px; }
  .note-warn { background: var(--vscode-inputValidation-warningBackground); } .note-info { background: var(--vscode-textCodeBlock-background); }
  .note.agent { padding: 8px 10px; } .note.agent pre.cmd { margin: 6px 0 2px; background: var(--vscode-editor-background); max-height: 9em; overflow: auto; }
  .note.agent .actions { margin: 8px 0 0; } .note.agent details.answer summary { cursor: pointer; } .note.agent details.answer .body { margin-top: 6px; }
  .spin { display: inline-block; width: 10px; height: 10px; margin-right: 8px; border: 2px solid var(--vscode-descriptionForeground); border-top-color: transparent; border-radius: 50%; vertical-align: -1px; animation: spin 0.9s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  a.rename { font-size: 0.7em; text-decoration: none; opacity: 0.55; } a.rename:hover { opacity: 1; }
  h2 a.keys { float: right; font-size: 0.8em; font-weight: normal; } .sub { margin-top: 6px; font-size: 0.92em; }
  details.cmd summary { cursor: pointer; color: var(--vscode-textLink-foreground); margin-top: 6px; }
  figure.shot.failed { border-color: var(--vscode-errorForeground); }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 5px 11px; border-radius: 2px; cursor: pointer; font-family: inherit; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  .warnbox { border-left: 3px solid var(--vscode-editorWarning-foreground); background: var(--vscode-inputValidation-warningBackground); padding: 6px 10px; margin: 6px 0; }
  .error { color: var(--vscode-errorForeground); margin-top: 20px; white-space: pre-wrap; }
  table.files { width: 100%; border-collapse: collapse; }
  table.files td { padding: 4px 6px; border-bottom: 1px solid var(--vscode-panel-border); }
  table.files td:first-child { width: 20px; padding-right: 0; }
  tr.file { cursor: pointer; }
  tr.file:hover { background: var(--vscode-list-hoverBackground); }
  .nav:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  td.path { font-family: var(--vscode-editor-font-family); }
  td.num { text-align: right; white-space: nowrap; width: 1%; }
  table.files td.vck { width: 16px; padding-right: 0; cursor: pointer; }
  .vm { display: inline-block; box-sizing: border-box; width: 14px; height: 14px; border-radius: 50%; border: 1.5px solid var(--vscode-descriptionForeground); vertical-align: -2px; text-align: center; font-size: 10px; line-height: 11px; font-weight: bold; }
  td.vck:hover .vm { border-color: var(--vscode-focusBorder); }
  tr.v-ok .vm { background: var(--vscode-testing-iconPassed, #2ea043); border-color: var(--vscode-testing-iconPassed, #2ea043); color: #fff; } tr.v-ok .vm::after { content: '✓'; }
  tr.v-changed .vm { border-color: var(--vscode-editorWarning-foreground, #bf8700); } tr.v-changed .vm::after { content: '•'; color: var(--vscode-editorWarning-foreground, #bf8700); }
  tr.v-hold .vm { border-color: var(--vscode-editorWarning-foreground, #bf8700); } tr.v-hold .vm::after { content: '‖'; color: var(--vscode-editorWarning-foreground, #bf8700); font-size: 9px; }
  tr.v-ok td.path, tr.v-ok td.num > span { opacity: 0.6; }
  tr.file.last td:first-child { box-shadow: inset 3px 0 0 var(--vscode-focusBorder); }
  tr.dir { cursor: pointer; } tr.dir td.path { font-family: var(--vscode-editor-font-family); font-weight: 600; } tr.dir:hover { background: var(--vscode-list-hoverBackground); }
  tr.dir .tw { display: inline-block; width: 18px; text-align: center; transition: transform 0.1s; } tr.dir.folded .tw { transform: rotate(-90deg); }
  tr.file.in td.path { padding-left: 22px; }
  tr.g-ok .vm { background: var(--vscode-testing-iconPassed, #2ea043); border-color: var(--vscode-testing-iconPassed, #2ea043); color: #fff; } tr.g-ok .vm::after { content: '✓'; }
  tr.g-part .vm { background: linear-gradient(90deg, var(--vscode-testing-iconPassed, #2ea043) 50%, transparent 50%); }
  .note { font-size: 0.9em; font-family: var(--vscode-font-family); } .blk { font-size: 0.85em; margin-left: 4px; font-family: var(--vscode-font-family); }
  a.vhold { visibility: hidden; margin-right: 8px; font-size: 0.9em; } tr.file:hover a.vhold, tr.file:focus a.vhold, tr.v-hold a.vhold { visibility: visible; }
  .vprog { font-size: 0.8em; font-weight: normal; margin-left: 6px; color: var(--vscode-descriptionForeground); } .vprog.done { color: var(--vscode-testing-iconPassed, #2ea043); }
  h2 a.vfilter { font-size: 0.8em; font-weight: normal; }
  .vbar { height: 2px; background: var(--vscode-panel-border); margin: -3px 0 4px; } .vbar i { display: block; height: 100%; background: var(--vscode-testing-iconPassed, #2ea043); }
  .plus { color: var(--vscode-gitDecoration-addedResourceForeground, #2ea043); }
  .minus { color: var(--vscode-gitDecoration-deletedResourceForeground, #d73a49); }
  .st { display: inline-block; width: 18px; text-align: center; font-weight: bold; border-radius: 3px; }
  .st-A { color: var(--vscode-gitDecoration-addedResourceForeground); } .st-M { color: var(--vscode-gitDecoration-modifiedResourceForeground); }
  .st-D { color: var(--vscode-gitDecoration-deletedResourceForeground); } .st-R { color: var(--vscode-gitDecoration-renamedResourceForeground); }
  ol.commits li { margin: 3px 0; }
  ol.commits li.commit { cursor: pointer; }
  ol.commits li.commit:hover { background: var(--vscode-list-hoverBackground); }
  .review { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 8px 12px; margin: 10px 0; }
  .rh { margin-bottom: 6px; }
  .body { white-space: pre-wrap; line-height: 1.45; }
  ul.comments { padding-left: 18px; } ul.comments li { margin: 8px 0; }
  a.loc { font-family: var(--vscode-editor-font-family); color: var(--vscode-textLink-foreground); }
  textarea { width: 100%; box-sizing: border-box; font-family: var(--vscode-editor-font-family); background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); padding: 6px; margin-bottom: 6px; }
  details.run { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 6px 12px; margin: 8px 0; }
  details.run summary { cursor: pointer; padding: 2px 0; }
  .gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; margin: 10px 0 4px; }
  figure.shot { margin: 0; cursor: zoom-in; border: 1px solid var(--vscode-panel-border); border-radius: 3px; overflow: hidden; background: var(--vscode-editor-background); }
  figure.shot img, figure.shot video { display: block; width: 100%; max-height: 220px; object-fit: contain; background: #fff; }
  figure.shot figcaption { font-size: 0.85em; padding: 4px 6px; color: var(--vscode-descriptionForeground); word-break: break-all; }
  pre.cmd { background: var(--vscode-textCodeBlock-background); padding: 8px; white-space: pre-wrap; word-break: break-all; }
</style></head><body data-svnwt-review="${esc(this.taskId)}">${body}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const task = document.body.dataset.svnwtReview;
  const root = document.getElementById('parts');
  const state = () => vscode.getState() || {};
  const save = (o) => vscode.setState(Object.assign({}, state(), { task }, o));
  const post = (m) => vscode.postMessage(m);
  const hit = (e, sel) => (e.target && e.target.closest ? e.target.closest(sel) : null);
  // One listener per kind of event for the whole page (not one per button / row): sections are replaced in place
  // when the extension sends new ones (see "parts" below), and nothing has to be wired up again.
  document.addEventListener('click', (e) => {
    let x;
    const fileOf = (el) => JSON.parse(el.closest('tr.file').dataset.file).path;
    if ((x = hit(e, 'tr.dir td.vck'))) post({ cmd: 'viewedMany', paths: JSON.parse(x.closest('tr.dir').dataset.paths) });
    else if ((x = hit(e, 'tr.dir'))) toggleFold(x);
    else if ((x = hit(e, 'td.vck'))) post({ cmd: 'viewed', path: fileOf(x) });
    else if ((x = hit(e, 'a.vhold'))) { e.preventDefault(); post({ cmd: 'hold', path: fileOf(x) }); }
    else if ((x = hit(e, 'a.loc'))) { e.preventDefault(); post({ cmd: 'openFile', file: x.dataset.file, line: Number(x.dataset.line) || 0 }); }
    else if ((x = hit(e, 'a[data-cmd]'))) { e.preventDefault(); post({ cmd: x.dataset.cmd }); }
    else if ((x = hit(e, 'button[data-cmd]'))) post({ cmd: x.dataset.cmd });
    else if ((x = hit(e, 'figure.shot'))) { if (e.target.tagName !== 'VIDEO') post({ cmd: 'openArtifact', file: x.dataset.file }); }
    else if ((x = hit(e, 'tr.file'))) post({ cmd: 'openDiff', file: JSON.parse(x.dataset.file), width: window.innerWidth });
    else if ((x = hit(e, 'li.commit'))) post({ cmd: 'openCommit', sha: x.dataset.sha });
  });
  // "parts": the sections that changed ({ name: html }) and the order of all of them. A section whose text box is
  // being typed in waits until the box loses the focus (unless the new section has no such box, or a disabled one).
  const pending = new Map();
  const partEl = (name) => [...root.children].find((el) => el.dataset.part === name) || null;
  function typingIn(el, html) {
    const a = document.activeElement;
    if (!a || !el.contains(a) || (a.tagName !== 'TEXTAREA' && a.tagName !== 'INPUT')) return false;
    if (!a.id) return true;
    const t = document.createElement('template');
    t.innerHTML = html;
    const n = t.content.querySelector('#' + a.id);
    return !!n && !n.disabled;
  }
  function setPart(el, html) {
    if (typingIn(el, html)) { pending.set(el.dataset.part, html); return; }
    pending.delete(el.dataset.part);
    // an opened answer / list stays open when its section is sent again (an agent at work sends one every few seconds)
    const wasOpen = [...el.querySelectorAll('details[open]')].map((d) => d.className);
    el.innerHTML = html;
    for (const d of el.querySelectorAll('details')) if (d.className && wasOpen.includes(d.className)) d.open = true;
    applyFold();
  }
  // the folded group of the files rarely read: its rows are hidden; the page remembers it
  function applyFold() {
    const fold = state().fold || {};
    for (const h of document.querySelectorAll('tr.dir')) {
      const k = h.dataset.dir;
      const shut = k in fold ? fold[k] : h.dataset.fold === '1';
      h.classList.toggle('folded', shut);
      for (const r of document.querySelectorAll('tr.file[data-in]')) if (r.dataset.in === k) r.hidden = shut;
    }
  }
  function toggleFold(h) {
    const fold = Object.assign({}, state().fold || {});
    fold[h.dataset.dir] = !h.classList.contains('folded');
    save({ fold });
    applyFold();
  }
  function flushPending() {
    for (const [name, html] of [...pending]) {
      const el = partEl(name);
      if (!el) pending.delete(name); else setPart(el, html);
    }
  }
  document.addEventListener('focusout', () => { if (pending.size) setTimeout(flushPending, 0); });
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || m.type !== 'parts') return;
    const have = new Map([...root.children].map((el) => [el.dataset.part, el]));
    let prev = null;
    for (const name of m.order) {
      let el = have.get(name);
      const html = m.changed[name];
      if (!el) {
        el = document.createElement('div');
        el.className = 'part';
        el.dataset.part = name;
        el.innerHTML = html || '';
        root.insertBefore(el, prev ? prev.nextSibling : root.firstChild);
      } else {
        const at = prev ? prev.nextSibling : root.firstChild;
        if (at !== el) root.insertBefore(el, at);
        if (html !== undefined) setPart(el, html);
      }
      have.delete(name);
      prev = el;
    }
    for (const [name, el] of have) { pending.delete(name); el.remove(); }
    applyFold();
    if (document.hasFocus()) restoreNav();
  });
  // keep the scroll position when the page is loaded again (another task and back, the tab moved)
  const st0 = state();
  if (st0.task === task && st0.scroll) window.scrollTo(0, st0.scroll);
  window.addEventListener('scroll', () => save({ scroll: window.scrollY }));
  // keyboard: up/down (j/k) over the file and commit rows, Enter opens. The row is remembered, so coming back
  // from a diff (Esc) continues where you were
  const navs = () => [...document.querySelectorAll('.nav')].filter((el) => !el.hidden);
  applyFold();
  const focusNav = (i) => { const list = navs(); const el = list[Math.max(0, Math.min(list.length - 1, i))]; if (el) el.focus(); };
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (t.classList && t.classList.contains('nav')) save({ nav: navs().indexOf(t), navOn: true }); else save({ navOn: false });
  });
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    // on a file row with marks: Space = 확인 표시, H = 보류 (by key position: also with the Korean input mode on)
    const dirRow = t && t.classList && t.classList.contains('dir') && !e.ctrlKey && !e.altKey && !e.metaKey;
    if (dirRow && e.key === ' ') { e.preventDefault(); post({ cmd: 'viewedMany', paths: JSON.parse(t.dataset.paths) }); return; }
    if (dirRow && e.key === 'Enter') { e.preventDefault(); toggleFold(t); return; }
    const mk = t && t.classList && t.classList.contains('file') && t.querySelector('td.vck') && !e.ctrlKey && !e.altKey && !e.metaKey;
    if (mk && e.key === ' ') { e.preventDefault(); post({ cmd: 'viewed', path: JSON.parse(t.dataset.file).path }); return; }
    if (mk && e.code === 'KeyH' && !e.shiftKey) { e.preventDefault(); post({ cmd: 'hold', path: JSON.parse(t.dataset.file).path }); return; }
    if (t && t.classList && t.classList.contains('nav') && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); t.click(); return; }
    const list = navs();
    if ((t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) || e.ctrlKey || e.altKey || e.metaKey || !list.length) return;
    const down = e.key === 'ArrowDown' || e.key === 'j';
    const up = e.key === 'ArrowUp' || e.key === 'k';
    if (!down && !up) return;
    e.preventDefault();
    const cur = list.indexOf(document.activeElement);
    const s = state();
    focusNav(cur < 0 ? (s.task === task && typeof s.nav === 'number' ? s.nav : 0) : cur + (down ? 1 : -1));
  });
  const restoreNav = () => { const s = state(); if (s.task === task && s.navOn && typeof s.nav === 'number' && !navs().includes(document.activeElement)) focusNav(s.nav); };
  window.addEventListener('focus', restoreNav);
  if (document.hasFocus()) restoreNav();
  // which task this tab shows, for VS Code to restore the tab after a window reload (another task's scroll / draft is dropped)
  if (state().task !== task) vscode.setState({ task });
  post({ cmd: 'ready', task }); // the extension now sends what changed since this page was built
</script></body></html>`;
  }
}

module.exports = { ReviewPanel };
