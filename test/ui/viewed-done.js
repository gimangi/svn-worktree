'use strict';
require('../hide-windows');
/**
 * The end of a second look: every file was 확인됨, the agent changed something after a review comment, and the user
 * reads what changed in the diff. The moment everything is read again "모두 확인했습니다" comes up in the diff
 * (test/ui/viewed.js has the marks themselves and the question after going around all files).
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\viewed-done.js
 *
 * 1. A commit to one block of a marked file, read with Alt+Shift+↓: "모두 확인했습니다" at once (not after going
 *    around the files); Alt+↓ takes it away and moves on, and it is not asked again.
 * 2. The diff stays in front while the agent works: an uncommitted change to a file 확인됨 is an unread block (not
 *    one the mark covers); the commit shows in the diff without leaving it, read with Alt+Shift+↑: asked at once.
 *    A block read before its commit counts: the commit completes the task while nobody moves in the diff, so the
 *    status bar says 모두 확인했습니다 and the next Alt+↓ asks (no list under someone typing elsewhere). Also when
 *    the commit was made with git itself (no event: seen at the next move in the diff).
 * 3. A file 변경됨 with nothing left to read (the commit took a block away), not in front: Alt+Shift+↓ marks it
 *    and asks.
 * 4. The last block confirmed by hand (Space): asked at once; Enter closes the review.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-viewed-done');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9349;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });

const NOTE = 'app/docs/note.txt';
const EXTRA = 'app/src/extra.cpp';
const LONG = 'app/src/long.cpp';
const MAIN = 'app/src/main.cpp';
const LONG_LINES = 150; // far more than a screen: its three blocks (lines 3, 75-77, 145) are never on screen together

const rmrf = (p) => spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: p }, stdio: 'inherit' });

async function setup() {
  rmrf(ROOT);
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
    'workbench.secondarySideBar.defaultVisibility': 'hidden', 'svnwt.autoAddWorktrees': 'never', 'svnwt.localApply.live': false,
  }, null, 2));
  const { Service } = require('../../src/core/service');
  const viewed = require('../../src/core/viewed');
  const svc = new Service();
  const task = svc.listTasks()[0];
  const x = svc.resolveTask(task.id);
  x.task.createdAt = new Date(Date.now() - 3600 * 1000).toISOString(); // not "just created": no worktree folder added
  svc._saveTask(x.scope, x.task);
  const wc = path.join(demo, 'wc');
  const tools = await require('../../src/core/env').detect(true);
  const svn = (...args) => execFileSync(tools.svn.path, ['--non-interactive', ...args], { encoding: 'utf8', windowsHide: true });
  const longLines = Array.from({ length: LONG_LINES }, (_, i) => `int line${i + 1} = ${i + 1};`);
  const longWc = path.join(wc, 'trunk', ...LONG.split('/')); // the scope is wc\trunk
  fs.writeFileSync(longWc, longLines.join('\r\n') + '\r\n');
  svn('add', longWc);
  svn('commit', '-m', 'long file', wc);
  svn('update', wc);
  const sy = await svc.syncTask(task.id);
  if (!sy.ok) throw new Error('rebase onto the long file: ' + JSON.stringify(sy));
  const write = (rel, text) => {
    const p = path.join(task.workPath, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  write(EXTRA, 'int extra() { return 1; }\r\n');
  write(NOTE, 'note\r\n');
  const lines = longLines.slice();
  for (const n of [3, 75, 76, 77, 145]) lines[n - 1] = `int line${n} = ${n} * 2; // changed`;
  const writeLong = () => write(LONG, lines.join('\r\n') + '\r\n');
  writeLong();
  await svc.commitTask(task.id, 'more files');
  // the first look, as the diff of 0.5.31 left it (blocks without line counts): every block read, every file 확인됨
  const info = await svc.taskInfo(task.id, { checkSvn: false });
  for (const f of info.files) {
    const ids = (await svc.changeLines(task.id, f.path, f.from)).map((h) => h.id);
    viewed.seeBlocks(svc, task.id, f, ids, ids);
  }
  viewed.mark(svc, task.id, info.files, 'ok', info.tip);
  const n = viewed.summary(info.files, viewed.read(svc, task.id)).n;
  if (n.ok !== 4 || n.total !== 4) throw new Error('setup: not every file 확인됨: ' + JSON.stringify(n));
  // the agent's fix after a review comment
  lines[74] = 'int line75 = 75 * 3; // after the check';
  writeLong();
  await svc.commitTask(task.id, 'after the check');
  return { svc, task, wc, lines, writeLong, longLines, tools };
}

function launch(folder) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-viewed-done-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-viewed-done*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

// "확인 n%" in the status bar and the review: the share of the changed lines read. A block weighs its removed + added
// lines: note.txt 1, extra.cpp 1, main.cpp 2, long.cpp 10 (its blocks 2, 6 and 2). 100 only when every file is 확인됨.
const rd = (lines, of = 14) => new RegExp(`확인 ${Math.min(99, Math.floor((lines * 100) / of))}%`);
const ALL = /확인 100%/;
const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { svc, task, wc, lines, writeLong, longLines, tools } = await setup();
  const proc = await launch(wc);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  const P = `${task.no}-`;
  const shot = async (n) => {
    try {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
      fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'shots', `${n}.jpg`), Buffer.from(data, 'base64'));
    } catch (_) { /* diagnostics only */ }
  };
  const rows = () => d.webview(`(doc) => [...doc.querySelectorAll('tr.file')].map((r) => ({ path: JSON.parse(r.dataset.file).path, cls: r.className, text: r.textContent.replace(/\\s+/g, ' ').trim() }))`, 8000, P);
  const head = () => d.webview(`(doc) => { const h = [...doc.querySelectorAll('h2')].find((x) => /변경된 파일/.test(x.textContent)); return h ? h.textContent.replace(/\\s+/g, ' ').trim() : ''; }`, 8000, P);
  const untilRows = async (pred, label, timeout = 10000) => {
    const t0 = Date.now();
    let r;
    for (;;) {
      r = await rows();
      if (pred(r)) return r;
      if (Date.now() - t0 > timeout) throw new Error(`${label}: ${JSON.stringify(r)}`);
      await sleep(250);
    }
  };
  const stateOf = (r, p) => (/v-(\w+)/.exec((r.find((x) => x.path === p) || {}).cls || '') || [])[1];
  const diffTab = () => d.eval(`([...document.querySelectorAll('.tabs-container .tab.active')].map((t) => t.getAttribute('aria-label') || '').find((x) => /↔/.test(x)) || '')`);
  const status = () => d.eval(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent).join(' | ')`);
  const marksBar = async () => (await status()).split(' | ').filter((x) => /확인/.test(x)).join(' + ');
  const untilStatus = async (re, label, timeout = 8000) => {
    const t0 = Date.now();
    let s = '';
    for (;;) {
      s = await marksBar();
      if (re.test(s)) return s;
      if (Date.now() - t0 > timeout) throw new Error(`${label}: ${s}`);
      await sleep(250);
    }
  };
  const editorBox = () => d.eval(`(() => { const e = [...document.querySelectorAll('.monaco-diff-editor .editor.modified .view-lines')].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()`);
  const focusDiff = async () => {
    let b = await editorBox();
    for (let i = 0; i < 40 && !b; i++) { await sleep(250); b = await editorBox(); } // the first diff of a window takes a moment
    if (!b) throw new Error('modified editor not found');
    await d.mouse('mouseMoved', b.x + 60, b.y + 8);
    await d.mouse('mousePressed', b.x + 60, b.y + 8);
    await d.mouse('mouseReleased', b.x + 60, b.y + 8);
    await sleep(400);
  };
  const gutter = () => d.eval(`(() => { const m = [...document.querySelectorAll('.monaco-diff-editor .editor.modified .margin *')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => getComputedStyle(e).backgroundImage); const n = (name) => m.filter((x) => x.includes(name + '.svg')).length; return { read: n('block-read'), unread: n('block-unread') }; })()`);
  const space = async () => {
    const k = { modifiers: 0, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    await sleep(300);
  };
  const waitTab = async (re, label) => {
    let t = '';
    for (let i = 0; i < 60 && !re.test(t); i++) { await sleep(250); t = await diffTab(); }
    if (!re.test(t)) throw new Error(`${label}: ${t}`);
    return t;
  };
  const clickRow = (p) => d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === ${JSON.stringify(p)}); r.click(); return true; }`, 8000, P);
  const openFile = async (p) => {
    await clickRow(p);
    await waitTab(new RegExp(path.posix.basename(p).replace('.', '\\.')), `diff of ${p}`);
  };
  const onReview = () => d.eval(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => { const l = t.getAttribute('aria-label') || ''; return /#${task.no} /.test(l) && !/↔/.test(l); })`);
  const backToReview = async () => {
    for (let n = 0; n < 3; n++) {
      if (n === 0) await focusDiff(); else await d.command('View: Focus Active Editor Group');
      await d.key('Escape');
      for (let i = 0; i < 12; i++) { await sleep(250); if (await onReview()) return true; }
    }
    return false;
  };
  const pick = () => d.eval(`(() => { const w = document.querySelector('.quick-input-widget'); if (!w || w.style.display === 'none') return ''; const t = w.querySelector('.quick-input-title'); return (t ? t.textContent : '') + ' | ' + [...w.querySelectorAll('.monaco-list-row')].map((r) => r.textContent.trim()).join(' / '); })()`);
  const untilPick = async (want = true, tries = 16) => { let a = await pick(); for (let i = 0; i < tries && !!a !== want; i++) { await sleep(250); a = await pick(); } return a; };
  const DONE = new RegExp(`#${task.no} 모두 확인했습니다 \\| .*리뷰 닫기 / .*리뷰 화면으로`);
  const lnNow = async () => Number((/Ln (\d+)/.exec(await status()) || [])[1]);
  const untilLn = async (n) => { let at = 0; for (let i = 0; i < 24 && at !== n; i++) { await sleep(250); at = await lnNow(); } return at; };
  const safe = (p) => p.catch((e) => `(${e.message.split('\n')[0]})`);
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');
    await d.waitFor(`document.querySelectorAll('.sidebar .pane-body .monaco-list-row').length > 1`, 30000, 'task tree');
    await d.click('.sidebar .pane-body .monaco-list-row', `#${task.no} `);
    await d.webview(`(doc) => doc.querySelectorAll('tr.file').length === 4 || undefined`, 20000, P);

    // ---------------------------------------------------------------- 1. a commit after the check, read again
    let r = await untilRows((x) => stateOf(x, LONG) === 'changed', '변경됨', 20000);
    const h0 = await head();
    check('after the agent\'s commit: one file 변경됨, the others 확인됨; the share is down by the 6 lines of the changed block only (8 of 14)', rd(8).test(h0) && /변경됨 1/.test(h0) && [NOTE, EXTRA, MAIN].every((p) => stateOf(r, p) === 'ok'), h0);
    await openFile(LONG);
    let st = await safe(untilStatus(rd(8), 'the unchanged blocks stay read', 10000));
    await focusDiff();
    await d.key('ArrowDown', { alt: true, shift: true });
    let at = await untilLn(75);
    st = await safe(untilStatus(ALL, 'the changed block read: every file 확인됨', 10000));
    let all = '';
    let asked = await untilPick();
    at = await lnNow();
    await shot('1-asked');
    check('the changed block read (Alt+Shift+↓): "모두 확인했습니다" comes up in the diff at once, 리뷰 닫기 first', at === 75 && ALL.test(st) && DONE.test(asked) && /long\.cpp/.test(await diffTab()), `Ln ${at} · ${st} · ${asked}`);
    await d.key('ArrowDown', { alt: true });
    at = await untilLn(145);
    asked = await untilPick(false);
    check('Alt+↓ on the question: it goes away, the diff moves on to the next change', asked === '' && at === 145, `Ln ${at} · ${asked}`);
    await d.key('ArrowDown', { alt: true });
    let tab = await safe(waitTab(/main\.cpp/, 'the next file'));
    await sleep(800);
    asked = await pick();
    check('asked once: the next Alt+↓ goes on to the next file without a question', /main\.cpp/.test(tab) && asked === '', `${tab} · ${asked}`);

    // ---------------------------------------------------------------- 2. the diff stays in front while the agent works
    await d.key('ArrowUp', { alt: true });
    tab = await safe(waitTab(/long\.cpp/, 'back in the long file'));
    at = await untilLn(145);
    // an uncommitted change far from what is on screen
    lines[2] = 'int line3 = 3 * 5; // fix';
    writeLong();
    await sleep(2500);
    st = await marksBar();
    check('an uncommitted change to a file 확인됨 (off screen): the file still counts as 확인됨', /long\.cpp/.test(tab) && at === 145 && ALL.test(st), `${tab} · Ln ${at} · ${st}`);
    await svc.commitTask(task.id, 'fix 1');
    // an unread block, not one the mark covered: the share is down by its 2 lines
    st = await safe(untilStatus(/확인 85%.*변경됨/, 'the commit shows in the diff', 12000));
    asked = await pick();
    check('its commit shows in the diff without leaving it: 변경됨, not read by itself (12 of 14 lines), 모두 확인했습니다 is taken back', /확인 85%.*변경됨/.test(st) && !/모두 확인했습니다/.test(st) && asked === '', `${st} · ${asked}`);
    await d.key('ArrowUp', { alt: true, shift: true });
    at = await untilLn(3);
    st = await safe(untilStatus(ALL, 'read: every file 확인됨', 10000));
    asked = await untilPick();
    check('Alt+Shift+↑ to it, read: "모두 확인했습니다" at once', at === 3 && ALL.test(st) && DONE.test(asked), `Ln ${at} · ${st} · ${asked}`);
    await d.key('Escape');
    await untilPick(false);
    // the block on screen while the agent changes and commits it: read before its commit
    await d.key('ArrowUp', { alt: true }); // (the cursor may have been at 3 already: Alt+↑ goes to the file before)
    await sleep(1500);
    if (!/long\.cpp/.test(await diffTab())) { await d.key('ArrowDown', { alt: true }); await safe(waitTab(/long\.cpp/, 'the long file again')); await untilPick(false); }
    at = await untilLn(3);
    lines[2] = 'int line3 = 3 * 7; // fix 2';
    writeLong();
    await sleep(3000); // on screen: read
    const g = await gutter();
    all = await status();
    check('(before the commit the file still counts as 확인됨: nothing said yet)', !/모두 확인했습니다/.test(all), all);
    await svc.commitTask(task.id, 'fix 2');
    // the mark is for the committed file now
    const viewedCore = require('../../src/core/viewed');
    const now = (await svc.taskInfo(task.id, { checkSvn: false })).files;
    for (let i = 0; i < 48 && viewedCore.summary(now, viewedCore.read(svc, task.id)).by[LONG].state !== 'ok'; i++) await sleep(250);
    st = await safe(untilStatus(ALL, 'read before the commit: 확인됨 again after it', 12000));
    all = await status();
    asked = await pick();
    await shot('2-watched');
    check('a block read on screen before its commit: 확인됨 again once it is committed; nobody moved in the diff, so the status bar says 모두 확인했습니다 and nothing comes up', at === 3 && g.unread === 0 && ALL.test(st) && /모두 확인했습니다/.test(all) && asked === '', `Ln ${at} · ✓ ${g.read} ○ ${g.unread} · ${st} · ${asked}`);
    await d.key('ArrowDown', { alt: true });
    asked = await untilPick();
    check('then Alt+↓ asks', DONE.test(asked), asked);
    await d.key('Escape');
    await untilPick(false);
    // the same with a commit nothing tells the window of (git in the agent's terminal): seen at the next move in the diff
    // (the window reads everything again a few seconds after an svnwt event, the commit before this one, and once more
    // 6 s later: such a refresh between the git commit and the key would see the commit first. Let them pass.)
    await sleep(12000);
    lines[2] = 'int line3 = 3 * 9; // fix 3';
    writeLong();
    await sleep(3000);
    execFileSync(tools.git.path, ['-C', task.workPath, '-c', 'user.name=agent', '-c', 'user.email=agent@example.invalid', 'commit', '-q', '-a', '-m', 'fix 3'], { encoding: 'utf8', windowsHide: true });
    await sleep(1500);
    await d.key('ArrowDown', { alt: true });
    at = await untilLn(75);
    const now3 = (await svc.taskInfo(task.id, { checkSvn: false })).files;
    for (let i = 0; i < 48 && viewedCore.summary(now3, viewedCore.read(svc, task.id)).by[LONG].state !== 'ok'; i++) await sleep(250);
    // completed by that move: asked at once (on a slow machine the move may be too long ago by then: the next Alt+↓)
    asked = await untilPick(true, 10);
    const byItself = !!asked;
    if (!asked) { await d.key('ArrowDown', { alt: true }); asked = await untilPick(); }
    check('a commit made with git itself: the file is 확인됨 again at the next move in the diff, and "모두 확인했습니다"', at === 75 && DONE.test(asked), `Ln ${at} · ${byItself ? 'at once' : 'after Alt+↓'} · ${asked}`);
    await d.key('Escape');
    await untilPick(false);

    // ---------------------------------------------------------------- 3. 변경됨 with nothing left to read, not in front
    check('back to the review', await backToReview());
    await openFile(MAIN);
    lines[144] = longLines[144]; // the block at line 145 is gone
    writeLong();
    await svc.commitTask(task.id, 'took a change back');
    // every line left is read, the file is not 확인됨 again yet: 99
    st = await safe(untilStatus(rd(12, 12), 'the commit shows in another file\'s diff', 12000));
    await focusDiff();
    await d.key('ArrowDown', { alt: true, shift: true });
    asked = await untilPick();
    const st3 = await safe(untilStatus(ALL, 'marked', 6000));
    check('a file 변경됨 with no block left to read: Alt+Shift+↓ marks it and asks "모두 확인했습니다"', rd(12, 12).test(st) && DONE.test(asked) && ALL.test(st3) && /main\.cpp/.test(await diffTab()), `${st} → ${st3} · ${asked}`);
    await d.key('Escape');
    await untilPick(false);

    // ---------------------------------------------------------------- 4. the last block confirmed by hand
    await focusDiff();
    await space();
    st = await safe(untilStatus(rd(10, 12), 'Space: the block unread'));
    asked = await pick();
    await space();
    const st4 = await safe(untilStatus(ALL, 'Space: the block read'));
    const asked4 = await untilPick();
    await shot('4-by-hand');
    check('Space on the last block left: "모두 확인했습니다" at once', rd(10, 12).test(st) && asked === '' && ALL.test(st4) && DONE.test(asked4), `${st} → ${st4} · ${asked4}`);
    await d.key('Enter');
    const taskTabs = () => d.eval(`[...document.querySelectorAll('.tabs-container .tab')].map((t) => t.getAttribute('aria-label') || '').filter((l) => /#${task.no}[ )]/.test(l))`);
    let left = await taskTabs();
    for (let i = 0; i < 20 && left.length; i++) { await sleep(250); left = await taskTabs(); }
    check('Enter: the diff and the review are closed', left.length === 0, left.join(' / '));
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
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); killIsolated(); process.exit(1); });
