'use strict';
require('../hide-windows');
/**
 * 커밋 준비됨 while 자동 반영 has the tasks on the working copy, in a real VS Code (hidden desktop), the extension from
 * this working tree.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\\ui\\live-commit.js
 *
 * Two tasks that both change Pay.cs (the first one has it), and a local change of the user's in no task.
 * 1. Both are on the working copy, each in its changelist.
 * 2. The first one is whole there: 커밋 준비됨 by itself, nothing pressed, nothing set aside, no notification; row,
 *    로컬 반영 screen and review say so, and there is no 커밋 준비 / 커밋 준비 취소 / commit message to press.
 * 3. The second one is not (Pay.cs): its review offers *이 작업 파일로 반영*, asked once → it is whole and 커밋 준비됨,
 *    the first one waits for Pay.cs and is not any more.
 * 4. Its changelist committed with svn (as TortoiseSVN does): the window finds it and says 커밋 완료, by itself.
 * 5. The first task is behind the SVN base now and Pay.cs changed there: rebase 필요 instead of 커밋 준비됨.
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
    await svc.commitTask(t.id, title); // as an agent leaves it: the review shows what is committed to git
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

    // ---------------------------------------------------------------- 2. 커밋 준비됨 by itself
    await until('#1 marked', () => !!task(T1).prepared, 60000);
    await d.command('SVN Worktree: 로컬 반영 보기');
    await page(`(doc) => doc.querySelectorAll('tbody tr').length >= 3 || undefined`, 30000);
    const r2 = await until('the row', async () => { const r = await rows(); return r.some((x) => /결제 수정 \| .*커밋 준비됨/.test(x)) && r; });
    const h2 = await until('the screen', async () => { const h = await heads(); return h.some((x) => /#1 .*커밋 준비됨 2/.test(x)) && h; });
    const t2 = await toasts();
    await shot('2-ready');
    const c2 = cls();
    const { taskRow, scopeWcState } = require('../../src/ext/taskRow');
    const ctx = (T) => { const sv = new Service(); const { scope, task: t } = sv.resolveTask(T.id); return taskRow(sv, scope, t, sv.listTasks(), scopeWcState(sv, scope.id)).contextValue; };
    // the record is read from another process here: not while the window writes it
    const x2 = await until('the menus', () => { const a = [ctx(T1), ctx(T2)]; return /\.live\.ready/.test(a[0]) && /\.live$/.test(a[1]) && a; }).catch(() => [ctx(T1), ctx(T2)]);
    check('a task whole on the working copy is 커밋 준비됨 by itself: nothing pressed, set aside or told; row and screen say so, the other task is 일부 반영',
      JSON.stringify(c2) === JSON.stringify(c1) && R('Web/Log.cs') === 'Log two\r\n' && R('Web/web.config') === 'config mine\r\n' && !new Service().pendingCommits().length
      && !t2.some((x) => /커밋 준비/.test(x)) && !task(T2).prepared
      && h2.some((x) => /#1 .*커밋 준비됨 2/.test(x) && !/commit/i.test(x.slice(x.indexOf('[')))) && h2.some((x) => /#2 .*일부 반영 1\/2 .*\[.*win/.test(x) && !/commit/i.test(x.slice(x.indexOf('['))))
      && r2.some((x) => /로그 정리 \| .*일부 반영 1\/2/.test(x)) && /\.live\.ready/.test(x2[0]) && /\.live$/.test(x2[1]),
      `${JSON.stringify(c2)} ${JSON.stringify(t2)} ${JSON.stringify(r2)} ${JSON.stringify(h2)} ${x2.join(' ')}`);

    // the review says which changelist, and has nothing to press for the commit
    const next = (T) => d.webview(`(doc) => { const n = doc.querySelector('.next'); return n ? { text: n.textContent.replace(/\\s+/g, ' ').trim(), buttons: [...n.querySelectorAll('button, a')].map((b) => b.textContent.trim()) } : null; }`, 5000, T.id).catch(() => null);
    await click(`th [data-act="openReview"][data-task="${T1.id}"]`);
    const rv = await until('the review', async () => { const v = await next(T1); return v && /커밋 준비됨/.test(v.text) && v; }, 30000);
    await shot('2-review');
    check('the review of such a task: 커밋 준비됨 with its changelist, no 커밋 준비 / 커밋 준비 취소 / 커밋 메시지 to press',
      rv.text.includes(`changelist ${T1.changelist}, 파일 2개`) && rv.buttons.includes('로컬 반영 보기') && !rv.buttons.some((b) => /커밋 준비|커밋 메시지/.test(b)) && !/빼 둔|빼 두/.test(rv.text), JSON.stringify(rv));

    // ---------------------------------------------------------------- 3. not whole: one thing to do
    await d.command('SVN Worktree: 로컬 반영 보기');
    await page(`(doc) => doc.querySelectorAll('tbody tr').length >= 3 || undefined`, 30000);
    await click(`th [data-act="openReview"][data-task="${T2.id}"]`);
    const rv3 = await until('the review of #2', async () => { const v = await next(T2); return v && v.buttons.includes('이 작업 파일로 반영') && v; }, 30000);
    await d.webview(`(doc) => { doc.querySelector('.next [data-cmd="liveTake"]').click(); return true; }`, 5000, T2.id);
    await d.waitFor(`!!document.querySelector('.monaco-dialog-box')`, 30000, 'the question about the overlapping file');
    const q3 = await dialog();
    const b3 = await dialogButtons();
    await shot('3-overlap');
    await d.click('.monaco-dialog-box .dialog-buttons .monaco-button', '이 작업 파일로 반영');
    await until('#2 marked', () => !!task(T2).prepared, 60000);
    const r3 = await until('the rows', async () => { const r = await rows(); return r.some((x) => /로그 정리 \| .*커밋 준비됨/.test(x)) && r.some((x) => /결제 수정 \| .*일부 반영 1\/2/.test(x)) && r; });
    const c3 = cls();
    await shot('3-picked');
    check('a task that is not whole: its review offers 이 작업 파일로 반영, one question naming the file → it is 커밋 준비됨, the other one waits and is not',
      !/커밋 준비됨/.test(rv3.text) && !rv3.buttons.includes('커밋 준비')
      && /#2: working copy에 이 작업 내용이 아닌 파일 1개가 있습니다/.test(q3) && /#1 작업이 반영 중: Pay\.cs/.test(q3) && b3.includes('이 작업 파일로 반영') && b3.includes('로컬 반영 보기')
      && R('Web/Pay.cs') === 'Pay two\r\n' && !task(T1).prepared && JSON.stringify(c3[T2.changelist]) === JSON.stringify(['M Log.cs', 'M Pay.cs']) && JSON.stringify(c3[T1.changelist]) === JSON.stringify(['M PayView.cshtml']),
      `${JSON.stringify(rv3)} ${q3} ${JSON.stringify(b3)} ${JSON.stringify(c3)} ${JSON.stringify(r3)}`);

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

    // ---------------------------------------------------------------- 5. behind, and its file changed in SVN: rebase 필요
    const r5 = await until('the row of #1', async () => { const r = await rows(); return r.some((x) => /결제 수정 \| .*rebase 필요/.test(x)) && r; }, 60000);
    await d.command('SVN Worktree: 로컬 반영 보기');
    const h5 = await until('the screen', async () => { const h = await heads().catch(() => []); return h.some((x) => /#1 .*rebase 필요/.test(x)) && h; }, 30000);
    await click(`th [data-act="openReview"][data-task="${T1.id}"]`);
    const rv5 = await until('the review of #1', async () => { const v = await next(T1); return v && /rebase 필요/.test(v.text) && v; }, 30000);
    await shot('5-behind');
    check('a task whose file changed in SVN since it began is not 커밋 준비됨: row, screen and review say rebase 필요 and offer the rebase',
      !task(T1).prepared && h5.some((x) => /#1 .*rebase 필요 .*\[.*rebase/.test(x)) && /SVN에서 변경된 파일 1개와 겹칩니다 \(Pay\.cs\)/.test(rv5.text) && rv5.buttons[0] === 'rebase',
      `${JSON.stringify(r5)} ${JSON.stringify(h5)} ${JSON.stringify(rv5)}`);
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
