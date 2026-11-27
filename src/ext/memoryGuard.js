'use strict';
/**
 * Memory of this VS Code's window processes (Windows only).
 * Chromium kills a VS Code window (renderer process) when its JavaScript heap reaches the limit, about 4 GB:
 * "window terminated unexpectedly (code -536870904)". The memory piles up over hours (Copilot chat / agent
 * sessions, open editors, output) and the crash comes at whatever needs memory next, often opening a diff.
 * - Before that, svnwt asks to reload the window (frees all of it; unsaved files survive by hot exit).
 * - <svnwt home>/memory.log gets the numbers over time, to see what grew (no log files to collect otherwise).
 * One PowerShell query of the child processes of VS Code's main process (the extension host's parent) every
 * 2 minutes, every 30 seconds once a window is past 70 % of the warning.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const store = require('../core/store');

const LIMIT_MB = 4096; // V8 heap limit of a renderer (pointer compression); VS Code cannot raise it

function queryChildren(mainPid) {
  const ps = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(mainPid)}" | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, [math]::Round($_.PrivatePageCount/1MB), $(if ($_.CommandLine -match '--type=renderer') { 'r' } elseif ($_.CommandLine -match 'utility-sub-type=node') { 'n' } else { 'o' }) }`;
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 30000, encoding: 'utf8' }, (err, out) => {
      if (err) return reject(err);
      resolve(out.split(/\r?\n/).map((l) => l.trim().split(' ')).filter((p) => p.length === 3)
        .map(([pid, mb, k]) => ({ pid: Number(pid), mb: Number(mb), kind: k === 'r' ? 'renderer' : k === 'n' ? 'node' : 'other' })));
    });
  });
}

function createMemoryGuard({ vscode, log, mainPid = process.ppid, query = queryChildren, file = path.join(store.appHome(), 'memory.log') }) {
  const warnMB = () => Math.max(0, Number(vscode.workspace.getConfiguration('svnwt').get('memoryWarnMB', 3000)) || 0);
  let timer = null;
  let last = null; // last sample
  let logged = { at: 0, max: 0 };
  let warnedAt = 0; // MB at the last warning (asks again only after it grew another 300 MB)
  let asking = false;
  let disposed = false;

  const tabCounts = () => {
    let all = 0; let diffs = 0;
    for (const g of vscode.window.tabGroups.all) {
      for (const t of g.tabs) {
        all++;
        if (t.input && t.input.modified && t.input.original) diffs++;
      }
    }
    return { all, diffs, windows: vscode.window.tabGroups.all.length };
  };

  function write(s) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try { if (fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, file.replace(/\.log$/, '.old.log')); } catch (_) { /* new */ }
      const t = tabCounts();
      const r = s.renderers.map((p) => `${p.pid}:${p.mb}`).join(' ');
      fs.appendFileSync(file, `${new Date().toISOString()} main=${mainPid} 창(renderer) ${r} | 확장 호스트 등(node) ${s.node}MB | 탭 ${t.all} (diff ${t.diffs}), 탭 그룹 ${t.windows}, 작업 영역 폴더 ${(vscode.workspace.workspaceFolders || []).length}\n`);
    } catch (_) { /* best effort */ }
  }

  async function sample() {
    const list = await query(mainPid);
    const renderers = list.filter((p) => p.kind === 'renderer').sort((a, b) => b.mb - a.mb);
    const node = list.filter((p) => p.kind === 'node').reduce((n, p) => n + p.mb, 0);
    return { at: Date.now(), renderers, node, max: renderers.length ? renderers[0].mb : 0, top: renderers[0] || null };
  }

  async function warn(s) {
    if (asking) return;
    asking = true;
    warnedAt = s.max;
    const gb = (s.max / 1024).toFixed(1);
    const big = s.renderers.filter((p) => p.mb >= 1024).length;
    log(`메모리: VS Code 창 프로세스 ${s.top.pid} ${s.max}MB (경고 기준 ${warnMB()}MB)`);
    try {
      const a = await vscode.window.showWarningMessage(
        `VS Code 창${big > 1 ? ' 중 하나' : ''}의 메모리가 ${gb}GB 입니다. 약 ${(LIMIT_MB / 1024).toFixed(0)}GB 가 되면 창이 강제로 종료됩니다 (code -536870904). 지금 창을 다시 로드하면 메모리가 비워집니다.`,
        { detail: `프로세스 ${s.top.pid}. 저장하지 않은 파일은 다시 로드해도 남습니다. Copilot 채팅이 진행 중이면 끝난 뒤에 하세요.${big > 1 ? ' 창이 여러 개면 도움말 > 프로세스 탐색기에서 어느 창인지 확인하세요.' : ''} 기록: ${file}` },
        '창 다시 로드', '프로세스 탐색기', '나중에');
      if (a === '창 다시 로드') await vscode.commands.executeCommand('workbench.action.reloadWindow');
      else if (a === '프로세스 탐색기') await vscode.commands.executeCommand('workbench.action.openProcessExplorer');
    } finally { asking = false; }
  }

  async function tick() {
    timer = null;
    if (disposed) return;
    const w = warnMB();
    try {
      const s = await sample();
      last = s;
      if (Math.abs(s.max - logged.max) >= 100 || s.at - logged.at >= 10 * 60 * 1000) { write(s); logged = { at: s.at, max: s.max }; }
      if (s.max < warnedAt - 500) warnedAt = 0; // went down (another window reloaded): warn again next time
      if (w && s.top && s.max >= w && s.max >= warnedAt + (warnedAt ? 300 : 0)) warn(s);
    } catch (e) { log(`메모리 확인 실패: ${e.message}`); }
    if (!disposed) timer = setTimeout(tick, last && w && last.max >= w * 0.7 ? 30 * 1000 : 2 * 60 * 1000);
  }

  return {
    start(ctx) {
      if (process.platform !== 'win32' || !mainPid) return;
      timer = setTimeout(tick, 30 * 1000);
      ctx.subscriptions.push({ dispose: () => { disposed = true; if (timer) clearTimeout(timer); } });
    },
    /** For the command: sample now and show the numbers. */
    async show() {
      if (process.platform !== 'win32') { vscode.window.showInformationMessage('메모리 확인은 Windows 에서만 됩니다.'); return; }
      const s = await sample();
      last = s;
      write(s);
      logged = { at: s.at, max: s.max };
      const a = await vscode.window.showInformationMessage(
        `VS Code 창(renderer) 메모리: ${s.renderers.map((p) => `${p.mb.toLocaleString()}MB`).join(', ')} · 확장 호스트 등 ${s.node.toLocaleString()}MB. 창 하나가 약 ${LIMIT_MB / 1024}GB 가 되면 강제 종료됩니다${warnMB() ? ` (svnwt 는 ${warnMB().toLocaleString()}MB 에서 알림)` : ''}.`,
        { detail: `기록: ${file}` }, '프로세스 탐색기', '기록 폴더 열기');
      if (a === '프로세스 탐색기') vscode.commands.executeCommand('workbench.action.openProcessExplorer');
      else if (a === '기록 폴더 열기') vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
    },
    _tick: tick,
    get last() { return last; },
  };
}

module.exports = { createMemoryGuard, queryChildren };
