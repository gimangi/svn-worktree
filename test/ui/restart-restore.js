'use strict';
require('../hide-windows');
/**
 * What survives a restart of the extension host and a window reload.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\restart-restore.js
 *
 * 1. Window reload with a review tab and a task diff tab open: the review comes back with its task, the diff
 *    opens without "The editor could not be opened".
 * 2. A window with a single folder open: adding the first worktree folder turns it into a workspace and VS Code
 *    restarts the extension host. After "새 작업 만들기" the review of the new task is open and the notification
 *    with "채팅에 첨부" is there; the tree never shows "폴더를 scope로 등록" on the way.
 * 3. The same with "에이전트에게 새 작업 맡기기" (VS Code started again on the single folder): the agent runs.
 * 4. Without any scope the tree still shows "폴더를 scope로 등록".
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-restart');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9338;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });

function setup() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: ROOT }, stdio: 'inherit' });
  fs.mkdirSync(ROOT, { recursive: true });
  const demo = path.join(ROOT, 'demo');
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'make-demo.js'), demo], { env: nodeEnv, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  const user = path.join(ROOT, 'ud', 'User');
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'svnwt.svnWatch': false, 'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never', 'chat.commandCenter.enabled': false, 'window.dialogStyle': 'custom', 'files.hotExit': 'off',
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    // "에이전트에게 새 작업 맡기기" (3.) is about the background agent; the default sends a new task to the chat
    'svnwt.reviewAskTarget': 'background',
  }, null, 2));
  // the agent of step 3: one answer, no commands
  fs.writeFileSync(path.join(ROOT, 'fake-lm.json'), JSON.stringify([{ text: '확인했습니다. 할 일이 없습니다.', delayMs: 300 }]));
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  // The demo's task is minutes old: the extension would take it for one Copilot just created and add its worktree
  // folder by itself (autoAddWorktrees), restarting the host in the middle of step 1. Make it an old task.
  for (const t of svc.listTasks()) {
    const r = svc.resolveTask(t.id);
    r.task.createdAt = new Date(Date.now() - 3600 * 1000).toISOString();
    svc._saveTask(r.scope, r.task);
  }
  return { svc, wc: path.join(demo, 'wc') };
}

function launch(folder, home) {
  const env = { ...process.env, SVNWT_FAKE_LM: path.join(ROOT, 'fake-lm.json') };
  if (home) env.SVNWT_HOME = home;
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-restart-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-restart*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function connect({ tree = true } = {}) {
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  await d.init();
  await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
  await sleep(4000);
  await d.command('SVN Worktree: Focus on 작업 View');
  if (tree) await d.waitFor(`document.querySelectorAll('.sidebar .pane-body .monaco-list-row').length > 1`, 30000, 'task tree');
  return { cdp, d };
}

const WATCH = `(() => {
  const body = document.querySelector('.sidebar .pane-body');
  return {
    welcome: !!(body && body.classList.contains('welcome')),
    workspace: /Workspace/.test(document.title),
    rows: document.querySelectorAll('.sidebar .pane-body .monaco-list-row').length,
    toasts: [...document.querySelectorAll('.notifications-toasts .notification-list-item')].map((e) => (e.querySelector('.notification-list-item-message') || {}).textContent + ' [' + [...e.querySelectorAll('.monaco-button')].map((b) => b.textContent).join('|') + ']'),
  };
})()`;

/** Poll the window until `done(state)`; remembers whether the welcome text was ever shown. */
async function watch(d, ms, done) {
  const t0 = Date.now();
  let welcome = false;
  let last = null;
  while (Date.now() - t0 < ms) {
    let s = null;
    try { s = await d.eval(WATCH); } catch (_) { /* the page is busy */ }
    if (s) { last = s; welcome = welcome || s.welcome; if (done && (await done(s))) break; }
    await sleep(80);
  }
  return { welcome, last, ms: Date.now() - t0 };
}

