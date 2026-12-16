'use strict';
/**
 * 자동 반영 in the window (src/core/live.js does the work): every active task's worktree is watched, and what an agent
 * changes there goes onto the SVN working copy about a second later. A file another task has there (or the user
 * changed locally) waits, with one notice, and the rest of the task goes in. Who has which file, picking a task for
 * a contested file, one task alone, taking a task out: the 로컬 반영 screen (src/ext/livePanel.js), which the status
 * bar item, the notice, the task row, the review and *로컬에 반영* all open. Setting svnwt.localApply.live turns it
 * off (every task goes back out).
 *
 * Cheap while nothing happens: the task list is read from the task files (no process) and git runs only for a task
 * whose worktree changed, or for every task once when the list or a status changes and when the window gets focus.
 */
const path = require('path');
const fs = require('fs');
const reads = require('../core/liveRead');
const { createLiveBoard } = require('./livePanel');

const SKIP_DIRS = new Set(['.git', '.vs', 'bin', 'obj', 'node_modules', 'packages', 'testresults']);

function createLiveUi({ vscode, service, live: core, refreshAll, log, output, withCancel, unlessStale, openTaskFile = null, sessionTask = null, onCommitted = null }) {
  const cfg = () => vscode.workspace.getConfiguration('svnwt');
  // whatever syncs may find a task committed (its changelist committed in TortoiseSVN): told once, by the window that saw it
  const told = (r) => { for (const c of core.takeCommitted()) { log(`자동 반영: #${c.no} SVN 커밋 확인`); if (onCommitted) onCommitted(c); } return r; };
  const live = Object.assign({}, core);
  for (const k of ['sync', 'pick', 'pickLocal', 'win', 'setSolo', 'putBack', 'takeBack', 'switchTo', 'prepare', 'clear']) live[k] = async (...a) => told(await core[k](...a));
  const enabled = () => cfg().get('localApply.live') !== false;
  const watchers = new Map(); // task id -> { dir, w }
  const dirty = new Map(); // scope id -> Set(task id) | null (every task)
  let timer = null;
  let running = null;
  let item = null;
  let lastSig = '';
  let lastFull = 0;
  let pumping = false;
  let syncing = 0;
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
        syncing++;
        try { r = await live.sync(scopeId, { tasks: ids ? [...ids] : null }); } catch (e) { log(`자동 반영 (${scopeId}): ${e.message}`); continue; } finally { syncing--; }
        if (r.changed || r.prepared.length || r.unprepared.length) { log(`자동 반영 (${scopeId}): ${r.live.map((x) => `#${x.no}${x.wait ? ` (대기 ${x.wait})` : ''}`).join(' ') || '없음'}${r.out.length ? `, 뺌 ${r.out.map((x) => `#${x.no}`).join(' ')}` : ''}`); refreshAll(); }
        sawWc(scopeId);
        notice(r.notify);
      }
      update();
    })();
    try { await running; } finally { running = null; }
  }

  const fileList = (files) => (files.length <= 3 ? files : [...files.slice(0, 3), `외 ${files.length - 3}개`]).map((f) => f.split('/').pop()).join(', ');

  const base = (rel) => String(rel).split('/').pop();
  const taskOf = (id) => service.resolveTask(id).task;
  const after = () => { refreshAll(); update(); };

  /**
   * Collisions are told one notice at a time: while one is on screen (or waits in the notification center) the next
   * ones are kept, and shown as one notice when it goes. Many tasks colliding at once do not stack up notices; the
   * status bar item counts the files meanwhile.
   */
  const kept = [];
  let telling = false;
  function notice(list) {
    kept.push(...list);
    if (telling || !kept.length) return;
    // what was picked or went away while it waited is not news any more
    const batch = kept.splice(0).filter((n) => { try { const st = live.taskState(n.task); return st && st.state === 'live' && n.files.some((f) => st.waiting[f] !== undefined); } catch (_) { return false; } });
    if (!batch.length) return;
    telling = true;
    (batch.length === 1 ? tell(batch[0]) : tellMany(batch)).catch((e) => log(`자동 반영 알림: ${e.message}`)).then(() => { telling = false; notice([]); });
  }

  async function tellMany(list) {
    const nos = [...new Set(list.map((n) => n.no))].sort((a, b) => a - b).map((no) => `#${no}`);
    const files = new Set(list.flatMap((n) => n.files));
    const a = await vscode.window.showWarningMessage(`작업 ${nos.length}개(${nos.join(', ')}): 겹치는 파일 ${files.size}개는 반영하지 않았습니다.`, '로컬 반영 보기');
    if (!a) return;
    const of = [...new Set(list.map((n) => { try { return taskOf(n.task).scopeId; } catch (_) { return null; } }).filter(Boolean))];
    showBoard(of.length === 1 ? { scope: of[0] } : {});
  }

  /** One collision: the files that wait and who has them; the rest of the task is in. */
  async function tell(n) {
    const local = n.with.some((x) => x.local);
    const others = n.with.filter((x) => !x.local).map((x) => `#${x.no}`);
    const who = [others.length ? `${others.join(', ')} 작업` : '', local ? '로컬 변경' : ''].filter(Boolean).join(', ');
    const take = `#${n.no} 파일로 반영`;
    // replacing the user's own local change is picked on the screen, file by file
    const a = await unlessStale(vscode.window.showWarningMessage(`#${n.no}: ${who}과 겹치는 파일 ${n.files.length}개는 반영하지 않았습니다 (${fileList(n.files)}).`, ...(local ? [] : [take]), '로컬 반영 보기'),
      (x) => { if (x !== take) return null; const st = live.taskState(n.task); return st && st.state === 'live' && st.wait ? null : `#${n.no}: 겹치는 파일이 없습니다.`; });
    if (a === '로컬 반영 보기') return showBoard({ task: n.task });
    if (a === take) { const text = await act.win(n.task); vscode.window.setStatusBarMessage(text, 6000); board.refresh(); }
    return undefined;
  }

  /**
   * *로컬에 반영* of a task while 자동 반영 is on (the buttons are gone from its row and review; a chat command or the
   * command palette still comes here): a task the user took out is put back, and the 로컬 반영 screen opens on it.
   * true: handled here, false: a 로컬 반영 / 커밋 준비 holds the working copy (the 로컬 반영 that sets local changes
   * aside goes on).
   */
  async function applyFirst(t) {
    if (!enabled()) return false;
    if (service.pendingCommits().some((m) => { try { return service.resolveTask(m.task).task.scopeId === t.scopeId; } catch (_) { return false; } })) return false;
    try {
      await syncNow(t.scopeId, [t.id], { deep: true }); // also sees what was reverted in the working copy since
      const st = live.taskState(t.id);
      // taken out, or files of it reverted in the working copy: asked for now
      if (st && (st.state === 'out' ? st.by === 'user' : st.held)) { const r = await live.putBack(t.id); if (r.paused) return false; }
    } catch (e) { vscode.window.showWarningMessage(`#${t.no}: ${e.message}`); return true; }
    after();
    showBoard({ task: t.id });
    return true;
  }

  /** What the 로컬 반영 screen does; each returns the line the screen shows under the table. */
  const act = {
    async pick(id, rel) {
      const t = taskOf(id);
      await live.pick(id, rel);
      after();
      const f = live.board(t.scopeId).files.find((x) => x.rel.toLowerCase() === String(rel).toLowerCase());
      const got = f && ['in', 'edited'].includes(f.cells[id]);
      if (!got) return `${base(rel)}: #${t.no} 작업으로 반영하지 못했습니다.`;
      return `${base(rel)}: #${t.no} 작업으로 반영했습니다${f.local === 'saved' ? '. 내 변경은 보관본에 있습니다' : ''}.`;
    },
    async pickLocal(scopeId, rel) {
      const r = await live.pickLocal(scopeId, rel);
      after();
      mark(scopeId, null);
      return r.restored ? `${base(rel)}: 내 변경으로 되돌렸습니다.` : `${base(rel)}: 파일이 그 사이 변경돼 되돌리지 않았습니다. 내 변경은 보관본에 있습니다.`;
    },
    async win(id) {
      const t = taskOf(id);
      await live.win(id);
      after();
      const st = live.taskState(id);
      const left = st && st.state === 'live' ? st.wait + st.held : 0;
      return left ? `#${t.no}: 로컬 변경과 겹치는 파일 ${left}개는 그대로 두었습니다.` : `#${t.no}: 겹치는 파일을 모두 이 작업으로 반영했습니다.`;
    },
    async solo(id) {
      const t = taskOf(id);
      await live.setSolo(id);
      after();
      return null; // the screen says it above the table, with 모두 반영
    },
    async soloOff(scopeId) {
      await live.setSolo(null, scopeId);
      after();
      return '모든 작업을 다시 반영했습니다.';
    },
    async takeBack(id) { const t = taskOf(id); await takeBack(t); return `#${t.no} 로컬에서 뺐습니다.`; },
    async putBack(id) {
      const t = taskOf(id);
      await live.putBack(id);
      after();
      return `#${t.no} 다시 반영했습니다.`;
    },
    build: (scopeId) => build(scopeId),
    setEnabled: (on) => cfg().update('localApply.live', !!on, vscode.ConfigurationTarget.Global),
    openFile: (scopeId, rel) => vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(service.resolveScope(scopeId).svnPath, ...String(rel).split('/')))),
    async openDiff(id, rel) {
      if (openTaskFile && await openTaskFile(id, rel)) return;
      await act.openFile(taskOf(id).scopeId, rel); // not committed in the worktree yet: no diff to show
    },
  };
  const board = createLiveBoard({ vscode, service, live, act, enabled, log });
  /**
   * The screen on one scope: the task's, else the given one. Neither (`{}`): every scope.
   */
  function showBoard({ task = null, scope = null } = {}) {
    let of = scope;
    if (task) { try { of = taskOf(task).scopeId; } catch (_) { task = null; } }
    return board.show({ scope: of || null, task });
  }

  /**
   * What 로컬 반영 보기 was run on: a task (its row, the review, the session of the Agents window), a scope row, the
   * file in the editor, the one scope there is. None of them: every scope.
   */
  function targetOf(arg) {
    if (typeof arg === 'string') return { task: arg };
    if (arg && arg.task && arg.task.id) return { task: arg.task.id };
    if (arg && arg.scope && arg.scope.id) return { scope: arg.scope.id };
    const st = sessionTask ? sessionTask() : null;
    if (st) return { task: st.id };
    const ed = vscode.window.activeTextEditor;
    if (ed && ed.document.uri.scheme === 'file') {
      try { const hit = service.findByPath(ed.document.uri.fsPath); if (hit.task) return { task: hit.task.id }; if (hit.scope) return { scope: hit.scope.id }; } catch (_) { /* not ours */ }
    }
    const list = scopes();
    return list.length === 1 ? { scope: list[0].id } : {};
  }

  async function takeBack(t) {
    const r = await live.takeBack(t.id);
    after();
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
    try { const r = await live.sync(scopeId, { tasks: ids, deep }); if (r.changed || r.prepared.length || r.unprepared.length) { refreshAll(); update(); } } catch (e) { log(`자동 반영 (${scopeId}): ${e.message}`); }
  }

  /**
   * svn wrote to a working copy that has live tasks (a commit or an update in TortoiseSVN): the scope is synced whole,
   * which is where a committed task is found. One stat of wc.db per scope; what a sync itself wrote is not news.
   */
  const wcSeen = new Map(); // scope id -> wc.db stamp
  // with the revision svnwt read last: when the SVN base moves (svn update), which task is behind it is read again
  const stampOf = (scopeId) => { try { const sc = service.resolveScope(scopeId); return `${core.wcStamp(sc)}|${sc.revision}`; } catch (_) { return null; } };
  function sawWc(scopeId) { wcSeen.set(scopeId, stampOf(scopeId)); }
  function checkSvn() {
    told(); // also what another window's or the agent's sync found
    if (!enabled() || running) return;
    for (const st of states()) {
      const now = stampOf(st.scope);
      const was = wcSeen.get(st.scope);
      wcSeen.set(st.scope, now);
      if (was !== undefined && was !== now && st.live.length) mark(st.scope, null);
    }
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

  /** The status bar item (who is on the working copy, how many files wait) and the open screen. Opens the screen. */
  function update() {
    if (!syncing) board.refresh(); // not halfway through a sync: files are out or in before the record says so
    const list = enabled() ? states() : [];
    const on = list.flatMap((x) => x.live);
    const out = list.flatMap((x) => x.out);
    const wait = on.reduce((n, x) => n + x.wait + x.held, 0);
    if (!on.length && !out.length) { if (item) item.hide(); return; }
    if (!item) item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    const solo = list.some((x) => x.solo);
    const nos = on.map((x) => `#${x.no}`);
    item.text = `${solo ? '$(target)' : '$(sync)'} ${(nos.length > 5 ? [...nos.slice(0, 4), `외 ${nos.length - 4}`] : nos).join(' ') || '없음'}${wait ? ` · $(warning) ${wait}` : ''}`;
    item.tooltip = [
      on.length ? `로컬 반영됨: ${on.map((x) => `#${x.no} ${x.title}`).join(', ')}` : '',
      on.some((x) => x.prepared) ? `커밋 준비됨: ${on.filter((x) => x.prepared).map((x) => `#${x.no}`).join(', ')}` : '',
      solo ? '한 작업만 반영 중' : '',
      wait ? `반영하지 않은 파일 ${wait}개` : '',
      out.length ? `로컬에서 뺌: ${out.map((x) => `#${x.no}`).join(', ')}` : '',
      '로컬 반영 보기',
    ].filter(Boolean).join('\n');
    // tasks of one scope: that scope's screen
    const of = list.filter((x) => x.live.length || x.out.length).map((x) => x.scope);
    item.command = of.length === 1 && of[0] ? { command: 'svnwt.liveBoard', title: '로컬 반영 보기', arguments: [{ scope: { id: of[0] } }] } : 'svnwt.liveBoardAll';
    item.show();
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
   * tell the agent to make (예 / 아니요 / 항상, the setting of the agents' 로컬 반영 requests). A switch that replaces
   * the user's own local changes is asked about every time (예 / 아니요), whatever that setting or the agent says.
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
    const mine = it.localFiles || []; // files the user changed locally: never replaced without a yes
    let a = mode === 'never' ? '아니요' : mode === 'always' && !mine.length ? '예' : null;
    if (!a) {
      const others = (it.with || []).filter((x) => !x.local).map((x) => `#${x.no}`);
      const what = `에이전트가 #${t.no} "${t.title}" 작업을 로컬에 반영하려고 합니다.`;
      const theirs = (it.files || []).filter((f) => !mine.includes(f));
      const parts = [...(theirs.length ? [`${others.join(', ')} 작업과 겹치는 파일 ${theirs.length}개`] : []), `내 로컬 변경과 겹치는 파일 ${mine.length}개`];
      a = mine.length ? await vscode.window.showInformationMessage(`${what} ${parts.join(', ')}를 이 작업으로 반영합니다 (${fileList(it.files || [])}). 내 변경은 보관본에 둡니다. 반영할까요?`, '예', '아니요')
        : await vscode.window.showInformationMessage(it.solo ? `${what} 지금은 ${others.join(', ')} 작업만 반영 중입니다. 모든 작업을 다시 반영할까요?`
          : others.length ? `${what} ${others.join(', ')} 작업과 겹치는 파일 ${(it.files || []).length}개를 이 작업으로 반영합니다 (${fileList(it.files || [])}). 반영할까요?`
            : it.why === 'excluded' && (it.files || []).length ? `${what} SVN에서 되돌린 파일 ${it.files.length}개를 다시 반영합니다. 반영할까요?`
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
    if (mine.length) {
      // the yes was for the files named in the question: a local change made since is not replaced with them
      const now = (await live.plan(t.id)).localFiles || [];
      if (now.some((f) => !mine.includes(f))) { await live.finishRequest(it.id, { status: 'failed', reason: '그 사이 다른 파일에도 로컬 변경이 생겼습니다.' }); return; }
    }
    const r = await live.switchTo(t.id, { local: mine.length > 0 });
    refreshAll();
    update();
    if (!r.ok) {
      const reason = r.paused ? '로컬 반영 또는 커밋 준비 중입니다.' : r.blockedBy && r.blockedBy.with.includes('local') ? '로컬 변경과 같은 파일을 변경합니다.' : '로컬에 반영하지 못했습니다.';
      await live.finishRequest(it.id, { status: 'failed', reason });
      return;
    }
    const aside = r.aside || [];
    vscode.window.setStatusBarMessage(`#${t.no} 로컬에 반영했습니다${r.took.length ? ` (${r.took.map((x) => `#${x.no} 파일 ${x.files.length}개`).join(', ')} 대신)` : ''}${aside.length ? '. 내 변경은 보관본에 있습니다' : ''}`, 8000);
    await live.finishRequest(it.id, { status: 'done', liveFiles: (r.live.find((x) => x.id === t.id) || {}).files || 0, tookOut: r.took.map((x) => ({ id: x.id, no: x.no, title: x.title, files: x.files })), setAside: aside.map((x) => x.rel) });
  }

  function tick() {
    try { follow(); update(); checkSvn(); if (!vscode.window.state || vscode.window.state.focused !== false) checkWc(); } catch (e) { log(`자동 반영: ${e.message}`); }
    pump().catch((e) => log(`자동 반영 요청: ${e.message}`));
  }

  function start(ctx) {
    // svnwt.liveMenu: the quick pick of 0.5.27 and before; a key bound to it opens the screen
    for (const c of ['svnwt.liveBoard', 'svnwt.liveMenu']) ctx.subscriptions.push(vscode.commands.registerCommand(c, (arg) => showBoard(targetOf(arg))));
    ctx.subscriptions.push(vscode.commands.registerCommand('svnwt.liveBoardAll', () => showBoard({})));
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

  return { start, tick, applyFirst, takeBack, build, showBoard, enabled, live, _act: act, _board: board, _targetOf: targetOf };
}

module.exports = { createLiveUi };
