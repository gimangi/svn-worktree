'use strict';
/**
 * Background SVN checks, so nobody has to look for "SVN 기준 다시 읽기" / "rebase" by hand:
 * - working copy (every minute and when the VS Code window gets the focus again): `svn info` of each scope
 *   folder only. When the revision moved (the user ran svn update in TortoiseSVN), the SVN base is read again
 *   silently, and if active tasks are now on an older base the user is asked whether to rebase them.
 * - server (every svnwt.svnServerCheckMinutes, by one window for all): commits that touch the scope folder and are
 *   not in the working copy yet (the user's own commits do not count). The user is asked whether to run svn update;
 *   a yes also rebases the tasks that are behind afterwards (a conflict is undone at once).
 *
 * Few notifications: one question for all scopes, asked in one window (the focused one), once per scope until its
 * new commits are in the working copy. Newer commits after an unanswered or "나중에" question only change the count
 * on the status bar item (and the first row of the task list: the Agents window has no status bar); that item and
 * "SVN 지금 확인" ask again. All windows share what was asked and what the server had through one file in the svnwt
 * home, so a second window or a reload does not ask again.
 *
 * A scope is skipped while a commit is prepared in it or another svnwt operation holds its lock. Failures (server
 * not reachable, svn busy) are only logged. A question is never waited for by the checks: VS Code hides an
 * unanswered notification after a few seconds and keeps it in the notification center, where it can stay for hours.
 * What an answer starts (svn update, rebase) reads the state again at that moment.
 */
const fs = require('fs');
const path = require('path');
const store = require('../core/store');

/**
 * The state all windows share: { serverAt, scopes: { id: { pending:[{revision, author, msg}], asked } },
 * base: { id: base commit asked about }, rebase: { id: { from } } (base moves still to ask about) }.
 * update(fn) changes it under a short cross-process lock (a folder) and returns what fn returns.
 */