const shot = async (d, name) => {
  try {
    const { data } = await d.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
    fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'shots', `${name}.jpg`), Buffer.from(data, 'base64'));
  } catch (_) { /* diagnostics only */ }
};
/** A button of the task view's title bar ("새 작업 만들기", "에이전트에게 새 작업 맡기기"), then its input box. */
const titleButton = async (d, text) => {
  await d.click('.sidebar .title-actions .action-label, .pane-header .actions .action-label', text);
  await d.waitFor(`(() => { const w = document.querySelector('.quick-input-widget'); const i = w && w.querySelector('input'); return !!i && w.style.display !== 'none' && document.activeElement === i; })()`, 8000, 'input box');
  await sleep(300);
};
const placeholder = (d) => d.eval(`[...document.querySelectorAll('.editor-group-container .editor-pane-placeholder, .editor-group-container .monaco-editor-pane-placeholder')].map((e) => e.textContent).join(' ')`);
const tabs = (d) => d.eval(`[...document.querySelectorAll('.tabs-container .tab')].map((t) => (t.getAttribute('aria-label') || '').split(',')[0])`);

async function main() {
  killIsolated();
  const { svc, wc } = setup();
  const first = svc.listTasks()[0];
  let proc = await launch(wc);
  let { cdp, d } = await connect();
  try {
    // ---------------------------------------------------------------- 1. window reload
    await d.click('.sidebar .pane-body .monaco-list-row', `#${first.no} `);
    await d.webview(`(doc) => !!doc.querySelector('tr.file')`, 20000, `${first.no}-`);
    await d.webview(`(doc) => { doc.querySelector('tr.file').click(); return true; }`, 8000, `${first.no}-`);
    await d.waitFor(`!!document.querySelector('.editor-group-container .monaco-diff-editor .view-line')`, 15000, 'diff');
    await d.command('View: Keep Editor');
    await d.command('Developer: Reload Window');
    await sleep(6000);
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab')].length >= 2`, 30000, 'tabs after reload');
    let err = '';
    for (let i = 0; i < 40; i++) { // the diff is the active tab
      err = await placeholder(d);
      if (err || (await d.eval(`!!document.querySelector('.editor-group-container .monaco-diff-editor .view-line')`))) break;
      await sleep(250);
    }
    check('reload: the task diff tab opens without an error', !err && await d.eval(`!!document.querySelector('.editor-group-container .monaco-diff-editor .view-line')`), err || (await tabs(d)).join(' | '));
    await d.click('.tabs-container .tab', `#${first.no} ${first.title}`);
    let h1 = '';
    try { h1 = await d.webview(`(doc) => (doc.querySelector('h1') || {}).innerText || ''`, 20000, `${first.no}-`); } catch (e) { h1 = `(${e.message})`; }
    check('reload: the review tab is restored with its task', h1.includes(first.title), h1);
    let again = false;
    try {
      await d.webview(`(doc) => { doc.querySelector('tr.file').click(); return true; }`, 8000, `${first.no}-`);
      await d.waitFor(`(() => { const a = document.querySelector('.editor-group-container .tab.active'); return !!a && /↔/.test(a.getAttribute('aria-label') || ''); })()`, 10000, 'diff from the restored review');
      again = true;
    } catch (_) { /* reported below */ }
    check('reload: the restored review still opens a diff', again);
    await d.command('View: Close All Editors');

    // ---------------------------------------------------------------- 2. 새 작업 만들기 in a single-folder window
    await d.command('SVN Worktree: Focus on 작업 View');
    check('before: the window has a single folder open', !(await d.eval(`/Workspace/.test(document.title)`)), await d.eval('document.title'));
    await titleButton(d, '새 작업 만들기');
    await d.type('첫 작업');
    await shot(d, '2-title');
    await d.key('Enter');
    await sleep(900);
    await d.type('단일 폴더 창에서 만든 작업');
    await shot(d, '2-description');
    await d.key('Enter');
    let w = await watch(d, 60000, (s) => s.workspace && s.rows > 1 && s.toasts.some((t) => /채팅에 첨부/.test(t)));
    await shot(d, '2-after');
    const created = svc.listTasks().find((t) => t.title === '첫 작업');
    check('새 작업 만들기: the task was created and the window became a workspace', !!created && w.last.workspace, JSON.stringify({ rows: w.last.rows, ms: w.ms }));
    check('새 작업 만들기: the tree never showed "폴더를 scope로 등록"', !w.welcome);
    check('새 작업 만들기: the notification with "채팅에 첨부" is there after the restart', w.last.toasts.some((t) => /채팅에 첨부/.test(t)), w.last.toasts.join(' / '));
    let review = '';
    try { review = await d.webview(`(doc) => (doc.querySelector('h1') || {}).innerText || ''`, 20000, created.id); } catch (e) { review = `(${e.message})`; }
    check('새 작업 만들기: the review of the new task is open', review.includes('첫 작업'), review);
  } finally {
    try { await Promise.race([cdp.send('Browser.close'), sleep(5000)]); } catch (_) { /* ignore */ }
    cdp.close();
    await sleep(2000);
    killIsolated();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
  }

  // ------------------------------------------------------------------ 3. 새 작업 (에이전트) in a single-folder window
  await sleep(2000);
  proc = await launch(wc);
  ({ cdp, d } = await connect());
  try {
    check('started again: a single folder (worktree folders are not kept)', !(await d.eval(`/Workspace/.test(document.title)`)), await d.eval('document.title'));
    await titleButton(d, '에이전트에게 새 작업 맡기기');
    await d.type('아무것도 하지 말고 확인만');
    await d.key('Enter');
    const agentTask = () => svc.listTasks().find((t) => /확인만/.test(t.title));
    // the run is recorded on the task (agent.lastRunAt) when it ends
    const ran = () => { const t = agentTask(); const a = t && svc.resolveTask(t.id).task.agent; return !!(a && a.lastRunAt && a.state === 'idle'); };
    const w = await watch(d, 90000, (s) => s.workspace && ran());
    const t = agentTask();
    check('새 작업 (에이전트): the agent ran after the restart', ran(), t ? JSON.stringify(svc.resolveTask(t.id).task.agent || null) : 'no task');
    check('새 작업 (에이전트): the tree never showed "폴더를 scope로 등록"', !w.welcome);
    let review = '';
    try { review = await d.webview(`(doc) => (doc.querySelector('h1') || {}).innerText || ''`, 20000, t.id); } catch (e) { review = `(${e.message})`; }
    check('새 작업 (에이전트): the review of the new task is open', review.includes('확인만'), review);
  } finally {
    try { await Promise.race([cdp.send('Browser.close'), sleep(5000)]); } catch (_) { /* ignore */ }
    cdp.close();
    await sleep(2000);
    killIsolated();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
  }

  // ------------------------------------------------------------------ 4. no scope at all: the welcome text is still there
  await sleep(2000);
  const empty = path.join(ROOT, 'home-empty');
  fs.mkdirSync(empty, { recursive: true });
  proc = await launch(wc, empty);
  ({ cdp, d } = await connect({ tree: false }));
  try {
    let text = '';
    for (let i = 0; i < 60 && !/scope로 등록/.test(text); i++) {
      text = await d.eval(`(() => { const b = document.querySelector('.sidebar .pane-body'); return b && b.classList.contains('welcome') ? b.textContent : ''; })()`);
      await sleep(250);
    }
    check('no scope registered: the tree shows "폴더를 scope로 등록"', /scope로 등록/.test(text), text.slice(0, 60));
  } finally {
    try { await Promise.race([cdp.send('Browser.close'), sleep(5000)]); } catch (_) { /* ignore */ }
    cdp.close();
    await sleep(2000);
    killIsolated();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}

main().catch((e) => { console.error('FAILED', e && e.stack); killIsolated(); process.exit(1); });
