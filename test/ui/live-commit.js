'use strict';
require('../hide-windows');
/**
 * 커밋 준비 while 자동 반영 has the tasks on the working copy, in a real VS Code (hidden desktop), the extension from
 * this working tree.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\\ui\\live-commit.js
 *
 * Two tasks that both change Pay.cs (the first one has it), and a local change of the user's in no task.
 * 1. Both are on the working copy, each in its changelist.
 * 2. 커밋 준비 of the first one from the 로컬 반영 screen: nothing is set aside, row / screen / review say 커밋 준비됨,
 *    the commit message is offered, one notification.
 * 3. 커밋 준비 of the second one: asked about Pay.cs (the first task has it); *이 작업 파일로 반영* → it is whole and
 *    prepared, the first one waits for Pay.cs and is not prepared any more.
 * 4. Its changelist committed with svn (as TortoiseSVN does): the window finds it and says 커밋 완료, by itself.
 * 5. 커밋 준비 취소 of a prepared task takes only the mark: its files stay.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-livecommit');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9349;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

async function setup() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: ROOT }, stdio: 'inherit' });
  fs.mkdirSync(ROOT, { recursive: true });
  const SVN = (await require('../../src/core/env').detect(true)).svn.path;
  const svn = (...a) => execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const trunk = path.join(wc, 'trunk');
  for (const x of ['Web/Pay.cs', 'Web/Views/PayView.cshtml', 'Web/Log.cs', 'Web/web.config']) W(path.join(trunk, ...x.split('/')), `${x} base\r\n`);
  svn('add', trunk);
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const user = path.join(ROOT, 'ud', 'User');
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'svnwt.svnWatch': false, 'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never', 'chat.commandCenter.enabled': false, 'window.dialogStyle': 'custom', 'files.hotExit': 'off',
    'workbench.secondarySideBar.defaultVisibility': 'hidden', 'svnwt.autoAddWorktrees': 'never',
  }, null, 2));
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  const scope = (await svc.initScope(trunk)).scope;
  const mk = async (title, files) => {
    const t = await svc.createTask(scope.id, { title });
    for (const [rel, text] of Object.entries(files)) W(path.join(t.workPath, ...rel.split('/')), text);
    const x = svc.resolveTask(t.id); // not "just created by Copilot": no worktree folder added, no host restart
    x.task.createdAt = new Date(Date.now() - 3600 * 1000).toISOString();
    svc._saveTask(x.scope, x.task);
    return t;
  };
  const T1 = await mk('결제 수정', { 'Web/Pay.cs': 'Pay one\r\n', 'Web/Views/PayView.cshtml': 'view one\r\n' });
  const T2 = await mk('로그 정리', { 'Web/Pay.cs': 'Pay two\r\n', 'Web/Log.cs': 'Log two\r\n' });
  W(path.join(trunk, 'Web', 'web.config'), 'config mine\r\n');
  return { svc, scope, trunk, T1, T2, svn, wc };
}

function launch(folder) {
  const env = { ...process.env, SVNWT_NO_HOUSEKEEPING: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-livecommit-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-livecommit*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { trunk, T1, T2, svn } = await setup();
  const { Service } = require('../../src/core/service');
  const task = (T) => new Service().resolveTask(T.id).task;
  const proc = await launch(trunk);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  const shot = async (n) => {
    try {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'shots', `${n}.png`), Buffer.from(data, 'base64'));
    } catch (_) { /* diagnostics only */ }
  };
  const R = (rel) => { try { return fs.readFileSync(path.join(trunk, ...rel.split('/')), 'utf8'); } catch (_) { return null; } };
  const until = async (what, fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(250); } };
  /** { changelist: [file names] } of the working copy; '' = in no changelist */
  const cls = () => {
    const out = {};
    let cl = '';
    for (const l of svn('status', trunk).split(/\r?\n/)) {
      const m = /^--- .*'(.+)':$/.exec(l);
      if (m) { cl = m[1]; continue; }
      if (l.trim()) (out[cl] = out[cl] || []).push(`${l[0]} ${path.basename(l.slice(8))}`);
    }
    for (const k of Object.keys(out)) out[k].sort();
    return out;
  };
  const ROW = '.sidebar .pane-body .monaco-list-row';
  const rows = () => d.eval(`[...document.querySelectorAll(${JSON.stringify(ROW)})].map((r) => (r.querySelector('.label-name') || r).textContent.trim() + ' | ' + ((r.querySelector('.label-description') || {}).textContent || '').trim())`);
  const page = (fnSrc, ms = 15000) => d.webview(fnSrc, ms, 'live:board');
  const heads = () => page(`(doc) => [...doc.querySelectorAll('thead th')].map((th) => th.textContent.replace(/\\s+/g, ' ').trim() + ' [' + [...th.querySelectorAll('[data-act]')].map((b) => b.dataset.act).join(',') + ']')`);
  const click = async (sel) => { if (!(await page(`(doc) => { const e = doc.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; }`))) throw new Error(`not on the screen: ${sel}`); };
  const idle = () => page(`(doc) => !doc.body.classList.contains('busy') || undefined`, 60000);
  const head = (T, act) => `th [data-act="${act}"][data-task="${T.id}"]`;
  const dialog = () => d.eval(`[...document.querySelectorAll('.monaco-dialog-box .dialog-message-text, .monaco-dialog-box .dialog-message-detail')].map((e) => e.textContent.trim()).join(' / ')`);
  const dialogButtons = () => d.eval(`[...document.querySelectorAll('.monaco-dialog-box .dialog-buttons .monaco-button')].map((e) => e.textContent.trim())`);
  const toasts = () => d.notifications();
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');

    // ---------------------------------------------------------------- 1. each task in its changelist
    await until('the tasks are on the working copy', () => R('Web/Pay.cs') === 'Pay one\r\n' && R('Web/Log.cs') === 'Log two\r\n', 60000);
    const c1 = await until('changelists', () => { const c = cls(); return c[T1.changelist] && c[T2.changelist] && c; });
    check('both tasks are on the working copy, each in its changelist; the local change of the user is in none',
      JSON.stringify(c1[T1.changelist]) === JSON.stringify(['M Pay.cs', 'M PayView.cshtml']) && JSON.stringify(c1[T2.changelist]) === JSON.stringify(['M Log.cs']) && JSON.stringify(c1['']) === JSON.stringify(['M web.config']), JSON.stringify(c1));

    // ---------------------------------------------------------------- 2. 커밋 준비: nothing set aside
    await d.command('SVN Worktree: 로컬 반영 보기');
    await page(`(doc) => doc.querySelectorAll('tbody tr').length >= 3 || undefined`, 30000);
    await click(head(T1, 'commit'));
    await until('#1 prepared', () => !!task(T1).prepared, 60000);
    await idle();
    const t2 = await until('the notification', async () => { const t = await toasts(); return t.some((x) => /#1 커밋 준비됨/.test(x)) && t; });
    const r2 = await until('the row', async () => { const r = await rows(); return r.some((x) => /결제 수정 \| 커밋 준비됨/.test(x)) && r; });
    const h2 = await heads();
    await shot('2-prepared');
    const c2 = cls();
    check('커밋 준비 with 자동 반영: nothing set aside, the other task and the local change stay; row, screen and one notification say 커밋 준비됨',
      JSON.stringify(c2) === JSON.stringify(c1) && R('Web/Log.cs') === 'Log two\r\n' && R('Web/web.config') === 'config mine\r\n' && !new Service().pendingCommits().length
      && t2.filter((x) => /커밋 준비됨/.test(x)).length === 1 && t2.some((x) => x.includes(`changelist ${T1.changelist}`) && /파일 2개/.test(x))
      && h2.some((x) => /#1 .*커밋 준비됨 2 .*\[.*cancelCommit/.test(x)) && h2.some((x) => /#2 .*\[.*commit,/.test(x)),
      `${JSON.stringify(t2)} ${JSON.stringify(r2)} ${JSON.stringify(h2)}`);

    // the review says what to commit, with the message to copy
    await d.command('Notifications: Clear All Notifications');
    await click(`th [data-act="openReview"][data-task="${T1.id}"]`);
    const rv = await until('the review', async () => {
      const t = await d.webview(`(doc) => { const n = doc.querySelector('.next'); return n ? n.textContent.replace(/\\s+/g, ' ').trim() : ''; }`, 5000, T1.id).catch(() => '');
      return /커밋 준비됨/.test(t) && t;
    }, 30000);
    await shot('2-review');
    check('the review of a prepared task: which changelist to commit, 커밋 메시지 복사, 커밋 준비 취소',
      rv.includes(`changelist ${T1.changelist} 파일 2개를 커밋하세요`) && /커밋 메시지 복사/.test(rv) && /커밋 준비 취소/.test(rv) && /로컬 반영 보기/.test(rv) && !/빼 둔|빼 두/.test(rv), rv);

    // ---------------------------------------------------------------- 3. an overlapping file: asked, picked
    await d.command('SVN Worktree: 로컬 반영 보기');
    await page(`(doc) => doc.querySelectorAll('tbody tr').length >= 3 || undefined`, 30000);
    await click(head(T2, 'commit'));
    await d.waitFor(`!!document.querySelector('.monaco-dialog-box')`, 30000, 'the question about the overlapping file');
    const q3 = await dialog();
    const b3 = await dialogButtons();
    await shot('3-overlap');
    await d.click('.monaco-dialog-box .dialog-buttons .monaco-button', '이 작업 파일로 반영');
    await until('#2 prepared', () => !!task(T2).prepared, 60000);
    await idle();
    const r3 = await until('the rows', async () => { const r = await rows(); return r.some((x) => /로그 정리 \| 커밋 준비됨/.test(x)) && r; });
    const c3 = cls();
    await shot('3-picked');
    check('a file another task has: one question naming it; 이 작업 파일로 반영 → this task is whole and prepared, the other one waits and is not prepared',
      /#2: working copy에 이 작업 내용이 아닌 파일 1개가 있습니다/.test(q3) && /#1 작업이 반영 중: Pay\.cs/.test(q3) && b3.includes('이 작업 파일로 반영') && b3.includes('로컬 반영 보기')
      && R('Web/Pay.cs') === 'Pay two\r\n' && !task(T1).prepared && JSON.stringify(c3[T2.changelist]) === JSON.stringify(['M Log.cs', 'M Pay.cs']) && JSON.stringify(c3[T1.changelist]) === JSON.stringify(['M PayView.cshtml'])
      && r3.some((x) => /결제 수정 \| .*일부 반영 1\/2/.test(x)), `${q3} ${JSON.stringify(b3)} ${JSON.stringify(c3)} ${JSON.stringify(r3)}`);

    // ---------------------------------------------------------------- 4. committed in an SVN client
    await d.command('Notifications: Clear All Notifications');
    svn('commit', '--changelist', T2.changelist, '-m', 'two', trunk);
    await until('#2 committed', () => task(T2).status === 'committed', 60000);
    const t4 = await until('told', async () => { const t = await toasts(); return t.some((x) => /#2/.test(x) && /커밋/.test(x)) && t; }, 30000);
    const r4 = await until('the row', async () => { const r = await rows(); return r.some((x) => /로그 정리 \| .*커밋 완료/.test(x)) && r; });
    await until('#1 has Pay.cs again', () => /\r\n/.test(R('Web/Pay.cs') || '') && (cls()[T1.changelist] || []).length >= 1, 30000);
    await shot('4-committed');
    check('its changelist committed with svn: found by the window without anything asked, told once; the local change is still there',
      t4.filter((x) => /#2/.test(x)).length === 1 && R('Web/Log.cs') === 'Log two\r\n' && R('Web/web.config') === 'config mine\r\n' && !cls()[T2.changelist], `${JSON.stringify(t4)} ${JSON.stringify(r4)} ${JSON.stringify(cls())}`);

    // ---------------------------------------------------------------- 5. 커밋 준비 취소: only the mark
    await d.command('Notifications: Clear All Notifications');
    await d.command('SVN Worktree: 로컬 반영 보기');
    await page(`(doc) => doc.querySelectorAll('tbody tr').length >= 1 || undefined`, 30000);
    const before = { pay: R('Web/Pay.cs'), view: R('Web/Views/PayView.cshtml') };
    await click(head(T1, 'commit'));
    // #1 is behind the base now (Pay.cs changed in SVN with #2's commit): said, not prepared
    await d.waitFor(`!!document.querySelector('.monaco-dialog-box')`, 30000, 'the question about the base');
    const q5 = await dialog();
    const b5 = await dialogButtons();
    await shot('5-behind');
    await d.key('Escape');
    await idle();
    check('a task whose file changed in SVN since it began: rebase is offered, it is not prepared and its files stay',
      /#1: 작업을 시작한 뒤 SVN에서 변경된 파일 1개가 있습니다 \(Pay\.cs\)/.test(q5) && b5.includes('rebase 후 커밋 준비') && !task(T1).prepared && R('Web/Views/PayView.cshtml') === before.view, `${q5} ${JSON.stringify(b5)}`);
  } catch (e) {
    await shot('error');
    check('ran to the end', false, e.message.split('\n')[0]);
  } finally {
    try { await Promise.race([cdp.send('Browser.close'), sleep(5000)]); } catch (_) { /* ignore */ }
    cdp.close();
    await sleep(2000);
    killIsolated();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
  }
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed · shots: ${path.join(ROOT, 'shots')}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); killIsolated(); process.exit(1); });
