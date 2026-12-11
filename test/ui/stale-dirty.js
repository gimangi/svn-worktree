'use strict';
require('../hide-windows');
/**
 * A worktree file with unsaved edits in VS Code while svnwt rewrites it on disk (rebase onto a newer SVN base).
 * Seen at work: the task's file list says "+30 -0", the diff shows hundreds of lines deleted in the middle (the
 * lines a colleague committed to SVN: the diff's right side is the stale unsaved model, the left the new base),
 * and saving fails with "The content of the file is newer".
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\stale-dirty.js
 * Builds a demo, opens the task diff, types into its right side (unsaved), then a colleague's SVN commit comes in
 * and the task is synced (as Copilot does, through the MCP server).
 * SNAP_DIR=<folder>: screenshots of the steps there.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-stale');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9335;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
const FILE = 'app/src/ForumRepository.cs';

const crlf = (a) => a.join('\r\n') + '\r\n';
const BASE = Array.from({ length: 400 }, (_, i) => `    // ForumRepository line ${i + 1}`);
const MINE = Array.from({ length: 30 }, (_, i) => `    // task addition ${i + 1}`);
const THEIRS = Array.from({ length: 200 }, (_, i) => `    // colleague line ${i + 1}`);

function assert(c, m) { if (!c) throw new Error(m); }

function mcp(tool, args) {
  const r = spawnSync(process.execPath, [path.join(REPO, 'src', 'mcp', 'server.js'), 'cli', tool, JSON.stringify(args)], { env: nodeEnv, encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}

async function setup() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: ROOT }, stdio: 'inherit' });
  fs.mkdirSync(ROOT, { recursive: true });
  const demo = path.join(ROOT, 'demo');
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'make-demo.js'), demo], { env: nodeEnv, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  const env = require('../../src/core/env');
  const t = await env.requireTools();
  const svn = (...a) => execFileSync(t.svn.path, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const trunk = path.join(demo, 'wc', 'trunk');
  const f = path.join(trunk, ...FILE.split('/'));
  fs.writeFileSync(f, crlf(BASE));
  svn('add', '-q', f);
  svn('commit', '-q', '-m', 'forum repository', trunk);
  svn('update', '-q', trunk);
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  const scope = svc.listScopes()[0];
  await svc.refreshScope(scope.id);
  const task = await svc.createTask(scope.id, { title: 'forum add', description: 'stale dirty repro' });
  fs.writeFileSync(path.join(task.workPath, ...FILE.split('/')), crlf([...BASE, ...MINE]));
  await svc.commitTask(task.id, 'forum: 30 lines');
  // a colleague's checkout: 200 lines in the middle of the same file, committed to SVN
  const other = path.join(ROOT, 'colleague');
  svn('checkout', '-q', 'file:///' + path.join(demo, 'repo').replace(/\\/g, '/'), other);
  fs.writeFileSync(path.join(other, 'trunk', ...FILE.split('/')), crlf([...BASE.slice(0, 200), ...THEIRS, ...BASE.slice(200)]));
  svn('commit', '-q', '-m', 'colleague: 200 lines', other);
  return { wc: path.join(demo, 'wc'), task: task.id, abs: path.join(task.workPath, ...FILE.split('/')), wcFile: path.join(trunk, ...FILE.split('/')) };
}

function launch(folder) {
  const user = path.join(ROOT, 'ud', 'User');
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'svnwt.svnWatch': false, 'svnwt.localApply.live': false, 'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never', 'chat.commandCenter.enabled': false, 'files.autoSave': 'off', 'files.hotExit': 'off', 'window.dialogStyle': 'custom',
  }, null, 2));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-stale-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-stale*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

async function main() {
  killIsolated();
  const ctx = await setup();
  console.log('setup done', ctx.task);
  const proc = await launch(ctx.wc);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  const results = [];
  const check = (name, ok, note) => { results.push({ name, ok, note }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };
  const rawKey = async (key, code, kc, modifiers = 0) => {
    const b = { modifiers, key, code, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...b });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...b });
    await sleep(250);
  };
  const lineOfCursor = () => d.eval(`(() => { const e = [...document.querySelectorAll('.statusbar-item')].find((x) => /Ln \\d+/.test(x.textContent)); return e ? +/Ln (\\d+)/.exec(e.textContent)[1] : 0; })()`);
  const toasts = () => d.eval(`[...document.querySelectorAll('.notifications-toasts .notification-list-item-message')].map((e) => e.textContent.trim())`);
  const SNAP = process.env.SNAP_DIR;
  const snap = async (name) => {
    if (!SNAP) return;
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(SNAP, { recursive: true });
    fs.writeFileSync(path.join(SNAP, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const toastButtons = () => d.eval(`[...document.querySelectorAll('.notifications-toasts .notification-list-item-buttons-container .monaco-button')].map((e) => e.textContent.trim())`);
  // the diff's right (modified) editor: click inside its visible part, Ctrl+End, read "Ln N" from the status bar
  const rightEnd = async () => {
    const p = await d.eval(`(() => { const e = [...document.querySelectorAll('.monaco-diff-editor .editor.modified')].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + Math.min(200, r.width / 2), y: r.top + 60 }; })()`);
    assert(p, 'diff right editor not found');
    await d.mouse('mouseMoved', p.x, p.y);
    await d.mouse('mousePressed', p.x, p.y);
    await d.mouse('mouseReleased', p.x, p.y);
    await sleep(300);
    const focused = await d.eval(`!!(document.activeElement && document.activeElement.closest('.editor.modified'))`);
    assert(focused, 'focus is not in the diff right editor');
    await rawKey('End', 'End', 35, 2); // Ctrl+End
    return lineOfCursor();
  };
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(5000);
    await d.click('.activitybar .action-item .action-label', 'SVN Worktree');
    await d.click('.monaco-list-row', 'forum add', { timeout: 8000 }).catch(async () => {
      await d.click('.activitybar .action-item .action-label', 'SVN Worktree');
      await d.click('.monaco-list-row', 'forum add', { timeout: 30000 });
    });
    const label = await d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => x.textContent.includes('ForumRepository')); r.click(); return r.textContent.replace(/\\s+/g, ' ').trim(); }`, 30000);
    console.log('file row:', label);
    await d.waitFor(`!!document.querySelector('.editor.modified .view-lines')`, 15000, 'diff editor');
    await sleep(1500);
    // a diff is read-only until the edit mode (Alt+E)
    await rightEnd();
    await d.type('// 보기 전용');
    await sleep(500);
    check('diff is read-only by default', !(await d.eval(`!!document.querySelector('.tab.dirty')`)));
    await d.key('e', { alt: true });
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /— 편집/.test(t.getAttribute('aria-label') || ''))`, 10000, 'edit mode');
    await sleep(800);
    console.log('right side lines before:', await rightEnd());
    await d.type('// 리뷰 메모');
    await sleep(500);
    check('right side has unsaved edits', await d.eval(`!!document.querySelector('.tab.dirty')`));

    // Copilot: "SVN 최신으로 맞춰" -> svnwt_task_sync (svn update + rebase) from the MCP server process
    const r = mcp('svnwt_task_sync', { task: ctx.task, svnUpdate: true });
    console.log('svnwt_task_sync:', r.ok ? 'ok' : 'error', (r.out + r.err).replace(/\s+/g, ' ').slice(0, 300));
    await sleep(3000);
    // editor line count (Ctrl+End) = lines of the file on disk, the last one possibly without a line break
    const diskLines = () => fs.readFileSync(ctx.abs, 'utf8').split('\r\n').length;
    let disk = diskLines();
    let lines = await rightEnd();
    console.log(`disk ${disk} lines, diff right side ${lines} lines`);
    check('sync refused while there are unsaved edits', !r.ok && /저장하지 않은 편집/.test(r.out + r.err), (r.out + r.err).replace(/\s+/g, ' ').slice(0, 160));
    check('diff right side matches the file on disk', lines === disk, `disk ${disk}, right ${lines}`);
    await rawKey('s', 'KeyS', 83, 2); // Ctrl+S
    await sleep(2500);
    let t = await toasts();
    console.log('after save:', JSON.stringify(t));
    check('save works (no "content of the file is newer")', !t.some((x) => /newer/.test(x)), t.join(' | '));
    check('saved: no unsaved tab', !(await d.eval(`!!document.querySelector('.tab.dirty')`)));

    // saved and committed: now the sync goes through and the editor follows the file
    const c = mcp('svnwt_task_commit', { task: ctx.task, message: 'review note' });
    const r2 = mcp('svnwt_task_sync', { task: ctx.task, svnUpdate: true });
    console.log('commit:', c.ok, 'sync:', r2.ok, (r2.out + r2.err).replace(/\s+/g, ' ').slice(0, 120));
    await sleep(3000);
    disk = diskLines();
    lines = await rightEnd();
    check('after commit + sync: rebased, editor shows the new file', r2.ok && disk === 631 && lines === disk, `disk ${disk}, right ${lines}`);

    // the command (palette) asks to save + git-commit first, then rebases
    await d.type(' // 두 번째 메모');
    await sleep(500);
    await snap('3a-before-command');
    await d.key('F1');
    await d.waitFor(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`, 5000, 'command palette');
    await d.type('SVN Worktree: 최신 SVN 기준으로 rebase');
    await sleep(800);
    console.log('palette:', JSON.stringify((await d.eval(`[...document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row')].map((r) => (r.getAttribute('aria-label') || '').trim())`)).slice(0, 4)));
    await snap('3b-palette');
    await d.key('Enter');
    await sleep(1000);
    if (await d.eval(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`)) {
      await d.type('forum add');
      await sleep(500);
      await d.key('Enter');
    }
    await sleep(800);
    await snap('3c-after-pick');
    const msg = await d.waitFor(`(() => { const m = document.querySelector('.monaco-dialog-box .dialog-message-text'); return m && m.textContent; })()`, 10000, 'dialog').catch(() => '');
    console.log('dialog:', msg);
    check('rebase command: asks about the unsaved edits', /저장하지 않은 편집/.test(msg), msg);
    await d.click('.monaco-dialog-box .dialog-buttons .monaco-button', '저장하고 git 커밋한 뒤 rebase').catch(() => {});
    await sleep(4000);
    const info = await new (require('../../src/core/service').Service)().taskInfo(ctx.task, { checkSvn: false });
    const log = (info.commits[0] || {}).subject || '';
    check('rebase command: saved and committed the edits', !(await d.eval(`!!document.querySelector('.tab.dirty')`)) && /직접 수정/.test(log), `last commit: ${log}`);

    // the file changes on disk under unsaved edits anyway (another program): the next svnwt event (here: another
    // process touching events.json, as the MCP server does) warns. Opening the diff warns too, but clicking the
    // review here is unreliable: after the workspace switch an old webview target can remain.
    await rightEnd();
    await d.type(' // 세 번째 메모');
    // wait until the extension has seen the edit (it may still be busy after the rebase above)
    const store = require('../../src/core/store');
    for (let i = 0; i < 50 && !store.unsavedFiles().some((f) => f.toLowerCase() === ctx.abs.toLowerCase()); i++) await sleep(200);
    await sleep(300);
    fs.appendFileSync(ctx.abs, '\r\n// written by another program\r\n');
    await sleep(500);
    store.touchEvents({ test: 'stale' });
    await d.waitFor(`[...document.querySelectorAll('.notifications-toasts .notification-list-item-message')].some((e) => e.textContent.includes('저장하지 않은 편집이 있는데'))`, 10000, 'stale warning').catch(() => {});
    await snap('4-warned');
    t = await toasts();
    console.log('toasts:', JSON.stringify(t), JSON.stringify(await toastButtons()));
    check('stale editor: warned', t.some((x) => /저장하지 않은 편집이 있는데/.test(x)), t.join(' | '));
    await sleep(1500); // toasts slide in: click once they stand still
    const clicked = await d.click('.notifications-toasts .monaco-button', '편집 버리고 다시 읽기').then(() => true, () => false);
    await sleep(1500);
    console.log('revert clicked:', clicked, 'tabs:', JSON.stringify(await d.eval(`[...document.querySelectorAll('.tabs-container .tab')].map((t) => (t.getAttribute('aria-label') || '') + (t.classList.contains('active') ? ' [active]' : '') + (t.classList.contains('dirty') ? ' [dirty]' : ''))`)));
    await snap('5-after-revert');
    await sleep(1500);
    // the file was shown in a tab of its own to revert it, then closed again: back on the task diff
    await d.waitFor(`[...document.querySelectorAll('.monaco-diff-editor .editor.modified')].some((x) => x.getBoundingClientRect().width > 0)`, 15000, 'diff editor');
    await sleep(1000);
    disk = diskLines();
    lines = await rightEnd();
    check('stale editor: edits dropped, editor shows the file on disk', !(await d.eval(`!!document.querySelector('.tab.dirty')`)) && lines === disk, `disk ${disk}, right ${lines}`);

    // ---- the SVN working copy (main): 로컬 반영 / svn update rewrite its files the same way
    { // open it in this window like `code -r <file>` (quick open with an absolute path is not reliable)
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      spawnSync(CODE, [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, '--reuse-window', ctx.wcFile], { env, timeout: 30000, windowsHide: true });
    }
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => (t.getAttribute('aria-label') || '').startsWith('ForumRepository.cs') && !/↔/.test(t.getAttribute('aria-label') || ''))`, 15000, 'working copy file tab');
    await sleep(800);
    { // click into the shown editor (by coordinates: several editors exist, most of them hidden)
      const p = await d.eval(`(() => { const e = [...document.querySelectorAll('.editor-instance .monaco-editor .view-lines')].find((x) => { const r = x.getBoundingClientRect(); return r.width > 0 && r.height > 0; }); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + 200, y: r.top + 60 }; })()`);
      assert(p, 'working copy editor not found');
      await d.mouse('mouseMoved', p.x, p.y);
      await d.mouse('mousePressed', p.x, p.y);
      await d.mouse('mouseReleased', p.x, p.y);
      await sleep(300);
      assert(await d.eval(`!!(document.activeElement && document.activeElement.closest('.monaco-editor'))`), 'focus is not in the working copy editor');
    }
    await rawKey('End', 'End', 35, 2);
    await snap('5b-wc-opened');
    await d.type('// main 에서 고치는 중');
    for (let i = 0; i < 50 && !store.unsavedFiles().some((f) => f.toLowerCase() === ctx.wcFile.toLowerCase()); i++) await sleep(200);
    check('working copy file: unsaved edits seen', store.unsavedFiles().some((f) => f.toLowerCase() === ctx.wcFile.toLowerCase()), JSON.stringify(store.unsavedFiles()));
    const wcBefore = fs.readFileSync(ctx.wcFile, 'utf8');
    const up = mcp('svnwt_scope_refresh', { scope: 'demo', svnUpdate: true });
    check('working copy: svn update (MCP) refused', !up.ok && /저장하지 않은 편집/.test(up.out + up.err) && fs.readFileSync(ctx.wcFile, 'utf8') === wcBefore, (up.out + up.err).replace(/\s+/g, ' ').slice(0, 140));
    await d.key('F1');
    await d.waitFor(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`, 5000, 'command palette');
    await d.type('SVN Worktree: 로컬에 반영');
    await sleep(800);
    await d.key('Enter');
    await sleep(1200);
    if (await d.eval(`!![...document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row')].find((r) => r.offsetParent && /forum add/.test(r.getAttribute('aria-label') || ''))`)) {
      await d.type('forum add');
      await sleep(500);
      await d.key('Enter');
    }
    const msg2 = await d.waitFor(`(() => { const m = document.querySelector('.monaco-dialog-box .dialog-message-text'); return m && m.textContent; })()`, 15000, 'dialog').catch(() => '');
    await snap('6-wc-dialog');
    check('로컬 반영 command: asks to save the working copy edits', /저장하지 않은 편집이 있어 진행하지 않았습니다/.test(msg2), msg2);
    await d.click('.monaco-dialog-box .dialog-buttons .monaco-button', '저장하고 계속').catch(() => {});
    // the saved edit is a local change: 로컬 반영 asks how to apply (빼 두고 반영 / 합쳐서 반영), the first one is fine
    if (await d.waitFor(`[...document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row')].some((r) => r.offsetParent && /반영/.test(r.getAttribute('aria-label') || ''))`, 15000, 'how to apply').catch(() => false)) await d.key('Enter');
    let applied = null;
    for (let i = 0; i < 60 && !applied; i++) { await sleep(500); try { applied = new (require('../../src/core/service').Service)().testState('demo'); } catch (_) { /* not yet */ } }
    await snap('7-wc-applied');
    check('로컬 반영 command: saved, then applied', !!applied && !(await d.eval(`!!document.querySelector('.tab.dirty')`)), JSON.stringify(applied && { task: applied.task, phase: applied.phase }));
  } finally {
    cdp.close();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
    killIsolated();
  }
  const failed = results.filter((x) => !x.ok);
  console.log(failed.length ? `RESULT: ${failed.length} failed` : 'RESULT: all passed');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('FAILED', e && e.stack); killIsolated(); process.exit(1); });
