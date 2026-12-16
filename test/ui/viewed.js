'use strict';
require('../hide-windows');
/**
 * 확인 / 보류 marks in the review and the diff, in a real VS Code (hidden desktop).
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\viewed.js
 *
 * 1. Review: a mark column; clicking a mark / Space = 확인, H = 보류; "확인 n%" (the share of the changed lines read)
 *    and the bar.
 * 2. Diff, by change block: a block on screen for a moment is read (✓ beside it); Alt+↓ and scrolling read the
 *    next ones; the file becomes 확인됨 by itself with its last block, not a held file. A block by hand: Space
 *    확인 ↔ 확인 취소 (not read again while on screen), a click on its line number the same (not a triple click on
 *    the code, not a drag over line numbers), Shift+Space 보류 (the file is 보류), the right-click menu,
 *    the title bar buttons following the block at the cursor. Alt+Enter on a marked file takes its 확인 off and
 *    makes its blocks unread; on an open file it marks it and moves on.
 * 3. A new commit to one block of a marked file: 변경됨 (no separate link); in the file's diff the other blocks stay
 *    read, so reading the changed one marks the file again.
 * 4. 커밋 준비 with files left asks first; the review comment shows on its file row.
 * 5. Alt+↓ past the last file: with every file 확인됨 it asks "모두 확인했습니다" (Enter = 리뷰 닫기), else only goes around.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-viewedui');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9343;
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
    'workbench.secondarySideBar.defaultVisibility': 'hidden', 'svnwt.autoAddWorktrees': 'never',
  }, null, 2));
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  const task = svc.listTasks()[0];
  const x = svc.resolveTask(task.id);
  x.task.createdAt = new Date(Date.now() - 3600 * 1000).toISOString(); // not "just created": no worktree folder added
  svc._saveTask(x.scope, x.task);
  // a long file in SVN, so the task can change it in three places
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
  const changed = longLines.slice();
  for (const n of [3, 75, 76, 77, 145]) changed[n - 1] = `int line${n} = ${n} * 2; // changed`;
  write(LONG, changed.join('\r\n') + '\r\n');
  await svc.commitTask(task.id, 'more files');
  await svc.submitReview(task.id, { verdict: 'comment', summary: 'test', comments: [{ file: EXTRA, line: 1, severity: 'minor', body: 'extra의 반환값 확인' }] });
  return { svc, task, wc, changed, write };
}

function launch(folder) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-viewedui-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-viewedui*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

// "확인 n%" in the status bar and the review: the share of the 14 changed lines read. A block weighs its removed +
// added lines: note.txt 1, extra.cpp 1, main.cpp 2, long.cpp 10 (its blocks 2, 6 and 2). 100 only when every file is 확인됨.
const rd = (lines) => new RegExp(`확인 ${Math.min(99, Math.floor((lines * 100) / 14))}%`);
const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { svc, task, wc, changed, write } = await setup();
  const files = (await svc.taskInfo(task.id, { checkSvn: false })).files.map((f) => f.path);
  console.log('files:', files.join(', '));
  if ([NOTE, EXTRA, LONG, MAIN].some((p) => !files.includes(p)) || files.length !== 4) throw new Error('unexpected files');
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
  const textOf = (r, p) => (r.find((x) => x.path === p) || {}).text || '';
  const diffTab = () => d.eval(`([...document.querySelectorAll('.tabs-container .tab.active')].map((t) => t.getAttribute('aria-label') || '').find((x) => /↔/.test(x)) || '')`);
  const actions = () => d.eval(`[...document.querySelectorAll('.editor-group-container .editor-actions .action-label')].map((a) => (a.getAttribute('aria-label') || '').split(' (')[0]).filter(Boolean)`);
  const status = () => d.eval(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent).join(' | ')`);
  const marksBar = async () => (await status()).split(' | ').filter((x) => /확인/.test(x)).join('');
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
    for (let i = 0; i < 40 && !b; i++) { await sleep(250); b = await editorBox(); } // a diff that is still being drawn
    if (!b) throw new Error('modified editor not found');
    await d.mouse('mouseMoved', b.x + 60, b.y + 8);
    await d.mouse('mousePressed', b.x + 60, b.y + 8);
    await d.mouse('mouseReleased', b.x + 60, b.y + 8);
    await sleep(400);
  };
  /** The block marks drawn beside the lines of the right side: how many ✓ and ○ are on screen. */
  const gutter = () => d.eval(`(() => { const m = [...document.querySelectorAll('.monaco-diff-editor .editor.modified .margin *')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => getComputedStyle(e).backgroundImage); const n = (name) => m.filter((x) => x.includes(name + '.svg')).length; return { read: n('block-read'), unread: n('block-unread'), readBar: n('block-read-bar'), unreadBar: n('block-unread-bar'), held: n('block-hold') }; })()`);
  const untilGutter = async (pred) => { let g; for (let i = 0; i < 20 && !pred(g = await gutter()); i++) await sleep(250); return g; };
  const untilActs = async (name) => { let a = []; for (let i = 0; i < 20 && !a.includes(name); i++) { await sleep(250); a = await actions(); } return a; };
  /** Space / Shift+Space in the editor (the driver's key() knows letters and named keys only). */
  const space = async (shift = false) => {
    const k = { modifiers: shift ? 8 : 0, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    await sleep(300);
  };
  /** The middle of line number n in the diff's right side. */
  const lineNo = (n) => d.eval(`(() => { const e = [...document.querySelectorAll('.monaco-diff-editor .editor.modified .margin .line-numbers')].find((x) => x.textContent.trim() === '${n}' && x.getBoundingClientRect().width > 0); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  const clickAt = async (p) => {
    if (!p) throw new Error('nothing to click');
    await d.mouse('mouseMoved', p.x, p.y);
    await sleep(80);
    await d.mouse('mousePressed', p.x, p.y);
    await d.mouse('mouseReleased', p.x, p.y);
  };
  /** Right-click on the first line of the diff's right side: the labels of the context menu. */
  const contextMenu = async () => {
    const b = await editorBox();
    await d.mouse('mouseMoved', b.x + 60, b.y + 8);
    await d.mouse('mousePressed', b.x + 60, b.y + 8, 'right');
    await d.mouse('mouseReleased', b.x + 60, b.y + 8, 'right');
    let items = [];
    for (let i = 0; i < 20 && !items.length; i++) {
      await sleep(250);
      items = await d.eval(`(() => { const hosts = [document, ...[...document.querySelectorAll('.shadow-root-host')].map((h) => h.shadowRoot).filter(Boolean)]; return hosts.flatMap((r) => [...r.querySelectorAll('.monaco-menu .action-label')]).map((a) => a.textContent.trim()).filter(Boolean); })()`);
    }
    return items;
  };
  const clickMenu = async (label) => {
    const p = await d.eval(`(() => { const hosts = [document, ...[...document.querySelectorAll('.shadow-root-host')].map((h) => h.shadowRoot).filter(Boolean)]; const a = hosts.flatMap((r) => [...r.querySelectorAll('.monaco-menu .action-item')]).find((x) => { const l = x.querySelector('.action-label'); return l && l.textContent.trim() === ${JSON.stringify(label)}; }); if (!a) return null; const b = a.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    if (!p) return false;
    await d.mouse('mouseMoved', p.x, p.y);
    await sleep(150);
    await d.mouse('mousePressed', p.x, p.y);
    await d.mouse('mouseReleased', p.x, p.y);
    return true;
  };
  const waitTab = async (re, label) => {
    let t = '';
    for (let i = 0; i < 60 && !re.test(t); i++) { await sleep(250); t = await diffTab(); }
    if (!re.test(t)) throw new Error(`${label}: ${t}`);
    return t;
  };
  const clickRow = (p, sel) => d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === ${JSON.stringify(p)}); (${JSON.stringify(sel || '')} ? r.querySelector(${JSON.stringify(sel || '')}) : r).click(); return true; }`, 8000, P);
  const openFile = async (p) => {
    await clickRow(p);
    await waitTab(new RegExp(path.posix.basename(p).replace('.', '\\.')), `diff of ${p}`);
  };
  // the review tab is in front (a diff tab also has "#no" in its label, after "↔")
  const onReview = () => d.eval(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => { const l = t.getAttribute('aria-label') || ''; return /#${task.no} /.test(l) && !/↔/.test(l); })`);
  const backToReview = async () => {
    for (let n = 0; n < 3; n++) {
      if (n === 0) await focusDiff(); else await d.command('View: Focus Active Editor Group');
      await d.key('Escape');
      for (let i = 0; i < 12; i++) {
        await sleep(250);
        if (await onReview()) return true;
      }
      const b = await editorBox();
      console.log(`  Esc did not bring the review back (try ${n + 1}, ${await diffTab()});`, await d.eval(`(() => { const a = document.activeElement; const e = document.elementFromPoint(${b ? b.x + 60 : 0}, ${b ? b.y + 8 : 0}); const chain = []; for (let x = e; x && chain.length < 5; x = x.parentElement) chain.push(x.tagName + '.' + String(x.className).slice(0, 40)); return 'hasFocus ' + document.hasFocus() + ' · active ' + (a ? a.tagName + '.' + String(a.className).slice(0, 60) : '') + ' · at click: ' + chain.join(' < '); })()`));
    }
    return false;
  };
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');
    await d.waitFor(`document.querySelectorAll('.sidebar .pane-body .monaco-list-row').length > 1`, 30000, 'task tree');
    await d.click('.sidebar .pane-body .monaco-list-row', `#${task.no} `);
    await d.webview(`(doc) => doc.querySelectorAll('tr.file').length === ${files.length} || undefined`, 20000, P);

    // ---------------------------------------------------------------- 1. review list
    let r = await rows();
    check('review: a mark column on every file row, all open', r.every((x) => /v-todo/.test(x.cls)), r.map((x) => x.cls).join(' / '));
    await clickRow(NOTE, 'td.vck');
    r = await untilRows((x) => stateOf(x, NOTE) === 'ok', 'click mark');
    const h1 = await head();
    const bar = await d.webview(`(doc) => { const b = doc.querySelector('.vbar i'); return b ? b.style.width : ''; }`, 8000, P);
    check('click the mark: 확인됨, "확인 7%" (1 of 14 lines) and the bar', rd(1).test(h1) && !/\d\/\d/.test(h1) && bar === '7%', `${h1} · bar ${bar}`);
    // keyboard on a row: Space toggles, H holds
    const keyOn = (p, init) => d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === ${JSON.stringify(p)}); r.focus(); r.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, ${JSON.stringify(init)}))); return true; }`, 8000, P);
    await keyOn(NOTE, { key: ' ', code: 'Space' });
    await untilRows((x) => stateOf(x, NOTE) === 'todo', 'Space off');
    await keyOn(NOTE, { key: ' ', code: 'Space' });
    await untilRows((x) => stateOf(x, NOTE) === 'ok', 'Space on');
    await keyOn(MAIN, { key: 'ㅗ', code: 'KeyH' }); // Korean input mode
    await d.waitFor(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`, 8000, 'hold note box');
    await d.type('다시 볼 이유');
    await d.key('Enter');
    r = await untilRows((x) => stateOf(x, MAIN) === 'hold', 'H');
    check('Space toggles 확인, H (also in Korean mode) 보류 with a note', /보류/.test(textOf(r, MAIN)) && /다시 볼 이유/.test(textOf(r, MAIN)) && /보류 1/.test(await head()), textOf(r, MAIN));
    check('the latest review comment shows on its file row', /코멘트 1/.test(textOf(r, EXTRA)));
    await shot('1-review');

    // ---------------------------------------------------------------- 2. diff: by change block
    // a file of one block: read a moment after it is on screen, and with it the file is 확인됨
    await openFile(EXTRA);
    let st = await untilStatus(rd(2), 'one block on screen: the file is marked by itself');
    let acts = [];
    for (let i = 0; i < 40 && !acts.includes('블록 확인 취소'); i++) { await sleep(250); acts = await actions(); }
    let g = await gutter();
    console.log('title bar:', acts.join(' | '));
    check('a block on screen for a moment is read (✓ beside it); its file becomes 확인됨 by itself', acts.includes('블록 확인 취소') && rd(2).test(st) && g.read >= 1 && g.unread === 0, `${st} · ✓ ${g.read} ○ ${g.unread}`);
    await shot('2-one-block');
    // VS Code's own: "…", Split Editor, the diff editor's Previous / Next Change
    const navButtons = acts.filter((a) => a !== 'More Actions...' && a !== '기타 작업...' && !/Split|분할|^(Previous|Next) Change$|^(이전|다음) 변경 내용$/.test(a));
    check('diff: at most 6 svnwt buttons in the title bar, the block buttons among them (파일 확인 / 다음 파일 in "…")',
      navButtons.length <= 6 && acts.includes('블록 보류') && !acts.includes('파일 확인 취소') && !acts.includes('다음 변경 파일'), navButtons.join(' | '));
    const tips = await d.eval(`[...document.querySelectorAll('.editor-group-container .editor-actions .action-label')].map((a) => a.getAttribute('aria-label') || '').filter((x) => /^블록/.test(x))`);
    check('the block buttons show their keys (Space, Shift+Space)', tips.includes('블록 확인 취소 (Space)') && tips.includes('블록 보류 (Shift+Space)'), tips.join(' | '));
    // a block by hand: Space takes its 확인 off, and it is not read again while it stays on screen
    await focusDiff();
    await space();
    await untilStatus(rd(1), 'Space: 블록 확인 취소');
    await sleep(2000);
    st = await marksBar();
    g = await untilGutter((x) => x.unread >= 1);
    acts = await untilActs('블록 확인');
    check('Space on a read block: 블록 확인 취소, the file is not 확인됨, the block stays unread on screen', rd(1).test(st) && g.unread >= 1 && g.read === 0 && acts.includes('블록 확인'), `${st} · ✓ ${g.read} ○ ${g.unread} · ${acts.join(' | ')}`);
    await space();
    st = await untilStatus(rd(2), 'Space again: 블록 확인, the file 확인됨');
    check('Space again: 블록 확인, the file is 확인됨 again', rd(2).test(st), st);
    // a click on the line number beside the ✓: the same as Space for that block, and again to put it back
    await clickAt(await lineNo(1));
    st = await untilStatus(rd(1), 'click on the line number: 블록 확인 취소').catch((e) => e.message);
    g = await untilGutter((x) => x.unread >= 1);
    await shot('2-number-click');
    await sleep(2000);
    const stayed = await marksBar();
    check('a click on the line number beside the ✓: 블록 확인 취소 (○), it stays unread on screen', rd(1).test(st) && rd(1).test(stayed) && g.unread >= 1 && g.read === 0, `${st} · ✓ ${g.read} ○ ${g.unread}`);
    await clickAt(await lineNo(1));
    st = await untilStatus(rd(2), 'click on the line number again: 블록 확인').catch((e) => e.message);
    g = await untilGutter((x) => x.read >= 1);
    check('a click on the same line number again: 블록 확인 (✓), the file is 확인됨 again', rd(2).test(st) && g.read >= 1 && g.unread === 0, `${st} · ✓ ${g.read} ○ ${g.unread}`);
    // a triple click on the code selects the same whole line: not a click on the number
    await sleep(800);
    {
      const b = await editorBox();
      await d.mouse('mouseMoved', b.x + 60, b.y + 8);
      for (const n of [1, 2, 3]) { await d.mouse('mousePressed', b.x + 60, b.y + 8, 'left', n); await d.mouse('mouseReleased', b.x + 60, b.y + 8, 'left', n); }
    }
    await sleep(1500);
    st = await marksBar();
    check('a triple click on the code (the same selection) changes nothing', rd(2).test(st) && /select|선택/.test(await status()), st);
    await space(true);
    st = await untilStatus(/보류/, 'Shift+Space: 블록 보류');
    g = await untilGutter((x) => x.held >= 1);
    acts = await untilActs('블록 보류 풀기');
    check('Shift+Space: 블록 보류, the file is 보류 (‖ beside the block, 블록 보류 풀기 in the title bar)', rd(1).test(st) && /블록 보류 1/.test(st) && g.held >= 1 && acts.includes('블록 보류 풀기'), `${st} · ‖ ${g.held} · ${acts.join(' | ')}`);
    await shot('2-block-held');
    // the right-click menu: the three of them, for the block clicked on
    const menu = await contextMenu();
    check('right-click: 블록 확인 / 블록 보류 / 블록 확인 취소 in the menu', ['블록 확인', '블록 보류', '블록 확인 취소'].every((x) => menu.includes(x)), menu.slice(0, 8).join(' | '));
    const menuKeys = await d.eval(`(() => { const hosts = [document, ...[...document.querySelectorAll('.shadow-root-host')].map((h) => h.shadowRoot).filter(Boolean)]; return hosts.flatMap((r) => [...r.querySelectorAll('.monaco-menu .action-item')]).map((a) => a.textContent.trim()).filter((x) => /^블록/.test(x)); })()`);
    console.log('menu:', menuKeys.join(' | '));
    await shot('2-context-menu');
    await clickMenu('블록 확인');
    st = await untilStatus(rd(2), 'right-click 블록 확인: the hold is lifted, the file 확인됨').catch((e) => e.message);
    check('right-click 블록 확인: the hold is lifted, the file is 확인됨', rd(2).test(st) && !/보류/.test(st), st);
    // Alt+Enter on a marked file: its 확인 is taken off and its blocks are unread, not read again while on screen
    await focusDiff();
    await d.key('Enter', { alt: true });
    await untilStatus(rd(1), 'Alt+Enter takes the mark off');
    await sleep(2000);
    st = await marksBar();
    g = await untilGutter((x) => x.unread >= 1);
    check('Alt+Enter on a marked file: 파일 확인 취소, its block is unread (○) and stays so on screen', rd(1).test(st) && g.unread >= 1 && g.read === 0, `${st} · ✓ ${g.read} ○ ${g.unread}`);

    // a long file, three blocks: the first is on screen, Alt+↓ goes to the second, scrolling to the third
    check('back to the review with Esc', await backToReview());
    await openFile(LONG);
    st = await untilStatus(rd(3), 'the first block read: its 2 lines');
    g = await gutter();
    check('a long file: the block on screen is read, the file is not marked yet', rd(3).test(st) && g.read === 1 && g.unread === 0, `${st} · ✓ ${g.read} ○ ${g.unread}`);
    await focusDiff();
    st = '';
    for (let i = 0; i < 3 && !rd(9).test(st); i++) {
      await d.key('ArrowDown', { alt: true });
      st = await untilStatus(rd(9), 'Alt+↓', 2500).catch(() => '');
    }
    // the marks are drawn a frame after the count changes
    for (let i = 0; i < 12 && !((g = await gutter()).read === 1 && g.readBar === 2); i++) await sleep(250);
    check('Alt+↓ to the next block: read (its 6 lines), a band beside its other lines', rd(9).test(st) && !/블록 \d/.test(st) && g.read === 1 && g.readBar === 2, `${st} · ✓ ${g.read} band ${g.readBar}`);
    await shot('2-second-block');
    // scroll a page at a time and stop (the cursor stays at the second block): Alt+PageDown is "Scroll Page Down".
    // A block only scrolled past is not read: the page must stay for a moment.
    for (let i = 0; i < 4 && !rd(11).test(await marksBar()); i++) {
      const k = { modifiers: 1, key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34, nativeVirtualKeyCode: 34 };
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
      await sleep(1500);
    }
    await untilStatus(rd(11), 'scrolled to the last block: the file is marked');
    acts = await untilActs('블록 확인 취소');
    st = await marksBar();
    g = await gutter();
    const focusAfter = await d.eval(`(() => { const a = document.activeElement; return a ? a.tagName + '.' + String(a.className).slice(0, 60) : ''; })()`);
    // the keys go on working after the file was marked by itself: the cursor is still at the second block, Alt+↑ goes to the first
    await d.key('ArrowUp', { alt: true });
    await sleep(800);
    const ln = (/Ln (\d+)/.exec(await status()) || [])[1];
    check('after the file is marked by itself the diff keeps the keyboard (Alt+↑ moves on)', ln === '3', `Ln ${ln} · focus ${focusAfter}`);
    check('scrolling to the last block: read, and the file becomes 확인됨', rd(11).test(st) && acts.includes('블록 확인 취소') && g.read >= 1 && g.unread === 0, `${st} · ✓ ${g.read} ○ ${g.unread}`);
    await shot('2-all-blocks');
    // dragging over line numbers from a block is a selection of lines: the block is as it was
    {
      const from = await lineNo(3);
      const to = await lineNo(6);
      await d.mouse('mouseMoved', from.x, from.y);
      await d.mouse('mousePressed', from.x, from.y);
      await sleep(150);
      for (let i = 1; i <= 4; i++) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y + ((to.y - from.y) * i) / 4, button: 'left', buttons: 1 }); await sleep(60); }
      await d.mouse('mouseReleased', to.x, to.y);
      await sleep(1500);
      st = await marksBar();
      g = await gutter();
      const sel = await status();
      check('dragging over line numbers from a block selects the lines, the block stays read', rd(11).test(st) && g.read >= 1 && g.unread === 0 && /select|선택/.test(sel), `${st} · ✓ ${g.read} ○ ${g.unread} · ${(/Ln[^|]*/.exec(sel) || [''])[0]}`);
    }

    // a held file is not marked by reading it
    await backToReview();
    r = await untilRows((x) => stateOf(x, LONG) === 'ok', 'the review shows the file marked by reading');
    check('the review list: the file read block by block is 확인됨, the one unmarked by hand is not', stateOf(r, LONG) === 'ok' && stateOf(r, EXTRA) === 'todo', `${textOf(r, LONG)} / ${textOf(r, EXTRA)}`);
    await openFile(MAIN);
    await sleep(2500);
    st = await marksBar();
    check('a held file stays 보류 while its blocks are read (its lines count as read)', rd(13).test(st) && /보류/.test(st), st);

    // opened again, the file whose 확인 was taken off is read again; Space takes its block off again, then
    // Alt+Enter marks the file by hand; no open file is left (NOTE and LONG ok, MAIN on hold): the review comes back
    await backToReview();
    await openFile(EXTRA);
    st = await untilStatus(rd(14), 'opened again: read again').catch((e) => e.message);
    check('the file unmarked by hand, opened again: its block is read again', rd(14).test(st), st);
    await focusDiff();
    await space();
    const stillOff = rd(13).test(await untilStatus(rd(13), 'Space: 블록 확인 취소').catch(() => ''));
    await d.key('Enter', { alt: true });
    r = await untilRows((x) => stateOf(x, EXTRA) === 'ok', 'Alt+Enter marks');
    let back = false;
    for (let i = 0; i < 40 && !back; i++) { await sleep(250); back = await onReview(); }
    const h2 = await head();
    check('Alt+Enter on the last open file: marked, the review comes back, the hold is what is left', stillOff && back && rd(14).test(h2) && /보류 1/.test(h2), h2);
    check('the file looked at last is marked in the list', /\blast\b/.test((r.find((x) => x.path === EXTRA) || {}).cls || ''));

    // Alt+Shift+Enter: 보류 (also of a marked file)
    await openFile(NOTE);
    await sleep(800);
    await focusDiff();
    await d.key('Enter', { alt: true, shift: true });
    await d.waitFor(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`, 8000, 'hold note box');
    await d.key('Enter');
    r = await untilRows((x) => stateOf(x, NOTE) === 'hold', 'Alt+Shift+Enter holds');
    check('Alt+Shift+Enter: 보류', stateOf(r, NOTE) === 'hold' && stateOf(r, EXTRA) === 'ok');
    await d.key('Escape');
    await sleep(600);

    // "남은 n개만"
    await d.webview(`(doc) => { const a = doc.querySelector('a.vfilter'); if (!a) return undefined; a.click(); return true; }`, 8000, P);
    r = await untilRows((x) => x.length === 2, '남은 것만');
    const h3 = await head();
    check('"남은 2개만" lists the files not marked (hold included), "모두 보기" brings all back', r.every((x) => [NOTE, MAIN].includes(x.path)) && /모두 보기/.test(h3), h3);
    await d.webview(`(doc) => { doc.querySelector('a.vfilter').click(); return true; }`, 8000, P);
    await untilRows((x) => x.length === 4, '모두 보기');

    // ---------------------------------------------------------------- 3. a new commit to one block of a marked file
    const again = changed.slice();
    again[74] = 'int line75 = 75 * 3; // after the check';
    write(LONG, again.join('\r\n') + '\r\n');
    await svc.commitTask(task.id, 'after the check');
    await d.webview(`(doc) => { const b = doc.querySelector('[data-cmd="refresh"]'); if (b) b.click(); return true; }`, 4000, P).catch(() => {});
    r = await untilRows((x) => stateOf(x, LONG) === 'changed', '변경됨', 20000);
    check('a commit to a marked file: 변경됨, no separate link', /변경됨/.test(textOf(r, LONG)) && !/바뀐 부분|확인 후/.test(textOf(r, LONG)) && /변경됨 1/.test(await head()), textOf(r, LONG));
    // the file opens in its usual diff: the two blocks that did not change are still read, the changed one is not
    await openFile(LONG);
    st = await untilStatus(rd(8), 'the unchanged blocks stay read', 10000);
    check('변경됨 opens the usual diff with only the changed block unread: the share is down by its 6 lines', rd(8).test(st), st);
    // Alt+Shift+↓: straight to the unread block (line 75), past the read one (line 3)
    const lnNow = async () => Number((/Ln (\d+)/.exec(await status()) || [])[1]);
    await focusDiff();
    await d.key('ArrowDown', { alt: true, shift: true });
    let at = 0;
    for (let i = 0; i < 20 && at !== 75; i++) { await sleep(250); at = await lnNow(); }
    await shot('3-changed');
    st = await untilStatus(rd(14), 'the changed block read: the file is marked again', 10000).catch((e) => e.message);
    check('Alt+Shift+↓: to the unread block only (Ln 75, not the read one at 3); read there, the file is 확인됨 again', at === 75 && rd(14).test(st), `Ln ${at} · ${st}`);
    // the block made unread again; from a file 확인됨 Alt+Shift+↓ goes on to it in the next file
    await space();
    await untilStatus(rd(8), 'Space: the block unread again');
    await backToReview();
    await openFile(EXTRA);
    await focusDiff();
    await d.key('ArrowDown', { alt: true, shift: true });
    const t3 = await waitTab(/long\.cpp/, 'Alt+Shift+↓ to the next file with an unread block').catch((e) => e.message);
    at = 0;
    for (let i = 0; i < 20 && at !== 75; i++) { await sleep(250); at = await lnNow(); }
    check('Alt+Shift+↓ in a file 확인됨: the unread block of the next file', /long\.cpp/.test(t3) && at === 75, `${t3} · Ln ${at}`);
    st = await untilStatus(rd(14), 'the changed block read: the file is marked again', 10000);
    await backToReview();
    r = await untilRows((x) => stateOf(x, LONG) === 'ok', 'the review shows it');
    check('the other blocks stayed read: reading the changed block marks the file again', stateOf(r, LONG) === 'ok', st);

    // ---------------------------------------------------------------- 4. 커밋 준비 with files left
    await d.webview(`(doc) => { doc.querySelector('button[data-cmd="commitSvn"]').click(); return true; }`, 8000, P);
    let modal = '';
    for (let i = 0; i < 40 && !/남아 있습니다/.test(modal); i++) { await sleep(250); modal = await d.eval(`(document.querySelector('.monaco-dialog-box') || {}).textContent || ''`); }
    check('커밋 준비 with holds left asks first', /보류 \d+개/.test(modal), modal.replace(/\s+/g, ' ').slice(0, 120));
    await d.key('Escape');
    await sleep(500);
    const prepared = await d.webview(`(doc) => doc.querySelector('.next-title').textContent`, 8000, P);
    check('Esc on that question: nothing prepared', !/커밋 준비됨/.test(prepared), prepared);

    // ---------------------------------------------------------------- 5. Alt+↓ around to the first file
    const lastFile = files[files.length - 1];
    const pick = () => d.eval(`(() => { const w = document.querySelector('.quick-input-widget'); if (!w || w.style.display === 'none') return ''; const t = w.querySelector('.quick-input-title'); return (t ? t.textContent : '') + ' | ' + [...w.querySelectorAll('.monaco-list-row')].map((r) => r.textContent.trim()).join(' / '); })()`);
    /** Alt+↓ until the diff of the first file is in front. */
    const around = async () => {
      await focusDiff();
      for (let i = 0; i < 15; i++) {
        await d.key('ArrowDown', { alt: true });
        for (let k = 0; k < 4; k++) { await sleep(250); if (/ 1\/4\)/.test(await diffTab())) return true; }
      }
      return false;
    };
    // files left (two holds): around as before, nothing asked
    await openFile(lastFile);
    let came = await around();
    await sleep(800);
    let asked = await pick();
    check('Alt+↓ past the last file with files left: the first file, no question', came && asked === '' && /첫 파일로 돌아왔습니다/.test(await status()), asked);
    await backToReview();
    await clickRow(NOTE, 'td.vck');
    await untilRows((x) => stateOf(x, NOTE) === 'ok', 'the hold of the note turned into 확인');
    await clickRow(MAIN, 'td.vck');
    await untilRows((x) => x.every((y) => /v-ok/.test(y.cls)), 'every file 확인됨');
    // every file 확인됨: the same key asks, with 리뷰 닫기 first
    await openFile(lastFile);
    came = await around();
    for (let i = 0; i < 20 && !(asked = await pick()); i++) await sleep(250);
    check('Alt+↓ past the last file with every file 확인됨: "모두 확인했습니다", 리뷰 닫기 first', came && new RegExp(`#${task.no} 모두 확인했습니다 \\| .*리뷰 닫기 / .*리뷰 화면으로`).test(asked), asked);
    await shot('5-all-done');
    // Alt+↓ again: the question goes away and the diff moves on
    await d.key('ArrowDown', { alt: true });
    let tabNow = '';
    for (let i = 0; i < 20 && !/ 2\/4\)/.test(tabNow); i++) { await sleep(250); tabNow = await diffTab(); }
    asked = await pick();
    check('Alt+↓ on the question: it goes away, the diff moves on to the next file', asked === '' && / 2\/4\)/.test(tabNow), `${tabNow} · ${asked}`);
    // around once more, Enter at once: the diff and the review are closed
    came = await around();
    for (let i = 0; i < 20 && !(asked = await pick()); i++) await sleep(250);
    await d.key('Enter');
    const taskTabs = () => d.eval(`[...document.querySelectorAll('.tabs-container .tab')].map((t) => t.getAttribute('aria-label') || '').filter((l) => /#${task.no}[ )]/.test(l))`);
    let left = await taskTabs();
    for (let i = 0; i < 20 && left.length; i++) { await sleep(250); left = await taskTabs(); }
    check('Enter on the question: the diff and the review are closed', came && !!asked && left.length === 0 && (await pick()) === '', left.join(' / '));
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
