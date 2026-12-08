'use strict';
/**
 * Background SVN checks, so nobody has to look for "SVN 기준 다시 읽기" / "rebase" by hand:
 * - working copy (every minute and when the VS Code window gets the focus again): `svn info` of each scope
 *   folder only. When the revision moved (the user ran svn update in TortoiseSVN), the SVN base is read again
 *   silently, and if active tasks are now on an older base the user is asked once whether to rebase them.
 * - server (every svnwt.svnServerCheckMinutes): commits that touch the scope folder and are not in the working
 *   copy yet (the user's own commits do not count). The user is asked once per new revision whether to run
 *   svn update (then the working copy check above follows).
 * Nothing is shown while there is nothing to ask. A scope is skipped while a commit is prepared in it or
 * another svnwt operation holds its lock. Failures (server not reachable, svn busy) are only logged.
 *
 * A question is never waited for by the checks: VS Code hides an unanswered notification after a few seconds and
 * keeps it in the notification center, where it can stay for hours. The checks go on meanwhile (a commit made
 * in TortoiseSVN is still noticed, the SVN base still follows an update), the same state is not asked about twice,
 * and what an answer starts (svn update, rebase) reads the state again at that moment.
 */
const fs = require('fs');
const path = require('path');
const store = require('../core/store');

