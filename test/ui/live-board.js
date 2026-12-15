'use strict';
require('../hide-windows');
/**
 * 로컬 반영 (the 자동 반영 screen, src/ext/livePanel.js) in a real VS Code (hidden desktop), the extension from this
 * working tree.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\live-board.js
 *
 * Three tasks, two of them change Pay.cs, one changes web.config which the user changed too.
 * 1. The tasks go onto the working copy by themselves; rows and the status bar say how much of each.
 * 2. 로컬 반영 보기 → the screen: a column per task and 내 변경, the contested files on top.
 * 3. A click on a waiting cell moves that file to the task.
 * 4. 이 작업만 반영 → the other tasks are out; 모두 반영 → as it was.
 * 5. A task picked for a file the user changed: the user's version goes to the 보관본 list, and comes back (the copy
 *    leaves the list).
 * 6. 로컬에서 빼기 / 다시 반영 from the column.
 * 7. Six more tasks while the screen is open: their columns appear by themselves, narrow; scrolled sideways the file
 *    names stay; *충돌 n* shows the contested files alone.
 * 8. A second scope, named unlike its folder: the screen stays the first scope's; 전체 로컬 반영 보기 shows both under
 *    their scope names.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-liveboard');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9347;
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
  for (const x of ['Web/Pay.cs', 'Web/Views/PayView.cshtml', 'Web/Log.cs', 'Web/web.config', 'Web/Mail/Mail.html']) W(path.join(trunk, ...x.split('/')), `${x} base\r\n`);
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
  const T2 = await mk('로그 정리', { 'Web/Pay.cs': 'Pay two\r\n', 'Web/Log.cs': 'Log two\r\n', 'Web/web.config': 'config two\r\n' });
  const T3 = await mk('메일 템플릿', { 'Web/Mail/Mail.html': 'mail three\r\n', 'Web/Mail/Mailer.cs': 'mailer three\r\n' });
  W(path.join(trunk, 'Web', 'web.config'), 'config mine\r\n');
  return { svc, scope, trunk, T1, T2, T3, mk, svn, wc };
}

function launch(folder) {
  const env = { ...process.env, SVNWT_NO_HOUSEKEEPING: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-liveboard-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-liveboard*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { scope, trunk, T1, T2, T3, mk, svc, svn, wc } = await setup();
  const { createLive } = require('../../src/core/live');
  const { Service } = require('../../src/core/service');
  const live = createLive(new Service());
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
  const ROW = '.sidebar .pane-body .monaco-list-row';
  const rows = () => d.eval(`[...document.querySelectorAll(${JSON.stringify(ROW)})].map((r) => (r.querySelector('.label-name') || r).textContent.trim() + ' | ' + ((r.querySelector('.label-description') || {}).textContent || '').trim())`);
  const bar = () => d.eval(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.getAttribute('aria-label') || e.textContent).filter((t) => /#\\d/.test(t)).join(' ; ')`);
  // the screen: what it draws, and a click on one of its buttons
  const page = (fnSrc) => d.webview(fnSrc, 15000, 'live:board');
  const cells = () => page(`(doc) => [...doc.querySelectorAll('tbody tr')].map((tr) => tr.querySelector('.fname b').textContent + (tr.classList.contains('contested') ? '!' : '') + ' ' + [...tr.querySelectorAll('td:not(.file)')].map((td) => { const e = td.firstElementChild; return !e ? '.' : e.classList.contains('none') ? '-' : e.classList.contains('on') ? (e.querySelector('path').getAttribute('d').startsWith('M3.5 8.5') ? 'O' : 'o') : '?'; }).join(''))`);
  const press = async (sel) => {
    const ok = await page(`(doc) => { const e = doc.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; }`);
    if (!ok) throw new Error(`not on the screen: ${sel}`);
    await page(`(doc) => !doc.body.classList.contains('busy') || undefined`, 30000);
    await sleep(300);
  };
  const noteText = () => page(`(doc) => (doc.querySelector('.note') || { textContent: '' }).textContent`);
  const cell = (T, rel, act = 'pick') => `[data-act="${act}"][data-task="${T.id}"][data-rel="${rel}"]`;
  const head = (T, act) => `th [data-act="${act}"][data-task="${T.id}"]`;
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');

    // ---------------------------------------------------------------- 1. by themselves
    await until('the tasks are on the working copy', () => R('Web/Pay.cs') === 'Pay one\r\n' && R('Web/Log.cs') === 'Log two\r\n' && R('Web/Mail/Mailer.cs') === 'mailer three\r\n', 60000);
    await until('the rows say so', async () => (await rows()).some((x) => /일부 반영 1\/3/.test(x)));
    const list = await rows();
    const sb = await until('status bar', async () => { const t = await bar(); return /#1/.test(t) && t; });
    await shot('1-tree');
    check('three tasks go in by themselves; the one whose files collide is in without them (rows, status bar)',
      R('Web/web.config') === 'config mine\r\n' && list.some((x) => /결제 수정 \| .*로컬 반영됨/.test(x)) && list.some((x) => /로그 정리 \| .*일부 반영 1\/3/.test(x)) && /#1 #2 #3/.test(sb), `${JSON.stringify(list)} ${sb}`);

    // ---------------------------------------------------------------- 2. the screen
    await d.command('SVN Worktree: 로컬 반영 보기');
    await page(`(doc) => doc.querySelectorAll('tbody tr').length === 6 || undefined`, 30000);
    await sleep(500);
    const first = await cells();
    const heads = await page(`(doc) => [...doc.querySelectorAll('thead th')].map((th) => th.textContent.replace(/\\s+/g, ' ').trim())`);
    const tabs = () => d.eval(`[...document.querySelectorAll('.tabs-container .tab .label-name')].map((e) => e.textContent.trim())`);
    const tab2 = await tabs();
    const words = await page(`(doc) => doc.body.textContent.replace(/\\s+/g, ' ') + ' ' + [...doc.querySelectorAll('[title]')].map((e) => e.title).join(' ')`);
    check('the screen is the scope\'s, named in its tab; no how-to wording on it', tab2.includes('로컬 반영: trunk') && !/누르면|여기에 표시/.test(words), `${JSON.stringify(tab2)} ${/누르면[^ ]* [^ ]*|여기에 표시/.exec(words) || ''}`);
    const tiles = await page(`(doc) => [...doc.querySelectorAll('.tile')].map((t) => t.textContent.replace(/\\s+/g, ' ').trim())`);
    await shot('2-board');
    check('the screen: a column per task and 내 변경, contested files on top, who has which file',
      JSON.stringify(first) === JSON.stringify(['Pay.cs! O?..', 'web.config! .?.o', 'Log.cs .O..', 'Mail.html ..O.', 'Mailer.cs ..O.', 'PayView.cshtml O...'])
      && /#1 결제 수정 반영됨 2/.test(heads[1]) && /#2 로그 정리 일부 반영 1\/3/.test(heads[2]) && /내 변경/.test(heads[4]) && /^3/.test(tiles[0]) && /^2/.test(tiles[2]),
      `${JSON.stringify(first)} ${JSON.stringify(heads)} ${JSON.stringify(tiles)}`);

    // ---------------------------------------------------------------- 3. pick a task for a file
    await press(cell(T2, 'Web/Pay.cs'));
    const afterPick = await cells();
    const n3 = await noteText();
    await shot('3-picked');
    check('a click on the waiting cell moves that file alone to the task',
      R('Web/Pay.cs') === 'Pay two\r\n' && R('Web/Views/PayView.cshtml') === 'view one\r\n' && afterPick[0] === 'Pay.cs! ?O..' && /Pay\.cs: #2 작업으로 반영했습니다/.test(n3), `${JSON.stringify(afterPick)} ${n3}`);

    // ---------------------------------------------------------------- 4. one task alone
    await press(head(T3, 'solo'));
    const solo = await cells();
    const banner = await page(`(doc) => (doc.querySelector('.banner') || { textContent: '' }).textContent`);
    await shot('4-solo');
    const soloOk = R('Web/Pay.cs') === 'Web/Pay.cs base\r\n' && R('Web/Mail/Mail.html') === 'mail three\r\n' && /#3 메일 템플릿 작업만 반영 중입니다/.test(banner) && solo.every((x) => !/O/.test(x.split(' ')[1].slice(0, 2)));
    await press('.banner [data-act="soloOff"]');
    check('이 작업만 반영: the other tasks are out; 모두 반영: as it was, the picked file too',
      soloOk && R('Web/Pay.cs') === 'Pay two\r\n' && R('Web/Views/PayView.cshtml') === 'view one\r\n' && R('Web/Log.cs') === 'Log two\r\n', `${JSON.stringify(solo)} ${banner} ${R('Web/Pay.cs')}`);

    // ---------------------------------------------------------------- 5. a file the user changed
    await press(cell(T2, 'Web/web.config'));
    const n5 = await noteText();
    const saved = (await cells()).find((x) => x.startsWith('web.config'));
    await shot('5-local-saved');
    const took = R('Web/web.config') === 'config two\r\n' && /내 변경은 보관본에 있습니다/.test(n5);
    const savedRow = await until('보관본 row', async () => (await rows()).some((x) => /^보관본 \| 1개/.test(x))).catch(() => false);
    await press(`[data-act="pickLocal"][data-rel="Web/web.config"]`);
    check('a task picked for a file the user changed: the user\'s version is kept and comes back with one click',
      took && saved === 'web.config! .O.?' && savedRow && R('Web/web.config') === 'config mine\r\n' && /내 변경으로 되돌렸습니다/.test(await noteText()) && !(await rows()).some((x) => /^보관본/.test(x)),
      `${n5} ${saved} ${R('Web/web.config')} ${JSON.stringify(await rows())}`);

    // ---------------------------------------------------------------- 6. take out / put back
    await press(head(T1, 'takeBack'));
    const out = live.taskState(T1.id);
    const outRows = await rows();
    await shot('6-out');
    const outOk = R('Web/Views/PayView.cshtml') === 'Web/Views/PayView.cshtml base\r\n' && out && out.state === 'out' && out.by === 'user' && outRows.some((x) => /결제 수정 \| .*로컬에서 뺌/.test(x));
    await press(head(T1, 'putBack'));
    check('로컬에서 빼기 / 다시 반영 from the column', outOk && R('Web/Views/PayView.cshtml') === 'view one\r\n' && R('Web/Pay.cs') === 'Pay two\r\n', `${JSON.stringify(out)} ${JSON.stringify(outRows)}`);
    await shot('7-end');
    void scope;

    // ---------------------------------------------------------------- 7. more tasks
    const names = ['주문 조회', '권한 정리', '배치 수정', '로그인 화면', '통계 쿼리', '알림 설정'];
    for (let i = 0; i < names.length; i++) await mk(names[i], { [`Web/Area${i}/File${i}.cs`]: `f${i}\r\n`, ...(i % 2 ? { 'Web/Pay.cs': `Pay ${i}\r\n` } : { 'Web/Log.cs': `Log ${i}\r\n` }) });
    await page(`(doc) => doc.querySelectorAll('thead th').length >= 10 && doc.querySelectorAll('tbody tr').length === 12 || undefined`, 60000);
    await sleep(1500);
    const geo = () => page(`(doc) => { const w = doc.querySelector('.wrap'); const f = doc.querySelector('tbody td.file'); const h = doc.querySelector('thead th:nth-child(2)'); return { compact: doc.querySelector('table').classList.contains('compact'), scrollW: w.scrollWidth, clientW: w.clientWidth, left: Math.round(f.getBoundingClientRect().left - w.getBoundingClientRect().left), headTop: Math.round(h.getBoundingClientRect().top - w.getBoundingClientRect().top), cols: doc.querySelectorAll('thead th').length, bodyW: doc.documentElement.scrollWidth, winW: doc.documentElement.clientWidth }; }`);
    const g0 = await geo();
    await shot('8-many');
    await page(`(doc) => { const w = doc.querySelector('.wrap'); w.scrollLeft = w.scrollWidth; w.scrollTop = 40; return true; }`);
    await sleep(400);
    const g1 = await geo();
    await shot('9-many-scrolled');
    await page(`(doc) => { doc.querySelector('[data-view="contested"]').click(); return true; }`);
    await sleep(300);
    const contestedOnly = await cells();
    await shot('10-contested-only');
    check('nine tasks: columns appear by themselves and get narrow, the page does not grow sideways, file names and headers stay while the table scrolls, 충돌 n filters',
      g0.cols === 11 && g0.compact && g0.bodyW <= g0.winW && g1.left <= 1 && g1.headTop <= 1 && contestedOnly.length === 3 && contestedOnly.every((x) => /!/.test(x)), `${JSON.stringify(g0)} ${JSON.stringify(g1)} ${JSON.stringify(contestedOnly)}`);

    // ---------------------------------------------------------------- 8. a second scope
    const rel = path.join(wc, 'rel');
    W(path.join(rel, 'Api', 'Order.cs'), 'order base\r\n');
    svn('add', rel);
    svn('commit', '-m', 'rel', rel);
    svn('update', rel);
    const erp = (await svc.initScope(rel, { name: 'erp' })).scope;
    const U1 = await svc.createTask(erp.id, { title: '주문 API' });
    W(path.join(U1.workPath, 'Api', 'Order.cs'), 'order one\r\n');
    await until('the task of the second scope is on its working copy', () => { try { return fs.readFileSync(path.join(rel, 'Api', 'Order.cs'), 'utf8') === 'order one\r\n'; } catch (_) { return false; } }, 90000);
    await sleep(1500);
    const stay = await page(`(doc) => ({ h2: [...doc.querySelectorAll('h2')].map((e) => e.textContent), heads: doc.querySelectorAll('thead th').length })`);
    const tabStay = await tabs();
    await d.command('SVN Worktree: 전체 로컬 반영 보기');
    await page(`(doc) => doc.querySelectorAll('h2').length === 2 || undefined`, 30000);
    await sleep(500);
    const both = await page(`(doc) => [...doc.querySelectorAll('h2')].map((e) => e.textContent)`);
    const tabAll = await tabs();
    await shot('11-all-scopes');
    check('a second scope: the open screen stays its scope\'s; 전체 로컬 반영 보기 shows both, under the scope names (not the folder\'s)',
      stay.h2.length === 0 && stay.heads === 11 && tabStay.includes('로컬 반영: trunk') && JSON.stringify(both.slice().sort()) === JSON.stringify(['erp', 'trunk']) && tabAll.includes('로컬 반영') && !tabAll.includes('로컬 반영: trunk'),
      `${JSON.stringify(stay)} ${JSON.stringify(tabStay)} ${JSON.stringify(both)} ${JSON.stringify(tabAll)}`);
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
