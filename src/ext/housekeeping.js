'use strict';
/**
 * Keeps svnwt's own folders from piling up, in the background (nothing to look for by hand):
 *  - app_offline.htm a 로컬 반영 build put in an IIS site folder and could not remove (VS Code closed mid-build),
 *  - worktree folders that could not be deleted when their task was archived (a terminal, a build or an editor was
 *    still in them) are deleted once nothing uses them,
 *  - scope data an older version put next to the working copy (<working copy>.svnwt) is offered to be moved to the
 *    storage folder, once per scope: inside an outer working copy it shows up in the SVN changes,
 *  - tasks whose SVN commit is done are archived without asking (svnwt.archiveAfterCommit = always) or asked about
 *    once, instead of their worktrees staying until someone remembers.
 */
const fs = require('fs');
const path = require('path');

const RELOCATE_ASKED = 'svnwt.relocateAsked';
const STALE_ASKED = 'svnwt.staleCommittedAsked';
const DAY = 24 * 60 * 60 * 1000;

function createHousekeeping({ vscode, service, isInside, log, refreshAll, withSteps, removeFromWorkspace, nextFolderChange }) {
  const cfg = () => vscode.workspace.getConfiguration('svnwt');
  const archiveMode = () => cfg().get('archiveAfterCommit', 'ask');
  const timers = [];
  let sweeping = false;
  let lastSweep = 0;
  let lastLeft = '';

  /** Delete what is left of archived tasks' worktrees. Silent: only the log says what went. */
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    lastSweep = Date.now();
    try {
      const r = await service.sweepWorktrees();
      for (const x of r.removed) log(`남아 있던 폴더 삭제: ${x.path}${x.no ? ` (#${x.no})` : ''}`);
      const left = r.left.map((x) => x.path).join('|');
      if (left && left !== lastLeft) {
        for (const x of r.left) log(`아직 사용 중이라 지우지 못함 (다음에 다시 시도): ${x.path} — ${(x.inUse || []).map((u) => `${u.code} ${u.path}`).join(', ')}`);
      }
      lastLeft = left;
      if (r.removed.length) refreshAll();
    } catch (e) { log(`폴더 정리: ${e.message}`); } finally { sweeping = false; }
    try { service.clearAppOffline(); } catch (e) { log(`app_offline.htm 정리: ${e.message}`); }
  }

  /** Terminals started in a folder keep it from being deleted or renamed (their current directory). */
  function closeTerminals(dir) {
    for (const t of vscode.window.terminals) {
      const cwd = t.creationOptions && t.creationOptions.cwd;
      const p = cwd && (typeof cwd === 'string' ? cwd : cwd.fsPath);
      if (p && isInside(p, dir)) { log(`터미널 닫음 (${t.name}): ${p}`); t.dispose(); }
    }
  }

  /** Archive a task: out of this window first (workspace folder, terminals), so its folder can be deleted. */
  const archiving = new Map(); // task id -> the archive in flight (a notification's button and the setting at once)
  function archive(t, opts) {
    if (!archiving.has(t.id)) archiving.set(t.id, archiveNow(t, opts).finally(() => archiving.delete(t.id)));
    return archiving.get(t.id);
  }
  async function archiveNow(t, { force = false } = {}) {
    closeTerminals(t.worktree);
    await removeFromWorkspace(t);
    const r = await service.removeTask(t.id, { force });
    refreshAll();
    // the window lets go of the folder a moment later
    if (r.worktreeLeft) for (const ms of [5000, 30000, 120000]) { const tm = setTimeout(sweep, ms); if (tm.unref) tm.unref(); timers.push(tm); }
    return r;
  }

  const stillCommitted = (id) => { try { const t = service.resolveTask(id).task; return t.status === 'committed' && !(t.leftovers || []).length ? t : null; } catch (_) { return null; } };

  /** Right after a task's SVN commit: archive it when the user said "always". @returns {Promise<boolean>} archived */
  async function archiveIfAlways(t) {
    if (archiveMode() !== 'always') return false;
    const cur = stillCommitted(t.id);
    if (!cur) return false;
    try {
      const r = await archive(cur);
      for (const w of r.warnings) log(`#${cur.no} 보관: ${w}`);
      return true;
    } catch (e) { log(`#${cur.no} 자동 보관 실패: ${e.message}`); return false; }
  }

  async function archiveAll(list) {
    const done = [];
    for (const x of list) {
      const cur = stillCommitted(x.id);
      if (!cur) continue;
      try { const r = await archive(cur); for (const w of r.warnings) log(`#${cur.no} 보관: ${w}`); done.push(cur); } catch (e) { log(`#${cur.no} 보관 실패: ${e.message}`); }
    }
    if (done.length) vscode.window.setStatusBarMessage(`$(archive) 커밋 완료 작업 보관: ${done.map((t) => `#${t.no}`).join(', ')}`, 6000);
    return done;
  }

  const setAlways = () => cfg().update('archiveAfterCommit', 'always', vscode.ConfigurationTarget.Global);

  /** Committed tasks whose worktrees are still there: archive (always) or ask once per task. */
  async function checkCommitted(ctx) {
    const mode = archiveMode();
    if (mode === 'never') return;
    const list = service.listTasks().filter((t) => t.status === 'committed' && !(t.leftovers || []).length);
    if (!list.length) return;
    if (mode === 'always') { await archiveAll(list); return; }
    const asked = ctx.globalState.get(STALE_ASKED, []);
    // a day old: right after the commit its own "보관할까요?" was just shown
    const fresh = list.filter((t) => !asked.includes(t.id) && Date.now() - Date.parse(t.committedAt || t.updatedAt || 0) > DAY);
    if (!fresh.length) return;
    await ctx.globalState.update(STALE_ASKED, [...asked, ...fresh.map((t) => t.id)].slice(-300));
    const names = fresh.slice(0, 4).map((t) => `#${t.no} "${t.title}"`).join(', ') + (fresh.length > 4 ? ` 외 ${fresh.length - 4}개` : '');
    const a = await vscode.window.showInformationMessage(
      `커밋 완료 작업 ${fresh.length}개(${names})의 worktree가 남아 있습니다. 보관할까요?`,
      '모두 보관', '항상 보관', '나중에');
    if (a === '항상 보관') { await setAlways(); await archiveAll(service.listTasks().filter((t) => t.status === 'committed')); }
    if (a === '모두 보관') await archiveAll(fresh);
  }

  /** Mirror the setting svnwt.storageFolder into the registry (the MCP server reads it there). */
  async function applyStorageFolder() {
    const want = String(cfg().get('storageFolder', '') || '').trim();
    try {
      const r = await service.setStorageRoot(want);
      if (r.changed) log(`저장 폴더: ${r.storageRoot}`);
      return true;
    } catch (e) {
      vscode.window.showWarningMessage(`svnwt.storageFolder: ${e.message} 기본 위치(${service.storageRoot()})를 계속 씁니다.`);
      return false;
    }
  }

  /** The scope folder is still in use after a few tries: say by what, then retry once it is closed, or copy. */
  async function askBlocked(cur, { holders }) {
    const lines = [];
    for (const w of holders.windows) {
      for (const f of w.folders) lines.push(`VS Code 창: ${path.basename(f)}`);
      for (const t of w.terminals) lines.push(`VS Code 터미널: ${t.name}`);
    }
    for (const p of holders.processes) lines.push(`${p.how === 'file' && p.detail ? p.detail : p.name} (PID ${p.pid})`);
    const shown = lines.length > 8 ? [...lines.slice(0, 7), `외 ${lines.length - 7}개`] : lines;
    const detail = `${shown.length ? shown.join('\n') : '사용 중인 프로그램을 찾지 못했습니다.'}\n\n닫고 다시 시도하면 바로 옮겨집니다. 복사는 크기에 따라 몇 분 걸립니다.`;
    const a = await vscode.window.showWarningMessage(`${cur.name || cur.id}: 다른 프로그램이 svnwt 데이터 폴더를 쓰고 있습니다.`, { modal: true, detail }, '다시 시도', '복사해서 옮기기');
    return a === '다시 시도' ? 'retry' : a === '복사해서 옮기기' ? 'copy' : null;
  }

  /** Move the given scopes' data to the storage folder, one after another. */
  async function relocate(ids) {
    const moved = [];
    for (const id of ids) {
      const cur = service.misplacedScopes().find((x) => x.id === id);
      if (!cur) continue;
      if (cur.blocked) { vscode.window.showWarningMessage(`${id}: 지금은 저장 위치를 옮길 수 없습니다 (${cur.blocked}). 끝난 뒤 "SVN Worktree: scope 저장 위치 옮기기" 명령을 실행하세요.`); continue; }
      const open = (vscode.workspace.workspaceFolders || []).map((f, i) => ({ f, i })).filter(({ f }) => f.uri.scheme === 'file' && isInside(f.uri.fsPath, cur.home));
      if (open.some((x) => x.i === 0)) {
        vscode.window.showWarningMessage(`${id}: 이 창의 첫 폴더가 옮길 worktree라 여기서는 옮길 수 없습니다. working copy를 연 창에서 "SVN Worktree: scope 저장 위치 옮기기" 명령을 실행하세요.`);
        continue;
      }
      // this window's file watchers and terminals hold the folders: let go of them first, put them back afterwards
      const reopen = open.map(({ f }) => ({ path: f.uri.fsPath, name: f.name }));
      closeTerminals(cur.home);
      for (const x of open.sort((a, b) => b.i - a.i)) { if (vscode.workspace.updateWorkspaceFolders(x.i, 1)) await nextFolderChange(); }
      const addBack = async (map) => {
        for (const o of reopen) {
          const p = map(o.path);
          if (!p || !fs.existsSync(p)) continue;
          const n = (vscode.workspace.workspaceFolders || []).length;
          if (vscode.workspace.updateWorkspaceFolders(n, 0, { uri: vscode.Uri.file(p), name: o.name })) await nextFolderChange();
        }
      };
      let r;
      try {
        r = await withSteps(`${cur.name || id}: svnwt 데이터를 옮기는 중…`, false, () => service.relocateScope(id, { onRenameBlocked: (b) => askBlocked(cur, b) }));
      } catch (e) {
        await addBack((p) => p);
        if (!e.cancelled) vscode.window.showErrorMessage(e.message);
        continue;
      }
      if (!r.moved) { await addBack((p) => p); continue; }
      await addBack((p) => path.join(r.home, path.relative(r.from, p)));
      moved.push(r);
      log(`${id}: 저장 위치 ${r.from} → ${r.home} (${r.how})`);
      vscode.window.showInformationMessage(`${cur.name || id}: svnwt 데이터를 ${r.home} 폴더로 옮겼습니다.` +
        (r.oldLeft ? ' 이전 폴더 일부는 다른 프로그램이 쓰고 있어 나중에 지웁니다.' : ''));
    }
    if (moved.length) refreshAll();
    return moved;
  }

  /**
   * Scopes kept next to their working copy by an older version: ask once per scope whether to move them.
   * always (the command): ask again, and say so when there is nothing to move.
   */
  async function offerRelocate(ctx, { always = false } = {}) {
    let list = [];
    try { list = service.misplacedScopes(); } catch (e) { log(`저장 위치 확인: ${e.message}`); return; }
    if (!list.length) { if (always) vscode.window.showInformationMessage(`모든 scope의 svnwt 데이터가 저장 폴더(${service.storageRoot()})에 있습니다.`); return; }
    const k = (s) => `${s.id}|${s.home}|${service.storageRoot()}`.toLowerCase();
    const asked = ctx.globalState.get(RELOCATE_ASKED, []);
    if (!always && !list.some((s) => !asked.includes(k(s)))) return;
    await ctx.globalState.update(RELOCATE_ASKED, [...new Set([...asked, ...list.map(k)])].slice(-100));
    const names = (l) => l.map((s) => s.name || s.id).join(', ');
    const inWc = list.filter((s) => s.insideWc);
    const root = service.storageRoot();
    const msg = inWc.length
      ? `${names(inWc)}: svnwt 데이터가 working copy(${inWc[0].insideWc}) 안에 있어 SVN 변경 내역에 보입니다. 저장 폴더(${root})로 옮길까요?`
      : `${names(list)}: svnwt 데이터가 working copy 옆 폴더(${path.dirname(list[0].home)})에 있습니다. 저장 폴더(${root})로 옮길까요?`;
    const a = await vscode.window.showInformationMessage(`${msg} worktree 경로만 바뀝니다.`, '옮기기', '나중에');
    if (a === '옮기기') await relocate(list.map((s) => s.id));
  }

  function start(ctx) {
    timers.push(setTimeout(sweep, 30 * 1000));
    timers.push(setInterval(sweep, 5 * 60 * 1000));
    timers.push(setTimeout(() => {
      applyStorageFolder().then(() => offerRelocate(ctx)).catch((e) => log(`저장 위치: ${e.message}`));
      checkCommitted(ctx).catch((e) => log(`커밋 완료 작업 확인: ${e.message}`));
    }, 15 * 1000));
    ctx.subscriptions.push(
      // back from the program that was using a folder (Visual Studio, a terminal …)
      vscode.window.onDidChangeWindowState((w) => { if (w.focused && Date.now() - lastSweep > 60 * 1000) sweep(); }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('svnwt.storageFolder')) applyStorageFolder().then((ok) => (ok ? offerRelocate(ctx) : null)).catch((err) => log(`저장 위치: ${err.message}`));
        if (e.affectsConfiguration('svnwt.archiveAfterCommit')) checkCommitted(ctx).catch((err) => log(`커밋 완료 작업 확인: ${err.message}`));
      }),
      { dispose: () => timers.forEach((t) => { clearTimeout(t); clearInterval(t); }) },
    );
  }

  return { start, sweep, archive, archiveIfAlways, setAlways, offerRelocate, relocate, closeTerminals, checkCommitted };
}

module.exports = { createHousekeeping };