function sharedState(file) {
  const lockDir = file + '.lock';
  const read = () => {
    const s = store.readJson(file, null) || {};
    return { serverAt: Number(s.serverAt) || 0, scopes: s.scopes || {}, base: s.base || {}, rebase: s.rebase || {} };
  };
  function update(fn) {
    for (let i = 0; ; i++) {
      try { fs.mkdirSync(lockDir); break; } catch (e) {
        if (e.code === 'ENOENT') { store.ensureDir(path.dirname(lockDir)); continue; }
        if (e.code !== 'EEXIST') throw e;
        let age = 0;
        try { age = Date.now() - fs.statSync(lockDir).mtimeMs; } catch (_) { continue; } // released meanwhile
        // the holder only reads and writes a small file: a lock this old was left by a crash. A lock folder that cannot
        // be removed (held open by another program) must not spin the extension host: give up after ~5 s
        if (i > 300) throw new Error(`${path.basename(lockDir)} 잠금을 풀지 못함`);
        if (age > 10000 || i > 200) { try { fs.rmdirSync(lockDir); continue; } catch (_) { /* someone else did, or it is held */ } }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try {
      const s = read();
      const r = fn(s);
      store.writeJson(file, s);
      return r;
    } finally { try { fs.rmdirSync(lockDir); } catch (_) { /* ignore */ } }
  }
  return { read, update };
}

function createSvnWatch({ vscode, service, refreshAll, log, onCommitted, stateFile }) {
  const cfg = () => vscode.workspace.getConfiguration('svnwt');
  const enabled = () => cfg().get('svnWatch', true) !== false;
  const serverMinutes = () => Math.max(0, Number(cfg().get('svnServerCheckMinutes', 10)) || 0);
  const shared = sharedState(stateFile || path.join(store.appHome(), 'svnwatch.json'));

  let roundQueued = false; // a background round is waiting or running (the next timer tick is dropped)
  let chain = Promise.resolve(); // rounds and the work an answer starts (svn update, rebase): one at a time
  let lastLocal = 0;
  let lastServer = 0;
  let bar = null;
  const timers = [];
  const wcDbSeen = new Map(); // wc root -> wc.db mtime at the last commit check

  const scopes = () => { try { return service.listScopes().map((s) => service.resolveScope(s.id)); } catch (_) { return []; } };
  const label = (s) => s.name || s.id;
  const scopeBusy = (scope) => {
    try { if (service._commitMarker(scope)) return true; } catch (_) { /* none */ }
    const l = store.lockInfo(path.join(scope.home, 'lock'));
    return !!(l && !l.stale);
  };
  /** Questions go to the window the user is in (no window state = a test, or VS Code too old to tell). */
  const focused = () => !vscode.window.state || vscode.window.state.focused !== false;
  const quiet = (msg) => vscode.window.setStatusBarMessage(msg, 5000);
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  /** A question (and what its answer starts) that nothing waits for. */
  const detached = (p) => { Promise.resolve(p).catch((e) => log(`svnWatch 질문: ${e && e.message}`)); };
  const stillActive = (id) => { try { return service.resolveTask(id).task.status === 'active'; } catch (_) { return false; } };
  const names = (l) => l.slice(0, 4).map((t) => `#${t.no} "${t.title}"`).join(', ') + (l.length > 4 ? ` 외 ${l.length - 4}개` : '');
  const reasons = (l) => [...new Set(l.map((t) => t.blocked))].join('/');

  // ---------------------------------------------------------------- rebase

  /** Rebase the given tasks one after another; a conflict is undone at once and reported (nothing left half done). */
  async function rebaseTasks(list, { later = [] } = {}) {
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
    const parts = [];
    if (done.length) parts.push(`$(check) 새 SVN 기준으로 rebase: ${done.map((t) => `#${t.no}`).join(', ')}`);
    if (later.length) parts.push(`나중에 rebase: ${later.map((t) => `#${t.no}`).join(', ')} (${reasons(later)})`);
    if (parts.length) quiet(parts.join(' · '));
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

  /** Rebase what is behind in these scopes now, without asking (the user approved an svn update). */
  async function rebaseBehind(ids) {
    const ready = [];
    const later = [];
    for (const id of ids) {
      let list = [];
      try { list = await service.tasksBehind(id); } catch (e) { log(`svnWatch rebase ${id}: ${e.message}`); continue; }
      for (const t of list) (t.blocked ? later : ready).push(t);
      try { const s = service.resolveScope(id); shared.update((st) => { st.base[id] = s.baseCommit; delete st.rebase[id]; }); } catch (_) { /* scope gone */ }
    }
    if (ready.length) await rebaseTasks(ready, { later });
    else if (later.length) quiet(`나중에 rebase: ${later.map((t) => `#${t.no}`).join(', ')} (${reasons(later)})`);
  }

  /**
   * The scopes in `wanted` ({ scope, fromRev }) with active tasks on an older base, each once per base unless
   * `always`: [{ scope, fromRev, ready, later }].
   */
  async function rebaseInfos(wanted, { always = false } = {}) {
    const out = [];
    for (const { scope, fromRev } of wanted) {
      let list;
      try { list = await service.tasksBehind(scope.id); } catch (e) { log(`svnWatch rebase ${scope.id}: ${e.message}`); continue; }
      if (!list.length) continue;
      const base = service.resolveScope(scope.id);
      out.push({ scope: base, fromRev, baseCommit: base.baseCommit, ready: list.filter((t) => !t.blocked), later: list.filter((t) => t.blocked) });
    }
    if (!out.length) return out;
    return shared.update((s) => out.filter((i) => {
      if (!always && s.base[i.scope.id] === i.baseCommit) return false;
      s.base[i.scope.id] = i.baseCommit;
      return true;
    }));
  }

  function rebaseMessage(infos) {
    const moved = (i) => (i.fromRev && i.fromRev !== i.scope.revision ? `r${i.fromRev} → r${i.scope.revision}` : `r${i.scope.revision}`);
    const ask = infos.filter((i) => i.ready.length);
    const later = infos.flatMap((i) => i.later);
    const left = later.length ? ` 제외: ${names(later)} (${reasons(later)})` : '';
    if (ask.length === 1) return `${label(ask[0].scope)}: SVN 기준 ${moved(ask[0])}. ${names(ask[0].ready)} 작업을 새 기준으로 rebase할까요?${left}`;
    return `SVN 기준 변경됨: ${ask.map((i) => `${label(i.scope)} ${moved(i)}`).join(', ')}. ${names(ask.flatMap((i) => i.ready))} 작업을 새 기준으로 rebase할까요?${left}`;
  }

  /** Ask once for all the scopes; on a yes rebase what is behind at that moment (the answer may come much later). */
  async function askRebase(infos) {
    const a = await vscode.window.showInformationMessage(rebaseMessage(infos), 'rebase', '나중에');
    if (a !== 'rebase') return false;
    return serial(async () => {
      const now = [];
      for (const i of infos) { try { now.push(...(await service.tasksBehind(i.scope.id)).filter((t) => !t.blocked)); } catch (e) { log(`svnWatch rebase ${i.scope.id}: ${e.message}`); } }
      if (!now.length) { quiet('$(check) rebase할 작업이 없습니다'); return false; }
      await rebaseTasks(now);
      return true;
    });
  }

  /** infos to a question (not waited for); blocked tasks only: one status line. Returns whether anything was said. */
  function sayRebase(infos) {
    if (!infos.length) return false;
    if (!infos.some((i) => i.ready.length)) {
      const later = infos.flatMap((i) => i.later);
      quiet(`SVN 기준 변경됨: ${names(later)} 나중에 rebase (${reasons(later)})`);
      return true;
    }
    detached(askRebase(infos));
    return true;
  }

  /** For commands (SVN 기준 다시 읽기): ask and wait for the answer and the rebase. */
  async function offerRebase(scope, fromRev, opts) {
    const infos = await rebaseInfos([{ scope, fromRev }], opts);
    if (!infos.length) return false;
    if (!infos.some((i) => i.ready.length)) { sayRebase(infos); return false; }
    return askRebase(infos);
  }

  // ---------------------------------------------------------------- working copy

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

  /** Working copy check of one scope: re-read the SVN base when the revision moved; the rebase question is left to flush. */
  async function checkLocal(scope, { verbose = false } = {}) {
    try { await checkLanded(scope, { verbose }); } catch (e) { log(`svnWatch 커밋 확인 ${scope.id}: ${e.message}`); }
    const r = await service.wcRevision(scope.id);
    if (!r.changed) return false;
    log(`svnWatch: ${scope.id} working copy r${r.base} → r${r.revision}, SVN 기준 다시 읽기`);
    await service.refreshScope(scope.id);
    refreshAll();
    shared.update((s) => {
      // updated by hand: what the server had up to this revision is in the working copy now
      const o = s.scopes[scope.id];
      if (o) {
        o.pending = (o.pending || []).filter((p) => p.revision > r.revision);
        if (!o.pending.length) delete s.scopes[scope.id];
      }
      if (!s.rebase[scope.id]) s.rebase[scope.id] = { from: r.base };
    });
    return true;
  }

  // ---------------------------------------------------------------- server

  /** One window checks the server per interval for all of them; "SVN 지금 확인" always does. */
  const claimServer = (verbose) => shared.update((s) => {
    if (!verbose && s.serverAt && Date.now() - s.serverAt < serverMinutes() * 60 * 1000 - 30 * 1000) return false;
    s.serverAt = Date.now();
    return true;
  });

  /** Server check of one scope: what is new is kept for all windows; whether to ask is flush's business. */
  async function checkServer(scope) {
    const r = await service.serverCommits(scope.id);
    const pending = r.pending.map(({ revision, author, msg }) => ({ revision, author, msg: String(msg || '').split(/\r?\n/)[0].slice(0, 200) }));
    shared.update((s) => {
      if (!pending.length) { delete s.scopes[scope.id]; return; }
      // asked stays: newer commits after a question only change the count
      s.scopes[scope.id] = { pending, asked: !!(s.scopes[scope.id] && s.scopes[scope.id].asked) };
    });
    return pending.length > 0;
  }

  /** Scopes with commits on the server that are not in the working copy, as the last check (of any window) saw them. */
  function pendingList() {
    let live;
    try { live = new Map(service.listScopes().map((s) => [s.id, s])); } catch (_) { return []; }
    const s = shared.read();
    return Object.keys(s.scopes).filter((id) => live.has(id) && (s.scopes[id].pending || []).length)
      .map((id) => ({ scope: live.get(id), pending: s.scopes[id].pending }));
  }

  const range = (p) => { const a = p[0].revision; const b = p[p.length - 1].revision; return a === b ? `r${a}` : `r${a}~r${b}`; };
  const commitLine = (p) => `r${p.revision} ${p.author}: ${p.msg}`;

  function updateMessage(list) {
    if (list.length === 1) {
      const { scope, pending } = list[0];
      const who = [...new Set(pending.map((p) => p.author).filter(Boolean))];
      return `${label(scope)}: SVN 서버에 새 커밋 ${pending.length}개가 있습니다 (${range(pending)}${who.length ? ` · ${who.slice(0, 3).join(', ')}${who.length > 3 ? ' 외' : ''}` : ''}). svn update할까요?`;
    }
    return `SVN 서버에 새 커밋: ${list.map((x) => `${label(x.scope)} ${x.pending.length}개`).join(', ')}. svn update할까요?`;
  }

  function updateDetail(list) {
    const lines = list.length === 1
      ? list[0].pending.slice(-5).map(commitLine)
      : list.flatMap((x) => [`${label(x.scope)}`, ...x.pending.slice(-3).map((p) => `  ${commitLine(p)}`)]);
    let active = false;
    try { active = list.some((x) => service.listTasks({ scope: x.scope.id }).some((t) => t.status === 'active')); } catch (_) { /* none */ }
    if (active) lines.push('', '진행 중인 작업은 update 후 새 기준으로 rebase합니다.');
    return lines.join('\n');
  }

  /** The scopes to update, all ticked. null = cancelled. */
  async function pickScopes(list) {
    const items = list.map((x) => ({
      label: label(x.scope), description: `새 커밋 ${x.pending.length}개`,
      detail: x.pending.slice(-2).reverse().map(commitLine).join(' · '), picked: true, id: x.scope.id,
    }));
    const r = await vscode.window.showQuickPick(items, { canPickMany: true, title: 'svn update', placeHolder: 'update할 scope. 진행 중인 작업은 update 후 rebase합니다' });
    return r ? r.map((i) => i.id) : null;
  }

  async function askUpdate(list, { verbose = false } = {}) {
    const buttons = list.length === 1 ? ['svn update', '나중에'] : ['모두 update', '고르기…', '나중에'];
    const a = await vscode.window.showInformationMessage(updateMessage(list), { detail: updateDetail(list) }, ...buttons);
    let ids = null;
    if (a === 'svn update' || a === '모두 update') ids = list.map((x) => x.scope.id);
    else if (a === '고르기…') ids = await pickScopes(list);
    if (ids && ids.length) return serial(() => runUpdates(ids));
    // "SVN 지금 확인" and not now: the tasks behind the base the working copy already has
    if (a === '나중에' && verbose) {
      return serial(async () => sayRebase(await rebaseInfos(list.map((x) => ({ scope: service.resolveScope(x.scope.id), fromRev: null })), { always: true })));
    }
    return false;
  }

  /**
   * svn update of these scope folders one after another, then the rebase of what is behind (the answer may come
   * long after the question: the state is read now).
   */
  async function runUpdates(ids) {
    const done = [];
    const busy = [];
    const conflicts = [];
    const updated = [];
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    try {
      for (const id of ids) {
        let scope;
        try { scope = service.resolveScope(id); } catch (_) { continue; } // removed meanwhile
        if (scopeBusy(scope)) {
          busy.push(label(scope));
          shared.update((s) => { if (s.scopes[id]) s.scopes[id].asked = false; }); // ask again once it is free
          continue;
        }
        item.text = `$(sync~spin) svn update ${label(scope)}…`;
        item.show();
        let res;
        try { res = await service.refreshScope(id, { svnUpdate: true }); } catch (e) { vscode.window.showErrorMessage(`svn update 실패 (${label(scope)}): ${e.message}`); continue; }
        log(res.svnUpdate || '');
        shared.update((s) => { delete s.scopes[id]; delete s.rebase[id]; });
        updated.push(id);
        done.push(`${label(scope)} r${res.revision}`);
        conflicts.push(...String(res.svnUpdate || '').split(/\r?\n/).filter((l) => /^\s*C\s/.test(l) || /^C/.test(l)));
      }
    } finally { item.dispose(); refreshAll(); render(); }
    if (busy.length) vscode.window.showWarningMessage(`${busy.join(', ')}: 커밋 준비 중이거나 다른 svnwt 작업 중이라 svn update하지 않았습니다. 끝나면 다시 묻습니다.`);
    if (conflicts.length) vscode.window.showWarningMessage(`svn update: 로컬 변경과 충돌 ${conflicts.length}개. TortoiseSVN에서 해결하세요.`, { detail: conflicts.slice(0, 10).join('\n') });
    else if (done.length) quiet(`$(check) svn update: ${done.join(', ')}`);
    if (updated.length) await rebaseBehind(updated);
    return updated.length > 0;
  }

  // ---------------------------------------------------------------- questions, status bar

  /**
   * Ask what is to be asked, in this window if the user is in it: svn update for scopes with new server commits
   * nobody was asked about yet (all such scopes in one question), rebase after base moves (one question).
   * verbose ("SVN 지금 확인"): asks again about everything. Returns whether anything was asked or said.
   */
  async function flush({ verbose = false } = {}) {
    if (!verbose && !focused()) return false;
    const live = new Map(scopes().map((s) => [s.id, s]));
    const upd = shared.update((s) => {
      if (live.size) for (const id of Object.keys(s.scopes)) if (!live.has(id)) delete s.scopes[id];
      const ids = Object.keys(s.scopes).filter((id) => live.has(id) && (s.scopes[id].pending || []).length);
      if (!ids.length || (!verbose && ids.every((id) => s.scopes[id].asked))) return null;
      for (const id of ids) s.scopes[id].asked = true;
      return ids.map((id) => ({ scope: live.get(id), pending: s.scopes[id].pending }));
    });
    const moved = shared.update((s) => { const m = s.rebase; s.rebase = {}; return m; });
    // a scope in the svn update question: its rebase comes with the answer
    const inUpd = new Set((upd || []).map((x) => x.scope.id));
    const wanted = (verbose ? [...live.keys()] : Object.keys(moved)).filter((id) => live.has(id) && !inUpd.has(id))
      .map((id) => ({ scope: live.get(id), fromRev: moved[id] ? moved[id].from : null }));
    let said = false;
    if (upd) { detached(askUpdate(upd, { verbose })); said = true; }
    if (wanted.length) said = sayRebase(await rebaseInfos(wanted, { always: verbose })) || said;
    render();
    return said;
  }

  function render() {
    if (!bar) return;
    const list = pendingList();
    const n = list.reduce((a, x) => a + x.pending.length, 0);
    if (!n) { bar.hide(); return; }
    bar.text = `$(cloud-download) SVN ${n}`;
    bar.tooltip = `SVN 서버의 새 커밋: ${list.map((x) => `${label(x.scope)} ${x.pending.length}개`).join(', ')}`;
    bar.show();
  }

  /** The status bar item and the task list row: choose scopes and update them (nothing known: check now). */
  async function updatePending() {
    const list = pendingList();
    if (!list.length) return checkNow();
    const ids = await pickScopes(list);
    if (!ids || !ids.length) return false;
    return serial(() => runUpdates(ids));
  }

  // ---------------------------------------------------------------- rounds

  /**
   * One round. verbose (the command "SVN 지금 확인"): checks the server whoever checked it last, asks again about
   * what was declined or left unanswered, and says when there is nothing.
   */
  function tick({ local = true, server = false, verbose = false } = {}) {
    if (!verbose) {
      if (roundQueued || !enabled()) return Promise.resolve();
      roundQueued = true;
    }
    return serial(async () => {
      const skipped = [];
      try {
        const doServer = server && claimServer(verbose);
        for (const scope of scopes()) {
          if (scopeBusy(scope)) { skipped.push(label(scope)); continue; }
          if (doServer) { try { await checkServer(scope); } catch (e) { log(`svnWatch 서버 ${scope.id}: ${e.message}`); if (verbose) vscode.window.showWarningMessage(`SVN 서버 확인 실패: ${e.message}`); } }
          if (local) { try { await checkLocal(service.resolveScope(scope.id), { verbose }); } catch (e) { log(`svnWatch ${scope.id}: ${e.message}`); } }
        }
      } finally { if (!verbose) roundQueued = false; }
      const said = await flush({ verbose });
      if (verbose && !said) {
        quiet(skipped.length ? `SVN 확인 건너뜀: ${skipped.join(', ')} (커밋 준비·로컬 반영 중)` : '$(check) SVN: 새 커밋 없음, 모든 작업이 최신 기준');
      }
    });
  }

  const checkNow = () => tick({ local: true, server: true, verbose: true });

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
    bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 48);
    bar.command = 'svnwt.svnUpdatePending';
    ctx.subscriptions.push(bar);
    render();
    // first round a little after start-up (activation already reads a lot), then every minute
    timers.push(setTimeout(() => { lastServer = 0; due(); }, 20 * 1000));
    timers.push(setInterval(due, 60 * 1000));
    // back from TortoiseSVN (update, commit): look again soon; a question another window's check left is asked here
    ctx.subscriptions.push(vscode.window.onDidChangeWindowState((w) => {
      if (!w.focused) return;
      setTimeout(() => {
        due(10 * 1000);
        if (enabled()) serial(() => flush()).catch((e) => log(`svnWatch: ${e.message}`));
      }, 1500);
    }));
    ctx.subscriptions.push({ dispose: () => timers.forEach((t) => { clearTimeout(t); clearInterval(t); }) });
  }

  const updateScopes = (ids) => serial(() => runUpdates(ids));

  return { start, tick, checkNow, offerRebase, updateScopes, updatePending, pendingList };
}

module.exports = { createSvnWatch, sharedState };
