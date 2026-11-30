'use strict';
const vscode = require('vscode');
const { STATUS_TEXT, UI_WT_MAX_AGE_MS, stateLabel } = require('./tree');

const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const VERDICT = { approve: ['승인', 'ok'], request_changes: ['변경 요청', 'bad'], comment: ['코멘트', 'info'] };
const CHECK = { ok: ['통과', 'ok'], violation: ['위반', 'bad'], not_applicable: ['해당 없음', 'muted'] };
const CHECK_KIND = { rule: '규칙', instruction: 'instructions', checklist: '점검', other: '기타' };
const STATUS_CLASS = { active: 'info', landed: 'warn', committed: 'ok', archived: 'muted' };
// shown as the tooltip of the small "단축키" link next to the file list
const KEYS_TIP = '리뷰 화면: ↑↓ 이동 · Enter 열기\ndiff: Alt+→ / Alt+← 다음·이전 변경 (파일 끝에서 다음 파일로)\nAlt+Shift+→ / Alt+Shift+← 다음·이전 파일 · Esc 리뷰 화면\n누르면 단축키 보기·바꾸기';
const PV_TIP = '미리보기 탭입니다. 다른 작업을 열면 이 탭에 그 작업이 표시됩니다. 누르면 이 탭을 그대로 둡니다.';
/** "#6" of a task id like "6-readme" (what the tree shows). */
const taskNo = (id) => { const m = /^(\d+)-/.exec(String(id || '')); return m ? '#' + m[1] : String(id || ''); };
const FILE_ROWS_MAX = 300; // changed files listed in the review until "모두 표시"