function createSvnWatch({ vscode, service, refreshAll, log, onCommitted }) {
  const cfg = () => vscode.workspace.getConfiguration('svnwt');
  const enabled = () => cfg().get('svnWatch', true) !== false;
  const serverMinutes = () => Math.max(0, Number(cfg().get('svnServerCheckMinutes', 10)) || 0);

  let roundQueued = false; // a background round is waiting or running (the next timer tick is dropped)
  let chain = Promise.resolve(); // rounds and the work an answer starts (svn update, rebase): one at a time
  let lastLocal = 0;
  let lastServer = 0;
  const askedBase = new Map(); // scope id -> base commit we asked about (ask once per new base)
  const askedServer = new Map(); // scope id -> newest server revision we asked about
  const timers = [];
  const wcDbSeen = new Map(); // wc root -> wc.db mtime at the last commit check

  const scopes = () => { try { return service.listScopes().map((s) => service.resolveScope(s.id)); } catch (_) { return []; } };
  const scopeBusy = (scope) => {
    try { if (service._commitMarker(scope)) return true; } catch (_) { /* none */ }
    const l = store.lockInfo(path.join(scope.home, 'lock'));
    return !!(l && !l.stale);
  };
  const quiet = (msg) => vscode.window.setStatusBarMessage(msg, 5000);
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  /** A question (and what its answer starts) that nothing waits for. */
  const detached = (p) => { Promise.resolve(p).catch((e) => log(`svnWatch 질문: ${e && e.message}`)); };
  const stillActive = (id) => { try { return service.resolveTask(id).task.status === 'active'; } catch (_) { return false; } };

  /** Rebase the given tasks one after another; a conflict is undone at once and reported (nothing left half done). */
  async function rebaseTasks(scope, list) {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    const done = [];
    const conflicted = [];
    const failed = [];
    try {
      for (const t of list) {
        item.text = `$(sync~spin) #${t.no} rebase…`;
        item.show();
        try {
          const r = await service.syncTask(t.id, { refresh: false });
          if (r.ok) done.push(t);
          else {
            conflicted.push(Object.assign({ files: r.conflicts || [] }, t));
            try { await service.syncTask(t.id, { abort: true }); } catch (e) { log(`rebase abort #${t.no}: ${e.message}`); }
          }
        } catch (e) { failed.push(Object.assign({ error: e.message }, t)); }
      }
    } finally { item.dispose(); refreshAll(); }
    const rev = service.resolveScope(scope.id).revision;
    if (done.length) quiet(`$(check) r${rev} 기준으로 rebase: ${done.map((t) => `#${t.no}`).join(', ')}`);
    for (const f of failed) vscode.window.showWarningMessage(`#${f.no} rebase 실패: ${f.error}`);
    if (conflicted.length) detached(askConflict(conflicted));
  }

  async function askConflict(conflicted) {
    const c = conflicted[0];
    const a = await vscode.window.showWarningMessage(
      `${conflicted.map((t) => `#${t.no} "${t.title}"`).join(', ')}: SVN 변경과 충돌해 rebase하지 않았습니다. 충돌 파일: ${[...new Set(conflicted.flatMap((t) => t.files))].slice(0, 5).join(', ')}`,
      conflicted.length === 1 ? '에이전트에게 맡기기' : `#${c.no} 에이전트에게 맡기기`, '직접 해결하기', '리뷰 열기');
    if (!a) return;
    if (a === '리뷰 열기') { vscode.commands.executeCommand('svnwt.openReview', c.id); return; }
    // answered later, from the notification center: the task may be committed or archived by now
    if (!stillActive(c.id)) { quiet(`#${c.no} 진행 중인 작업이 아니라 rebase하지 않았습니다`); return; }
    if (a === '직접 해결하기') vscode.commands.executeCommand('svnwt.syncTask', c.id);
    else vscode.commands.executeCommand('svnwt.resolveRebaseWithAgent', c.id);
  }

  /**
   * After the SVN base of a scope moved: the active tasks on the old base to ask about (once per base unless
   * `always`). null = nothing to ask.
   */
  async function rebaseQuestion(scope, fromRev, { always = false } = {}) {
    const list = await service.tasksBehind(scope.id);
    if (!list.length) return null;
    const base = service.resolveScope(scope.id);
    if (!always && askedBase.get(scope.id) === base.baseCommit) return null;
    askedBase.set(scope.id, base.baseCommit);
    const ready = list.filter((t) => !t.blocked);
    const later = list.filter((t) => t.blocked);
    const names = (l) => l.slice(0, 4).map((t) => `#${t.no} "${t.title}"`).join(', ') + (l.length > 4 ? ` 외 ${l.length - 4}개` : '');
    const moved = fromRev && fromRev !== base.revision ? `r${fromRev} → r${base.revision}` : `r${base.revision}`;
    if (!ready.length) {
      quiet(`SVN 기준 ${moved}: ${names(later)} 나중에 rebase (${later[0].blocked})`);
      return null;
    }
    return `${scope.name || scope.id}: SVN 기준 ${moved}. ${names(ready)} 작업을 새 기준으로 rebase할까요?` +
      (later.length ? ` 제외: ${names(later)} (${later.map((t) => t.blocked).filter((x, i, s) => s.indexOf(x) === i).join('/')})` : '');
  }

  /** Ask; on a yes rebase the tasks that are behind at that moment (the answer may come much later). */
  async function askRebase(scope, message) {
    const a = await vscode.window.showInformationMessage(message, 'rebase', '나중에');
    if (a !== 'rebase') return false;
    return serial(async () => {
      const now = (await service.tasksBehind(scope.id)).filter((t) => !t.blocked);
      if (!now.length) { quiet('$(check) rebase할 작업이 없습니다'); return false; }
      await rebaseTasks(scope, now);
      return true;
    });
  }

  /** For commands (SVN 기준 다시 읽기, svn update): ask and wait for the answer and the rebase. */
  async function offerRebase(scope, fromRev, opts) {
    const message = await rebaseQuestion(scope, fromRev, opts);
    return message ? askRebase(scope, message) : false;
  }

  /** Tasks with a changelist in the working copy (not prepared): committed by hand? Only when svn wrote to wc.db. */
  async function checkLanded(scope, { verbose = false } = {}) {
    const landed = service.listTasks({ scope: scope.id }).filter((t) => t.status === 'landed');
    if (!landed.length) return;
    let m = 0;
    try { m = fs.statSync(path.join(scope.wcRoot || scope.svnPath, '.svn', 'wc.db')).mtimeMs; } catch (_) { /* not found */ }
    const k = scope.wcRoot || scope.svnPath;
    if (!verbose && wcDbSeen.get(k) === m) return;
    wcDbSeen.set(k, m);
    for (const t of landed) {
      const r = await service.checkSvnState(t.id);
      for (const c of r.changed) {
        refreshAll();
        if (c.to === 'committed' && onCommitted) onCommitted(c); // "커밋 완료. 보관할까요?" (or archived at once)
        else if (c.to === 'committed') {
          vscode.window.showInformationMessage(`#${c.no} "${c.title}" SVN 커밋을 확인했습니다.`, '리뷰 열기')
            .then((a) => { if (a) vscode.commands.executeCommand('svnwt.openReview', c.id); });
        }
      }
    }
  }

  /**
   * Working copy check of one scope: re-read the SVN base when the revision moved.
   * rebase false: the rebase question is left to whoever asked for it (an svn update question is open).
   */
  async function checkLocal(scope, { verbose = false, rebase = true } = {}) {
    try { await checkLanded(scope, { verbose }); } catch (e) { log(`svnWatch 커밋 확인 ${scope.id}: ${e.message}`); }
    const r = await service.wcRevision(scope.id);
    if (r.changed) {
      log(`svnWatch: ${scope.id} working copy r${r.base} → r${r.revision}, SVN 기준 다시 읽기`);
      await service.refreshScope(scope.id);
      refreshAll();
    } else if (!verbose) return false;
    if (!rebase && !r.changed) return false;
    const message = await rebaseQuestion(service.resolveScope(scope.id), r.changed ? r.base : null, { always: verbose });
    if (message) detached(askRebase(scope, message));
    return r.changed || !!message;
  }

  /** Server check of one scope: ask once per new revision whether to run svn update. */
  async function checkServer(scope, { verbose = false } = {}) {
    const r = await service.serverCommits(scope.id);
    if (!r.pending.length) return false;
    const newest = r.pending[r.pending.length - 1].revision;
    if (!verbose && askedServer.get(scope.id) >= newest) return false;
    askedServer.set(scope.id, newest);
    detached(askUpdate(scope, r.pending, { verbose }));
    return true;
  }

  async function askUpdate(scope, pending, { verbose = false } = {}) {
    const first = pending[0].revision;
    const newest = pending[pending.length - 1].revision;
    const who = [...new Set(pending.map((p) => p.author).filter(Boolean))];
    const a = await vscode.window.showInformationMessage(
      `${scope.name || scope.id}: SVN 서버에 새 커밋 ${pending.length}개가 있습니다 (r${first}${newest !== first ? `~r${newest}` : ''}${who.length ? ` · ${who.slice(0, 3).join(', ')}${who.length > 3 ? ' 외' : ''}` : ''}). svn update할까요?`,
      { detail: pending.slice(-5).map((p) => `r${p.revision} ${p.author}: ${p.msg.split('\n')[0]}`).join('\n') },
      'svn update', '나중에');
    if (a === 'svn update') return serial(() => runUpdate(scope.id));
    // "SVN 지금 확인" and not now: the tasks behind the base the working copy already has
    if (a === '나중에' && verbose) return serial(() => checkLocal(service.resolveScope(scope.id), { verbose: true }));
    return false;
  }

  /** svn update of the scope folder (the answer may come long after the question: the state is read now). */
  async function runUpdate(scopeId) {
    const scope = service.resolveScope(scopeId);
    if (scopeBusy(scope)) { vscode.window.showWarningMessage('커밋 준비 중이거나 다른 svnwt 작업 중이라 svn update할 수 없습니다. 끝나면 다시 묻습니다.'); askedServer.delete(scope.id); return false; }
    const from = scope.revision;
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    item.text = `$(sync~spin) svn update ${scope.name || scope.id}…`;
    item.show();
    let res;
    try { res = await service.refreshScope(scope.id, { svnUpdate: true }); } catch (e) { item.dispose(); vscode.window.showErrorMessage(`svn update 실패: ${e.message}`); return false; }
    item.dispose();
    log(res.svnUpdate || '');
    refreshAll();
    const conflicts = String(res.svnUpdate || '').split(/\r?\n/).filter((l) => /^\s*C\s/.test(l) || /^C/.test(l));
    if (conflicts.length) vscode.window.showWarningMessage(`svn update: 로컬 변경과 충돌 ${conflicts.length}개. TortoiseSVN에서 해결하세요.`, { detail: conflicts.slice(0, 10).join('\n') });
    else quiet(`$(check) svn update: r${res.revision}`);
    const message = await rebaseQuestion(service.resolveScope(scope.id), from, { always: true });
    if (message) detached(askRebase(scope, message));
    return true;
  }

  /**
   * One round. verbose (the command "SVN 지금 확인"): also says when nothing changed and asks again about what
   * was declined or left unanswered (VS Code replaces the notification that is still open with the new one).
   */
  function tick({ local = true, server = false, verbose = false } = {}) {
    if (!verbose) {
      if (roundQueued || !enabled()) return Promise.resolve();
      roundQueued = true;
    }
    return serial(async () => {
      let found = false;
      const skipped = [];
      try {
        for (const scope of scopes()) {
          if (scopeBusy(scope)) { skipped.push(scope.name || scope.id); continue; }
          let asked = false;
          if (server) { try { asked = await checkServer(scope, { verbose }); } catch (e) { log(`svnWatch 서버 ${scope.id}: ${e.message}`); if (verbose) vscode.window.showWarningMessage(`SVN 서버 확인 실패: ${e.message}`); } }
          found = asked || found;
          // the svn update question is open: the rebase question comes with its answer
          if (local) { try { found = (await checkLocal(service.resolveScope(scope.id), { verbose, rebase: !(asked && verbose) })) || found; } catch (e) { log(`svnWatch ${scope.id}: ${e.message}`); } }
        }
      } finally { if (!verbose) roundQueued = false; }
      if (verbose && !found) {
        quiet(skipped.length ? `SVN 확인 건너뜀: ${skipped.join(', ')} (커밋 준비·로컬 반영 중)` : '$(check) SVN: 새 커밋 없음, 모든 작업이 최신 기준');
      }
    });
  }

  const due = (minLocalMs = 55 * 1000) => {
    const now = Date.now();
    const local = now - lastLocal >= minLocalMs;
    const m = serverMinutes();
    const server = m > 0 && now - lastServer >= m * 60 * 1000;
    if (local) lastLocal = now;
    if (server) lastServer = now;
    if (local || server) tick({ local, server }).catch((e) => log(`svnWatch: ${e.message}`));
  };

  function start(ctx) {
    // first round a little after start-up (activation already reads a lot), then every minute
    timers.push(setTimeout(() => { lastServer = 0; due(); }, 20 * 1000));
    timers.push(setInterval(due, 60 * 1000));
    // back from TortoiseSVN (update, commit): look again soon
    ctx.subscriptions.push(vscode.window.onDidChangeWindowState((w) => { if (w.focused) setTimeout(() => due(10 * 1000), 1500); }));
    ctx.subscriptions.push({ dispose: () => timers.forEach((t) => { clearTimeout(t); clearInterval(t); }) });
  }

  return { start, tick, checkNow: () => tick({ local: true, server: true, verbose: true }), offerRebase };
}

module.exports = { createSvnWatch };
