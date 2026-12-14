'use strict';
/**
 * 자동 반영 in the window (src/core/live.js does the work): every active task's worktree is watched, and what an agent
 * changes there goes onto the SVN working copy about a second later. A task that collides with another task's files
 * (or the user's own local change) stays out with one notice; *전환* (also the *로컬에 반영* button) takes out the
 * task in the way and puts it in. Setting svnwt.localApply.live turns it off (every task goes back out).
 *
 * Cheap while nothing happens: the task list is read from the task files (no process) and git runs only for a task
 * whose worktree changed, or for every task once when the list or a status changes and when the window gets focus.
 */
const path = require('path');
const fs = require('fs');
const reads = require('../core/liveRead');

const SKIP_DIRS = new Set(['.git', '.vs', 'bin', 'obj', 'node_modules', 'packages', 'testresults']);

function createLiveUi({ vscode, service, live, refreshAll, log, output, withCancel, unlessStale, applyLegacy }) {
  const cfg = () => vscode.workspace.getConfiguration('svnwt');
  const enabled = () => cfg().get('localApply.live') !== false;
  const watchers = new Map(); // task id -> { dir, w }
  const dirty = new Map(); // scope id -> Set(task id) | null (every task)
  let timer = null;
  let running = null;
  let item = null;
  let lastSig = '';
  let lastFull = 0;
  let pumping = false;
  let toggling = null;

  const scopes = () => { try { return service.listScopes(); } catch (_) { return []; } };
  const activeTasks = () => scopes().flatMap((s) => {
    try { return service.listTasks({ scope: s.id }).filter((t) => t.status === 'active').map((t) => Object.assign({ scopeId: s.id }, t)); } catch (_) { return []; }
  });

  function mark(scopeId, taskId) {
    if (taskId === null) dirty.set(scopeId, null);
    else if (dirty.get(scopeId) !== null) { if (!dirty.has(scopeId)) dirty.set(scopeId, new Set()); dirty.get(scopeId).add(taskId); }
    clearTimeout(timer);
    timer = setTimeout(flush, 1200);
  }

  /** Watchers for the active tasks' worktrees; a change of the list or of a status syncs the scope whole. */
  function follow() {
    if (!enabled()) { for (const [id, x] of watchers) { x.w.close(); watchers.delete(id); reads.watched(id, false); } return; }
    const tasks = activeTasks();
    const sig = tasks.map((t) => `${t.id}:${t.status}:${t.workPath}`).sort().join('|');
    const want = new Map(tasks.map((t) => [t.id, t]));
    for (const [id, x] of watchers) if (!want.has(id) || want.get(id).workPath !== x.dir) { x.w.close(); watchers.delete(id); reads.watched(id, false); }
    for (const t of tasks) {
      if (watchers.has(t.id) || !t.workPath || !fs.existsSync(t.workPath)) continue;
      try {
        const w = fs.watch(t.workPath, { recursive: true, persistent: false }, (_ev, name) => {
          const segs = String(name || '').toLowerCase().split(/[\\/]/);
          // what was read of this worktree is old now (git is asked again by the next sync, src/core/liveRead.js);
          // git's own files tell through the index / HEAD, build outputs start no sync but count as a change
          if (!name || segs[0] !== '.git') reads.touched(t.id);
          if (name && segs.slice(0, -1).some((x) => SKIP_DIRS.has(x))) return;
          if (name && SKIP_DIRS.has(segs[0])) return;
          mark(t.scopeId, t.id);
        });
        w.on('error', () => { w.close(); watchers.delete(t.id); reads.watched(t.id, false); });
        watchers.set(t.id, { dir: t.workPath, w });
        reads.watched(t.id, true); // from here on a change in the worktree is seen: an unchanged one is not read with git again
      } catch (e) { log(`자동 반영: worktree 감시 실패 #${t.no}: ${e.message}`); }
    }
    // the list or a status changed (task created, committed, archived, rebased onto a new base…): every scope whole
    // also when a 로컬 반영 / 커밋 준비 ends: the edits made meanwhile were not synced (paused)
    const scopeSig = sig + '|' + scopes().map((s) => {
      try { const sc = service.resolveScope(s.id); return `${s.id}:${sc.baseCommit || ''}:${service._commitMarker(sc) ? 'busy' : ''}`; } catch (_) { return s.id; }
    }).join(',');
    if (scopeSig !== lastSig) { lastSig = scopeSig; for (const s of scopes()) mark(s.id, null); }
  }

  async function flush() {
    timer = null;
    if (running) { await running.catch(() => {}); if (timer) return; } // a later flush is already set
    if (!enabled() || !dirty.size) return;
    const jobs = [...dirty.entries()];
    dirty.clear();
    running = (async () => {
      for (const [scopeId, ids] of jobs) {
        let r;
        try { r = await live.sync(scopeId, { tasks: ids ? [...ids] : null }); } catch (e) { log(`자동 반영 (${scopeId}): ${e.message}`); continue; }
        if (r.changed) { log(`자동 반영 (${scopeId}): ${r.live.map((x) => `#${x.no}`).join(' ') || '없음'}${r.out.length ? `, 반영 안 함 ${r.out.map((x) => `#${x.no}`).join(' ')}` : ''}`); refreshAll(); }
        for (const n of r.notify) tell(n).catch((e) => log(`자동 반영 알림: ${e.message}`));
      }
      update();
    })();
    try { await running; } finally { running = null; }
  }

  const fileList = (files) => (files.length <= 3 ? files : [...files.slice(0, 3), `외 ${files.length - 3}개`]).map((f) => f.split('/').pop()).join(', ');

  /** One notice per collision: which task (or the local change) is in the way, and the switch. */
  async function tell(n) {
    const local = n.with.some((x) => x.local);
    const others = n.with.filter((x) => !x.local).map((x) => `#${x.no}`);
    const why = others.length ? `${others.join(', ')} 작업${local ? ', 로컬 변경' : ''}과 같은 파일을 변경해` : '로컬 변경과 겹쳐';
    const a = await unlessStale(vscode.window.showWarningMessage(`#${n.no}: ${why} 로컬에 반영하지 않았습니다 (${fileList(n.files)}).`, local ? '로컬에 반영…' : '전환', '리뷰 열기'),
      (x) => { if (x === '리뷰 열기') return null; const st = live.taskState(n.task); return st && st.state === 'out' ? null : `#${n.no}: 이미 로컬에 반영돼 있습니다.`; });
    if (a === '리뷰 열기') return vscode.commands.executeCommand('svnwt.openReview', n.task);
    if (a === '전환') return switchTo(service.resolveTask(n.task).task);
    if (a === '로컬에 반영…') return applyLegacy(service.resolveTask(n.task).task);
    return undefined;
  }

  /**
   * *로컬에 반영* of a task while 자동 반영 is on: already in → say so; else switch to it (also when the user reverted
   * files of it in the working copy: they are put again). true: handled here,
   * false: use the 로컬 반영 that sets local changes aside (a local change of the user is in the way, or a 로컬 반영 /
   * 커밋 준비 holds the working copy).
   */
  async function applyFirst(t) {
    if (!enabled()) return false;
    if (service.pendingCommits().some((m) => { try { return service.resolveTask(m.task).task.scopeId === t.scopeId; } catch (_) { return false; } })) return false;
    let st = live.taskState(t.id);
    if (st && st.state === 'live') {
      await syncNow(t.scopeId, [t.id], { deep: true }); // also sees what was reverted in the working copy since
      st = live.taskState(t.id);
    }
    if (st && st.state === 'live' && !st.held) {
      const a = await vscode.window.showInformationMessage(`#${t.no} 로컬에 반영돼 있습니다 (자동 반영).`, '빌드', '로컬에서 빼기');
      if (a === '빌드') return build(t.scopeId).then(() => true);
      if (a === '로컬에서 빼기') return takeBack(t).then(() => true);
      return true;
    }
    return switchTo(t);
  }

  async function switchTo(t) {
    let r;
    try { r = await live.switchTo(t.id); } catch (e) { vscode.window.showWarningMessage(`#${t.no}: ${e.message}`); return true; }
    refreshAll();
    update();
    if (r.paused) return false;
    if (!r.ok) {
      if (r.blockedBy && r.blockedBy.with.includes('local')) return applyLegacy(t).then(() => true);
      vscode.window.showWarningMessage(`#${t.no} 로컬에 반영하지 못했습니다.`);
      return true;
    }
    const out = r.out.filter((x) => x.by === 'switched' && x.with.includes(t.id));
    const msg = `#${t.no} 로컬에 반영했습니다${out.length ? `. ${out.map((x) => `#${x.no}`).join(', ')} 작업은 같은 파일을 변경해 뺐습니다` : ''}.`;
    unlessStale(vscode.window.showInformationMessage(msg, '빌드'), () => null).then((a) => { if (a === '빌드') build(t.scopeId); });
    return true;
  }

  async function takeBack(t) {
    const r = await live.takeBack(t.id);
    refreshAll();
    update();
    if (r.stash) {
      vscode.window.showWarningMessage(`#${t.no} 로컬에서 뺐습니다. working copy에서 고친 작업 파일은 보관본에 있습니다.`, '보관본 보기')
        .then((a) => { if (a) vscode.commands.executeCommand('svnwt.saved.show', t.scopeId, `stash/${path.basename(r.stash)}`); });
    } else vscode.window.setStatusBarMessage(`#${t.no} 로컬에서 뺐습니다`, 5000);
  }

  async function build(scopeId) {
    const sc = service.resolveScope(scopeId);
    if (sc.localBuild === '') service.setLocalBuild(sc.id, null); // asked to build: detect again
    let shown = false;
    const onOutput = (line) => {
      if (!shown) { shown = true; output.appendLine(`── 자동 반영 빌드${sc.localBuild ? `: ${sc.localBuild}` : ''}`); output.show(true); }
      output.appendLine(`  │ ${line}`);
    };
    const b = await withCancel('빌드 중…', (token) => service.runLocalBuild(sc.id, { token, onOutput }));
    const a = await (b.ok ? vscode.window.showInformationMessage(`빌드 성공 (${(b.ms / 1000).toFixed(0)}초)`)
      : vscode.window.showWarningMessage(b.missing ? `빌드 못 함: ${b.missing}` : `빌드 실패 (exit ${b.code})`, ...(b.logFile ? ['빌드 로그'] : [])));
    if (a === '빌드 로그') vscode.commands.executeCommand('vscode.open', vscode.Uri.file(b.logFile));
  }

  async function syncNow(scopeId, ids = null, { deep = false } = {}) {
    try { const r = await live.sync(scopeId, { tasks: ids, deep }); if (r.changed) { refreshAll(); update(); } } catch (e) { log(`자동 반영 (${scopeId}): ${e.message}`); }
  }

  /**
   * Live files that are not what was written any more (svn revert in TortoiseSVN, an edit): their tasks are synced,
   * once per difference. Polled while the window has focus: no process, a file is read only when it changed.
   */
  const offSeen = new Map(); // task id -> what differed last time
  function checkWc() {
    if (!enabled() || running) return;
    const now = new Set();
    for (const s of scopes()) {
      let off = [];
      try { off = live.offInWc(s.id); } catch (e) { log(`자동 반영 (${s.id}): ${e.message}`); }
      for (const x of off) {
        now.add(x.id);
        if (offSeen.get(x.id) === x.sig) continue;
        offSeen.set(x.id, x.sig);
        mark(s.id, x.id);
      }
    }
    for (const id of offSeen.keys()) if (!now.has(id)) offSeen.delete(id);
  }

  function states() {
    return scopes().map((s) => { try { return live.state(s.id); } catch (_) { return null; } }).filter(Boolean);
  }

  function update() {
    const list = enabled() ? states() : [];
    const on = list.flatMap((x) => x.live);
    const out = list.flatMap((x) => x.out.filter((o) => o.by !== 'user'));
    if (!on.length && !out.length) { if (item) item.hide(); return; }
    if (!item) item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    item.text = `$(sync) ${on.map((x) => `#${x.no}`).join(' ') || '없음'}${out.length ? ` · $(warning) ${out.map((x) => `#${x.no}`).join(' ')}` : ''}`;
    item.tooltip = [
      on.length ? `로컬 반영됨: ${on.map((x) => `#${x.no} ${x.title}`).join(', ')}` : '',
      ...out.map((o) => `#${o.no} 충돌: ${o.with.map((w) => (w === 'local' ? '로컬 변경' : `#${(on.find((x) => x.id === w) || {}).no || '?'}`)).join(', ')}`),
      '자동 반영 메뉴',
    ].filter(Boolean).join('\n');
    item.command = 'svnwt.liveMenu';
    item.show();
  }

  async function menu() {
    const list = states();
    const items = [];
    for (const x of list) {
      for (const t of x.live) items.push({ label: `$(sync) #${t.no} ${t.title}`, description: `로컬 반영됨 · 파일 ${t.files}개${t.held ? ` · 되돌린 파일 ${t.held}개` : ''}`, t, v: 'live', scopeId: x.scope });
      for (const o of x.out) {
        const why = o.by === 'user' ? '제외됨' : `충돌: ${o.with.map((w) => (w === 'local' ? '로컬 변경' : `#${(x.live.find((y) => y.id === w) || {}).no || '?'}`)).join(', ')}`;
        items.push({ label: `$(circle-slash) #${o.no} ${o.title}`, description: why, t: o, v: 'out', scopeId: x.scope });
      }
    }
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    for (const x of list) items.push({ label: '$(tools) 빌드', description: list.length > 1 ? x.scope : '', v: 'build', scopeId: x.scope });
    items.push({ label: '$(circle-slash) 자동 반영 끄기', v: 'off' });
    const p = await vscode.window.showQuickPick(items, { title: '자동 반영' });
    if (!p) return undefined;
    if (p.v === 'build') return build(p.scopeId);
    if (p.v === 'off') return cfg().update('localApply.live', false, vscode.ConfigurationTarget.Global);
    const t = service.resolveTask(p.t.id).task;
    const acts = p.v === 'live' ? [...(p.t.held ? ['로컬에 반영'] : []), '로컬에서 빼기', '리뷰 열기'] : ['로컬에 반영', '리뷰 열기'];
    const a = await vscode.window.showQuickPick(acts, { title: `#${t.no} ${t.title}` });
    if (a === '로컬에서 빼기') return takeBack(t);
    if (a === '로컬에 반영') return switchTo(t);
    if (a === '리뷰 열기') return vscode.commands.executeCommand('svnwt.openReview', t.id);
    return undefined;
  }

  /** svnwt.localApply.live turned off: every task goes back out; on: in again. */
  async function onToggle() {
    if (enabled()) { lastSig = ''; follow(); return; }
    follow();
    for (const s of scopes()) {
      try { const r = await live.clear(s.id); if (r.cleared) log(`자동 반영 끔 (${s.id}): 작업 ${r.cleared}개를 로컬에서 뺌`); } catch (e) { log(`자동 반영 끄기 (${s.id}): ${e.message}`); }
    }
    refreshAll();
    update();
  }

  /**
   * What agents ask for through the MCP server (src/core/live.js, live-control.json): this window keeps its setting
   * there for the server to read, turns 자동 반영 on / off for it, and asks the user before a switch the user did not
   * tell the agent to make (예 / 아니요 / 항상, the setting of the agents' 로컬 반영 requests).
   */
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      await live.setEnabled(enabled());
      const front = !vscode.window.state || vscode.window.state.focused !== false;
      const it = await live.claimRequest({ minAgeMs: front ? 0 : 6000 });
      if (!it) return;
      // not awaited: a question the user leaves open must not hold the next request
      (it.kind === 'set' ? setByAgent(it) : applyByAgent(it))
        .catch((e) => { log(`자동 반영 요청 ${it.id}: ${e.message}`); return live.finishRequest(it.id, { status: 'failed', reason: e.message }); })
        .catch(() => {});
    } finally { pumping = false; }
  }

  async function setByAgent(it) {
    if (enabled() !== it.on) {
      const c = cfg();
      const T = vscode.ConfigurationTarget;
      const ins = c.inspect ? c.inspect('localApply.live') : null;
      await c.update('localApply.live', it.on, ins && ins.workspaceValue !== undefined && T.Workspace !== undefined ? T.Workspace : T.Global);
      for (let i = 0; i < 30 && enabled() !== it.on; i++) await new Promise((r) => setTimeout(r, 100));
      if (toggling) await toggling; // off: every task is out before the agent hears "done"
    }
    if (enabled() !== it.on) { await live.finishRequest(it.id, { status: 'failed', reason: '설정 svnwt.localApply.live 값이 바뀌지 않았습니다 (폴더 설정에 값이 있음).' }); return; }
    await live.setEnabled(it.on);
    refreshAll();
    update();
    vscode.window.setStatusBarMessage(`에이전트 요청으로 자동 반영을 ${it.on ? '켰습니다' : '껐습니다'}`, 8000);
    await live.finishRequest(it.id, { status: 'done' });
  }

  async function applyByAgent(it) {
    const t = service.resolveTask(it.task).task;
    const mode = cfg().get('localApply.agentRequests') || 'ask';
    let a = mode === 'always' ? '예' : mode === 'never' ? '아니요' : null;
    if (!a) {
      const others = (it.with || []).filter((x) => !x.local).map((x) => `#${x.no}`);
      a = await vscode.window.showInformationMessage(others.length
        ? `에이전트가 #${t.no} "${t.title}" 작업을 로컬에 반영하려고 합니다. 같은 파일을 변경한 ${others.join(', ')} 작업은 로컬에서 뺍니다. 반영할까요?`
        : `에이전트가 로컬에서 뺀 #${t.no} "${t.title}" 작업을 다시 반영하려고 합니다. 반영할까요?`, '예', '아니요', '항상');
      // answered late (from the notification center): the request was dropped or taken up again meanwhile
      let cur = null;
      try { cur = live.requestItem(it.id); } catch (_) { /* gone */ }
      if (!cur || cur.status !== 'asking' || cur.pid !== process.pid) return;
    }
    if (a === '항상') {
      await cfg().update('localApply.agentRequests', 'always', vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage('앞으로 에이전트의 로컬 반영 요청은 묻지 않고 반영합니다 (svnwt.localApply.agentRequests 설정)', 8000);
    }
    if (a !== '예' && a !== '항상') { await live.finishRequest(it.id, { status: 'rejected', reason: a === '아니요' ? '사용자가 거절했습니다.' : '사용자가 답하지 않고 닫았습니다.' }); return; }
    const wasOut = new Set(live.state(t.scopeId).out.map((x) => x.id));
    const r = await live.switchTo(t.id);
    refreshAll();
    update();
    if (!r.ok) {
      const reason = r.paused ? '로컬 반영 또는 커밋 준비 중입니다.' : r.blockedBy && r.blockedBy.with.includes('local') ? '로컬 변경과 같은 파일을 변경합니다.' : '로컬에 반영하지 못했습니다.';
      await live.finishRequest(it.id, { status: 'failed', reason });
      return;
    }
    const out = r.out.filter((x) => x.by === 'switched' && x.with.includes(t.id) && !wasOut.has(x.id));
    vscode.window.setStatusBarMessage(`#${t.no} 로컬에 반영했습니다${out.length ? ` (${out.map((x) => `#${x.no}`).join(', ')} 뺌)` : ''}`, 8000);
    await live.finishRequest(it.id, { status: 'done', liveFiles: (r.live.find((x) => x.id === t.id) || {}).files || 0, tookOut: out.map((x) => ({ id: x.id, no: x.no, title: x.title })) });
  }

  function tick() {
    try { follow(); update(); if (!vscode.window.state || vscode.window.state.focused !== false) checkWc(); } catch (e) { log(`자동 반영: ${e.message}`); }
    pump().catch((e) => log(`자동 반영 요청: ${e.message}`));
  }

  function start(ctx) {
    ctx.subscriptions.push(vscode.commands.registerCommand('svnwt.liveMenu', () => menu()));
    ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('svnwt.localApply.live')) toggling = onToggle().catch((err) => log(`자동 반영 설정: ${err.message}`));
    }));
    ctx.subscriptions.push(vscode.window.onDidChangeWindowState((w) => {
      if (!w.focused || !enabled()) return;
      checkWc(); // reverted in TortoiseSVN meanwhile: 로컬에 반영 is offered again at once
      if (Date.now() - lastFull < 30000) return;
      lastFull = Date.now();
      for (const s of scopes()) mark(s.id, null);
    }));
    // a save in a worktree from this window (diff editor): at once, not only through the watcher
    ctx.subscriptions.push(vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!enabled() || doc.uri.scheme !== 'file') return;
      try { const f = service.findByPath(doc.uri.fsPath); if (f.location === 'worktree') { reads.touched(f.task.id); mark(f.scope.id, f.task.id); } } catch (_) { /* not ours */ }
    }));
    const iv = setInterval(tick, 4000);
    ctx.subscriptions.push({ dispose: () => { clearInterval(iv); clearTimeout(timer); for (const [id, x] of watchers) { x.w.close(); reads.watched(id, false); } watchers.clear(); if (item) item.dispose(); } });
    tick();
  }

  return { start, tick, applyFirst, switchTo, takeBack, build, menu, enabled };
}

module.exports = { createLiveUi };