/**
 * PR-like review panel for one task.
 * Tabs behave like editor preview tabs: opening another task reuses the preview tab; a tab becomes
 * a kept tab once you work in it (any button/link, editing the message) or via "리뷰를 새 탭으로 열기".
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
    try {
      const home = this.ctx.service.resolveTask(taskId).scope.home;
      this.panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.file(home)] };
    } catch (_) { /* ignore */ }
    this.update();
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
        case 'agentSend': return m.text && m.text.trim() ? vscode.commands.executeCommand('svnwt.agent.instruct', this.taskId, m.text.trim()) : undefined;
        case 'agentStop': return vscode.commands.executeCommand('svnwt.agent.stop', this.taskId);
        case 'agentChat': return vscode.commands.executeCommand('svnwt.agent.openChat', this.taskId);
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
        case 'checkSvn': return vscode.commands.executeCommand('svnwt.checkSvn', this.taskId);
        case 'instruct': return vscode.commands.executeCommand('svnwt.agent.instruct', this.taskId);
        case 'startChat': return vscode.commands.executeCommand('svnwt.agent.openChat', this.taskId);
        case 'openArtifact': return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(m.file), { preview: true, viewColumn: vscode.ViewColumn.Beside });
        case 'saveMessage':
          await c.service.saveCommitMessage(this.taskId, m.text);
          return undefined;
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
      const message = await this.ctx.service.getCommitMessage(this.taskId);
      if (gen !== this.gen) return;
      const reviews = this.ctx.service.listReviews(this.taskId);
      const runs = this.ctx.service.listArtifacts(this.taskId);
      this.session = this.ctx.service.sessionTail(this.taskId, 80);
      this.agentRunning = this.ctx.isAgentRunning ? this.ctx.isAgentRunning(this.taskId) : false;
      this.panel.title = `#${info.task.no} ${info.task.title}`;
      parts = this.render(info, reviews, message, runs);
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

  renderRuns(runs, tip) {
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
      const stale = r.commit && r.commit !== tip ? '<span class="muted">(이전 커밋 기준)</span>' : '';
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
  renderNext(info, files) {
    const t = info.task;
    const dirty = (info.worktree && info.worktree.dirty) || [];
    const notes = [];
    if (info.worktree && (info.worktree.rebasing || info.worktree.merging)) notes.push(['warn', 'rebase 충돌을 정리하는 중입니다. 에이전트에게 맡기거나 worktree 에서 충돌을 정리한 뒤 다시 시도하세요.']);
    if (dirty.length && t.status !== 'committed') notes.push(['warn', `worktree 에 커밋되지 않은 변경 ${dirty.length}개가 있습니다. changelist 에는 커밋된 내용만 들어갑니다.`]);
    const local = info.testInProgress;
    const mineLocal = local && local.mine ? local : null;
    const prepared = !!(info.commitInProgress && info.commitInProgress.mine);
    let title = stateLabel(t, { local: mineLocal, prepared });
    let text = '';
    let buttons = [];
    const links = []; // [cmd, label, class]
    if (local && !local.mine && ['active', 'landed'].includes(t.status)) notes.push(['warn', `다른 작업(${taskNo(local.task)})이 로컬에 반영돼 있습니다. 이 작업을 반영하거나 커밋 준비하면 그 작업은 먼저 되돌립니다.`]);
    if (mineLocal && !local.ready) {
      text = local.building ? '빌드 출력은 출력 패널(SVN Worktree)에 나옵니다. 끝나면 커밋 준비 / 되돌리기를 할 수 있습니다.' : '다른 로컬 변경을 빼 두고 이 작업을 올리는 중입니다.';
      buttons = [['openChanges', '모든 변경 사항 보기']];
    } else if (mineLocal) {
      text = 'SVN working copy 에 이 작업만 올라가 있습니다. 로컬 사이트에서 확인한 뒤 커밋 준비를 누르면 changelist 를 만듭니다. TortoiseSVN 으로 바로 커밋해도 알아서 정리합니다. 되돌리면 빼 둔 다른 변경이 돌아옵니다.';
      buttons = [['commitSvn', '커밋 준비', 'primary'], ['rebuildLocal', '다시 빌드'], ['endLocal', '되돌리기'], ['openChanges', '모든 변경 사항 보기']];
      if (local.sha && info.tip !== local.sha) {
        notes.push(['warn', `반영한 뒤 새 git 커밋이 생겼습니다. working copy 에는 ${local.sha.slice(0, 8)} 까지만 있습니다.`]);
        buttons.splice(1, 0, ['applyLocal', '새 커밋으로 다시 반영']);
      }
    } else if (t.status === 'active') {
      const agentBusy = t.agent && (t.agent.state === 'running' || t.agent.state === 'waiting');
      if (!files.length) {
        text = agentBusy ? '에이전트가 작업하고 있습니다. 커밋한 변경이 여기에 표시됩니다.'
          : '아직 커밋된 변경이 없습니다. 채팅이나 에이전트에게 할 일을 맡기면 이 작업의 worktree 에서 진행하고, 커밋한 변경이 여기에 표시됩니다.';
        if (!agentBusy) buttons = [['startChat', '채팅에서 진행 (@svnwt)', 'primary'], ['instruct', '에이전트에게 지시…']];
      } else {
        text = '로컬에 반영하면 SVN working copy 에 이 작업만 올리고 빌드까지 합니다. 확인한 뒤 커밋 준비로 changelist 를 만듭니다. 다른 로컬 변경은 잠시 빼 두었다가 되돌립니다.';
        buttons = [['applyLocal', '로컬에 반영', 'primary'], ['commitSvn', '커밋 준비'], ['openChanges', '모든 변경 사항 보기'], ['askCopilot', 'Copilot 리뷰 요청']];
      }
      const waitFor = info.waitFor || [];
      if (files.length && waitFor.length && !info.waitReady) {
        const pending = waitFor.filter((w) => !w.ready);
        title = `#${pending.map((w) => w.no).join(', #')} 커밋 후 진행`;
        text = `${pending.map((w) => `#${w.no} "${w.title}"`).join(', ')} 와 같은 부분(${[...new Set(pending.flatMap((w) => w.files))].join(', ')})을 고쳤습니다. 그 작업을 먼저 SVN 커밋하면, 이 작업을 rebase 해서 커밋 준비할 수 있습니다.`;
        buttons = [...pending.slice(0, 2).map((w) => [`openTask:${w.id}`, `#${w.no} 리뷰 열기`, 'primary']), ['commitSvn', '커밋 준비'], ['openChanges', '모든 변경 사항 보기']];
      } else if (files.length && waitFor.length) {
        title = 'rebase 후 커밋 준비';
        text = `기다리던 작업(${waitFor.map((w) => `#${w.no}`).join(', ')})이 ${waitFor.every((w) => w.status === 'committed') ? '커밋되었습니다' : '정리되었습니다'}. 최신 SVN 기준으로 rebase 한 뒤 커밋 준비합니다. 같은 줄을 고친 부분은 rebase 할 때 worktree 에서 정리해야 할 수 있습니다.`;
        buttons = [['rebaseLand', 'rebase 후 커밋 준비', 'primary'], ['openChanges', '모든 변경 사항 보기']];
      }
      if (!info.baseIsLatest && !waitFor.length) {
        notes.push(['info', `이 작업을 시작한 뒤 SVN 기준이 ${info.svnBaseCommitsBehind}번 갱신되었습니다. 충돌이 걱정되면 먼저 최신 기준으로 rebase 하세요.`]);
        links.push(['sync', '최신 SVN 기준으로 rebase']);
      }
    } else if (t.status === 'landed' && prepared) {
      text = info.commitInProgress.external
        ? 'TortoiseSVN 커밋 창을 열어 커밋하세요. 이 작업의 파일만 있고, 커밋 메시지는 클립보드에 있습니다. 빼 둔 다른 변경은 커밋이 끝나면 돌아옵니다.'
        : '커밋 진행 중입니다.';
      buttons = [['cancelCommit', '커밋 취소 (되돌리기)']];
      if (t.landed && info.tip !== t.landed.commit) {
        notes.push(['warn', '커밋 준비 후 새 git 커밋이 생겼습니다. working copy 에는 아직 이전 내용입니다.']);
        buttons = [['refreshPrepare', '커밋 준비 갱신', 'primary'], ['cancelCommit', '커밋 취소 (되돌리기)']];
      }
    } else if (t.status === 'landed') {
      const shared = Object.keys((t.landed && t.landed.shared) || {});
      text = `changelist ${t.changelist} · 파일 ${(t.landed && t.landed.files.length) || 0}개가 SVN working copy 에 반영되어 있습니다. 커밋 준비를 누르면 이 작업 파일만 남기고 다른 로컬 변경은 잠시 빼 둡니다.`;
      if (shared.length) notes.push(['info', `다른 작업과 같이 고친 파일 ${shared.length}개 (${shared.join(', ')}) — 커밋할 때 이 작업의 변경만 들어갑니다.`]);
      if (info.commitInProgress && !info.commitInProgress.mine) notes.push(['warn', `다른 작업(${taskNo(info.commitInProgress.task)})의 커밋이 준비 중입니다. 그 커밋이 끝나거나 취소된 뒤 진행하세요.`]);
      if ((info.waitingOnMe || []).length) notes.push(['info', `${info.waitingOnMe.map((w) => `#${w.no} "${w.title}"`).join(', ')} 가 이 작업의 커밋을 기다립니다 (같은 부분 수정). 이 작업을 먼저 커밋하세요.`]);
      // "커밋 준비" puts the task on the working copy anew from its git commits, newer ones included
      if (t.landed && info.tip !== t.landed.commit) notes.push(['warn', 'changelist 를 만든 뒤 새 git 커밋이 생겼습니다. 커밋 준비를 누르면 새 커밋까지 반영합니다.']);
      buttons = [['commitSvn', '커밋 준비', 'primary'], ['openChanges', '모든 변경 사항 보기'], ['askCopilot', 'Copilot 리뷰 요청']];
      if (info.commit) links.push(['commitChoose', '다른 방법으로 커밋…']);
    } else if (t.status === 'committed') {
      const left = info.leftovers || [];
      text = '이 작업은 SVN 에 커밋되었습니다. 보관하면 worktree 를 지우고 커밋 기록·리뷰·대화는 "보관된 작업"에 남깁니다.';
      buttons = [['remove', '보관 (worktree 정리)', 'primary'], ['openChanges', '변경 사항 보기']];
      if (left.length) {
        notes.push(['warn', `커밋에서 빠진 파일 ${left.length}개가 남아 있습니다: ${left.join(', ')}`]);
        buttons = [['discardLeftovers', '남은 변경 버리기', 'primary'], ['remove', '보관 (worktree 정리)'], ['openChanges', '변경 사항 보기']];
      }
      links.push(['discardScope', 'SVN 남은 변경 정리…'], ['reopen', '커밋 완료 취소 (진행 중으로)']);
    }
    if (dirty.length && ['active', 'landed'].includes(t.status) && !(info.worktree.rebasing || info.worktree.merging)) {
      buttons = [['commitWorktree', `변경 ${dirty.length}개 git 커밋…`, 'primary'], ...buttons.map(([c, l]) => [c, l])];
    }
    if (info.worktree && (info.worktree.rebasing || info.worktree.merging)) buttons = [['agentRebase', '에이전트에게 맡기기', 'primary'], ...buttons.map(([c, l]) => [c, l])];
    const sub = links.length ? `<div class="sub">${links.map(([c, l, k]) => `<a href="#" data-cmd="${c}"${k ? ` class="${k}"` : ''}>${esc(l)}</a>`).join(' · ')}</div>` : '';
    const state = mineLocal ? 'local' : prepared ? 'prepared' : t.status;
    return `<div class="next next-${esc(state)}"><div class="next-title">${esc(title)}</div><div class="next-text">${esc(text)}</div>
      ${notes.map(([k, n]) => `<div class="note note-${k}">${esc(n)}</div>`).join('')}
      ${buttons.length ? `<div class="actions">${buttons.map(([c, l, k]) => `<button data-cmd="${c}" class="${k || ''}">${esc(l)}</button>`).join('')}</div>` : ''}${sub}</div>`;
  }

  renderAgent(t) {
    const st = (t.agent && t.agent.state) || 'idle';
    const running = st === 'running' || st === 'waiting' || (!t.agent && this.agentRunning);
    const badge = running
      ? `<span class="badge warn">${st === 'waiting' ? '승인 대기' : '실행 중'}</span>`
      : st === 'error' ? '<span class="badge bad">오류</span>' : '';
    const items = (this.session || []).map((e) => {
      const time = esc(new Date(e.at).toLocaleTimeString());
      if (e.role === 'user') return `<div class="msg user"><div class="who">요청 <span class="muted">${time}${e.source === 'chat' ? ' · 채팅' : ''}</span></div><div class="body">${esc(e.text)}</div></div>`;
      if (e.role === 'assistant') return `<div class="msg bot"><div class="body">${esc(e.text)}</div></div>`;
      if (e.role === 'tool') return `<div class="tool ${e.ok === false ? 'fail' : ''}" title="${esc(e.result || '')}">${e.ok === undefined ? '…' : e.ok ? '✓' : '✗'} ${esc(e.label)}</div>`;
      return `<div class="info muted">${esc(e.text)}</div>`;
    }).join('');
    const canTalk = t.status === 'active' || t.status === 'landed';
    // folded by default (one line: state + the latest message); opening it is remembered per task
    const last = [...(this.session || [])].reverse().find((e) => e.text || e.label);
    const lastLine = last ? String(last.text || last.label).replace(/\s+/g, ' ').trim() : '';
    const n = (this.session || []).filter((e) => e.role === 'user').length;
    return `<section class="agent"><details id="agentBox"><summary><h2>에이전트 세션</h2> ${badge} <span class="muted last">${n ? `요청 ${n}개 · ` : ''}${esc(lastLine.length > 90 ? lastLine.slice(0, 90) + '…' : lastLine)}</span></summary>
      ${items ? `<div class="transcript" id="transcript">${items}</div>` : '<p class="muted">아직 에이전트 대화가 없습니다. 아래에 지시를 쓰거나 채팅에서 <code>@svnwt</code> 로 시작하세요.</p>'}
      ${t.agent && t.agent.state === 'waiting' && t.agent.waitingFor ? `<div class="note note-warn">명령 실행 승인 대기: <code>${esc(t.agent.waitingFor)}</code></div>` : ''}
      ${canTalk ? `<textarea id="agentInput" rows="3" placeholder="에이전트에게 지시 (Ctrl+Enter 로 보내기)"${running ? ' disabled' : ''}></textarea>
      <div class="actions">${running ? '<button data-cmd="agentStop">중지</button>' : '<button id="agentSend" class="primary">지시 보내기</button>'}<button data-cmd="agentChat">채팅에서 이어가기</button></div>` : ''}
    </details></section>`;
  }

  /** Read-only history of an archived task. */
  renderArchived(info, { files, add, del, fileRows, commitRows, reviewHtml, runs, message }) {
    const t = info.task;
    const d = (s) => (s ? esc(new Date(s).toLocaleString()) : '-');
    const a = t.archive || null;
    const svn = a && a.statusBefore === 'committed' ? `SVN 커밋 ${d(t.committedAt)}` : 'SVN 커밋 안 함';
    return [
      ['header', `<header>
        <h1>#${t.no} ${esc(t.title)} <a href="#" data-cmd="rename" class="rename" title="이름 변경">✎</a> <span class="badge muted" title="${esc(STATUS_TEXT.archived)}">보관됨</span></h1>
        <div class="meta">생성 ${d(t.createdAt)} · ${svn} · 보관 ${d(t.archivedAt)}</div>
        <div class="meta">${info.history ? `커밋 ${info.commits.length}개 · 파일 ${files.length}개 <span class="plus">+${add}</span> <span class="minus">-${del}</span>` : '<span class="muted">0.4.7 이하 버전에서 정리되어 git 커밋 기록이 없습니다. 리뷰와 에이전트 대화만 남아 있습니다.</span>'}</div>
        <div class="meta muted">worktree 는 삭제되었습니다 · <a href="#" data-cmd="purge" class="danger">기록 삭제</a>${this.pvLink()}</div>
      </header>`],
      ['desc', t.description ? `<section><h2>설명</h2><div class="body">${esc(t.description)}</div></section>` : ''],
      ['files', info.history ? `<section><h2>변경된 파일 <span class="muted">(${files.length})</span>${files.length ? this.keysLink() : ''}</h2>${files.length ? `<table class="files">${fileRows}</table>` : '<p class="muted">없음</p>'}</section>` : ''],
      ['commits', info.history ? `<section><h2>커밋 <span class="muted">(${info.commits.length})</span></h2>${commitRows ? `<ol class="commits" reversed>${commitRows}</ol>` : '<p class="muted">없음</p>'}</section>` : ''],
      ['agent', (this.session || []).length ? this.renderAgent(t) : ''],
      ['reviews', reviewHtml ? `<section><h2>리뷰</h2>${reviewHtml}</section>` : ''],
      ['runs', runs.length ? `<section><h2>테스트 화면 <span class="muted">(${runs.length}회)</span></h2>${this.renderRuns(runs, info.tip)}</section>` : ''],
      ['message', message && message.trim() ? `<section><h2>SVN 커밋 메시지</h2><pre class="cmd">${esc(message)}</pre></section>` : ''],
    ].filter(([, html]) => html);
  }

  render(info, reviews, message, runs = []) {
    const t = info.task;
    const files = info.files || [];
    const add = files.reduce((a, f) => a + (f.add || 0), 0);
    const del = files.reduce((a, f) => a + (f.del || 0), 0);
    const latest = reviews[reviews.length - 1];
    const lastRun = runs[runs.length - 1];

    // A task with thousands of changed files (build output committed by mistake …): each row is a dozen DOM nodes
    // and the table is rebuilt whenever one file changes. The first rows only, the rest on request.
    const shown = this.allFiles ? files : files.slice(0, FILE_ROWS_MAX);
    const moreRow = shown.length < files.length
      ? `<tr class="more"><td colspan="3" class="muted">나머지 ${(files.length - shown.length).toLocaleString()}개는 표시하지 않았습니다 · <a href="#" data-cmd="showAllFiles">모두 표시</a> · <a href="#" data-cmd="openChanges">모든 변경 사항 보기</a></td></tr>` : '';
    const fileRows = shown.map((f) => `
      <tr class="file nav" tabindex="0" data-file='${esc(JSON.stringify(f))}'>
        <td><span class="st st-${esc(f.status)}">${esc(f.status)}</span></td>
        <td class="path">${f.from ? `<span class="muted">${esc(f.from)} → </span>` : ''}${esc(f.path)}${t.landed && t.landed.shared && t.landed.shared[f.path] ? ` <span class="badge info" title="${esc(t.landed.shared[f.path])} 과 같이 고친 파일">공유</span>` : ''}</td>
        <td class="num"><span class="plus">+${f.add || 0}</span> <span class="minus">-${f.del || 0}</span>${f.binary ? ' <span class="muted">binary</span>' : ''}</td>
      </tr>`).join('') + moreRow;

    const commitRows = (info.commits || []).map((c) => `
      <li class="commit nav" tabindex="0" data-sha="${esc(c.sha)}" title="이 커밋의 변경 보기"><code>${esc(c.sha.slice(0, 8))}</code> ${esc(c.subject)} <span class="muted">— ${esc(c.author)}, ${esc(new Date(c.date).toLocaleString())}</span></li>`).join('');

    const reviewHtml = reviews.slice().reverse().map((r) => {
      const [label, cls] = VERDICT[r.verdict] || [r.verdict, 'info'];
      const stale = r.commit && r.commit !== info.tip ? '<span class="muted">(이전 커밋 기준)</span>' : '';
      const cm = (r.comments || []).map((c) => `
        <li class="sev-${esc(c.severity)}"><a href="#" class="loc" data-file="${esc(c.file)}" data-line="${esc(c.line || '')}">${esc(c.file)}${c.line ? ':' + esc(c.line) : ''}</a>
        <span class="badge ${c.severity === 'blocker' || c.severity === 'major' ? 'bad' : 'muted'}">${esc(c.severity)}</span>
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
      return `<div class="review"><div class="rh"><span class="badge ${cls}">${esc(label)}</span> <b>${esc(r.reviewer)}</b> <span class="muted">${esc(new Date(r.at).toLocaleString())}</span> ${stale}</div>
        <div class="body">${esc(r.summary)}</div>${cm ? `<ul class="comments">${cm}</ul>` : ''}${checkHtml}</div>`;
    }).join('');

    if (t.status === 'archived') return this.renderArchived(info, { files, add, del, fileRows, commitRows, reviewHtml, runs, message });

    const local = info.testInProgress && info.testInProgress.mine ? info.testInProgress : null;
    const prepared = !!(info.commitInProgress && info.commitInProgress.mine);
    // the commit message: editable while it can still be used, read-only once committed, not shown before there is anything to commit
    const messageHtml = t.status === 'committed'
      ? (message && message.trim() ? `<section><h2>SVN 커밋 메시지</h2><pre class="cmd">${esc(message)}</pre></section>` : '')
      : files.length ? `<section><h2>SVN 커밋 메시지</h2>
        <textarea id="msg" rows="7">${esc(message)}</textarea>
        <div class="muted" id="msgState">SVN 커밋 시 이 메시지를 사용합니다. 수정하면 자동 저장됩니다.</div>
      </section>` : '';

    return [
      ['header', `<header>
        <h1>#${t.no} ${esc(t.title)} <a href="#" data-cmd="rename" class="rename" title="이름 변경">✎</a> <span class="badge ${local || prepared ? 'warn' : STATUS_CLASS[t.status]}" title="${esc(local || prepared ? '' : (STATUS_TEXT[t.status] || ''))}">${esc(stateLabel(t, { local, prepared }))}</span>
          ${lastRun && lastRun.status ? `<span class="badge ${lastRun.status === 'passed' ? 'ok' : 'bad'}">테스트 ${lastRun.status === 'passed' ? '통과' : '실패'}</span>` : ''}
          ${latest ? `<span class="badge ${(VERDICT[latest.verdict] || [])[1] || 'info'}">리뷰: ${esc((VERDICT[latest.verdict] || [latest.verdict])[0])}</span>` : ''}</h1>
        <div class="meta">SVN r${esc(info.scope.revision)} 기준 · 커밋 ${info.commits.length}개 · 파일 ${files.length}개 <span class="plus">+${add}</span> <span class="minus">-${del}</span></div>
        <div class="meta muted" title="${esc(t.workPath)}">worktree <code>${esc(t.branch)}</code> · <a href="#" data-cmd="worktree">열기</a> · <a href="#" data-cmd="terminal">터미널</a>${t.status === 'landed' && !local && !prepared ? ' · <a href="#" data-cmd="unland" class="danger">SVN 반영 되돌리기</a>' : ''}${this.pvLink()}</div>
      </header>`],
      ['next', this.renderNext(info, files)],
      ['agent', this.renderAgent(t)],
      ['desc', t.description ? `<section><h2>설명</h2><div class="body">${esc(t.description)}</div></section>` : ''],
      // sections with nothing in them are left out: the status box already says what is missing
      ['files', files.length ? `<section><h2>변경된 파일 <span class="muted">(${files.length})</span>${this.keysLink()}</h2><table class="files">${fileRows}</table></section>` : ''],
      ['commits', commitRows ? `<section><h2>커밋 <span class="muted">(${info.commits.length})</span></h2><ol class="commits" reversed>${commitRows}</ol></section>` : ''],
      ['runs', runs.length ? `<section><h2>테스트 화면 <span class="muted">(${runs.length}회)</span></h2>${this.renderRuns(runs, info.tip)}</section>` : ''],
      ['reviews', reviews.length ? `<section><h2>리뷰</h2>${reviewHtml}</section>` : ''],
      ['message', messageHtml],
    ].filter(([, html]) => html);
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
  .transcript { max-height: 420px; overflow: auto; border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 8px 10px; margin: 6px 0 8px; }
  .msg { margin: 8px 0; } .msg .who { font-size: 0.85em; font-weight: 600; }
  .msg.user .body { background: var(--vscode-textCodeBlock-background); border-radius: 4px; padding: 6px 8px; }
  .tool { font-family: var(--vscode-editor-font-family); font-size: 0.88em; color: var(--vscode-descriptionForeground); margin: 2px 0 2px 6px; }
  .tool.fail { color: var(--vscode-errorForeground); } .info { font-style: italic; margin: 6px 0; }
  #agentInput { margin-top: 4px; }
  a.rename { font-size: 0.7em; text-decoration: none; opacity: 0.55; } a.rename:hover { opacity: 1; }
  #agentBox > summary { cursor: pointer; margin-top: 20px; padding-bottom: 4px; border-bottom: 1px solid var(--vscode-panel-border); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #agentBox > summary h2 { display: inline; margin: 0; padding: 0; border: none; } #agentBox > summary .last { font-size: 0.9em; margin-left: 6px; }
  section.agent { margin-bottom: 6px; }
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
    if ((x = hit(e, 'a.loc'))) { e.preventDefault(); post({ cmd: 'openFile', file: x.dataset.file, line: Number(x.dataset.line) || 0 }); }
    else if ((x = hit(e, 'a[data-cmd]'))) { e.preventDefault(); post({ cmd: x.dataset.cmd }); }
    else if ((x = hit(e, 'button[data-cmd]'))) post({ cmd: x.dataset.cmd });
    else if (hit(e, '#agentSend')) send();
    else if ((x = hit(e, 'figure.shot'))) { if (e.target.tagName !== 'VIDEO') post({ cmd: 'openArtifact', file: x.dataset.file }); }
    else if ((x = hit(e, 'tr.file'))) post({ cmd: 'openDiff', file: JSON.parse(x.dataset.file), width: window.innerWidth });
    else if ((x = hit(e, 'li.commit'))) post({ cmd: 'openCommit', sha: x.dataset.sha });
  });
  let msgTimer;
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 'msg') {
      clearTimeout(msgTimer);
      const st = document.getElementById('msgState');
      if (st) st.textContent = '저장 중…';
      msgTimer = setTimeout(() => {
        const m = document.getElementById('msg');
        if (!m) return;
        post({ cmd: 'saveMessage', text: m.value });
        const s2 = document.getElementById('msgState');
        if (s2) s2.textContent = '저장됨';
      }, 600);
    } else if (t.id === 'agentInput') save({ draft: t.value });
  });
  const send = () => {
    const ai = document.getElementById('agentInput');
    if (!ai || !ai.value.trim()) return;
    post({ cmd: 'agentSend', text: ai.value });
    ai.value = '';
    vscode.setState(Object.assign({}, state(), { draft: '' }));
    ai.blur(); // the section is not replaced while its text box has the focus
  };
  document.addEventListener('toggle', (e) => { // does not bubble: capture
    const ab = e.target;
    if (!ab || ab.id !== 'agentBox') return;
    const s = state();
    vscode.setState(Object.assign({}, s, { agentOpen: Object.assign({}, s.agentOpen || {}, { [task]: ab.open }) }));
    const tr = document.getElementById('transcript');
    if (ab.open && tr) tr.scrollTop = tr.scrollHeight;
  }, true);
  // what a section needs once it is in the page: the agent box open as it was left, the draft, the newest message shown
  function initPart(el) {
    const ab = el.querySelector('#agentBox');
    if (ab && (state().agentOpen || {})[task]) ab.open = true;
    const tr = el.querySelector('#transcript');
    if (tr) tr.scrollTop = tr.scrollHeight;
    const ai = el.querySelector('#agentInput');
    if (ai) { const s = state(); if (s.draft && s.task === task) ai.value = s.draft; }
  }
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
    el.innerHTML = html;
    initPart(el);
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
        initPart(el);
      } else {
        const at = prev ? prev.nextSibling : root.firstChild;
        if (at !== el) root.insertBefore(el, at);
        if (html !== undefined) setPart(el, html);
      }
      have.delete(name);
      prev = el;
    }
    for (const [name, el] of have) { pending.delete(name); el.remove(); }
    if (document.hasFocus()) restoreNav();
  });
  // keep the scroll position when the page is loaded again (another task and back, the tab moved)
  const st0 = state();
  if (st0.task === task && st0.scroll) window.scrollTo(0, st0.scroll);
  window.addEventListener('scroll', () => save({ scroll: window.scrollY }));
  // keyboard: up/down (j/k) over the file and commit rows, Enter opens. The row is remembered, so coming back
  // from a diff (Esc) continues where you were
  const navs = () => [...document.querySelectorAll('.nav')];
  const focusNav = (i) => { const list = navs(); const el = list[Math.max(0, Math.min(list.length - 1, i))]; if (el) el.focus(); };
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (t.classList && t.classList.contains('nav')) save({ nav: navs().indexOf(t), navOn: true }); else save({ navOn: false });
  });
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && t.id === 'agentInput' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); return; }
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
  for (const el of root.children) initPart(el);
  if (document.hasFocus()) restoreNav();
  // which task this tab shows, for VS Code to restore the tab after a window reload (another task's scroll / draft is dropped)
  if (state().task !== task) vscode.setState({ task, agentOpen: state().agentOpen });
  post({ cmd: 'ready', task }); // the extension now sends what changed since this page was built
</script></body></html>`;
  }
}

module.exports = { ReviewPanel };
