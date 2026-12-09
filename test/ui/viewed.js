'use strict';
require('../hide-windows');
/**
 * 확인 / 보류 marks in the review and the diff, in a real VS Code (hidden desktop).
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\viewed.js
 *
 * 1. Review: a mark column; clicking a mark / Space = 확인, H = 보류; "확인 n/N" and the bar.
 * 2. Diff: title bar button 확인 표시 (one of the visible buttons), status bar count; Alt+Enter marks the file and
 *    opens the next open one; after the last one the review comes back, "남은 n개만" lists what is left.
 * 3. A new commit to a marked file: 확인 후 바뀜, "바뀐 부분" opens the diff since the mark.
 * 4. 커밋 준비 with files left asks first; the review comment shows on its file row.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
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
  for (const [rel, text] of [['app/src/extra.cpp', 'int extra() { return 1; }\r\n'], ['app/docs/note.txt', 'note\r\n']]) {
    const p = path.join(task.workPath, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  await svc.commitTask(task.id, 'more files');
  await svc.submitReview(task.id, { verdict: 'comment', summary: 'test', comments: [{ file: 'app/src/extra.cpp', line: 1, severity: 'minor', body: 'extra의 반환값 확인' }] });
  return { svc, task, wc: path.join(demo, 'wc') };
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

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { svc, task, wc } = await setup();
  const files = (await svc.taskInfo(task.id, { checkSvn: false })).files.map((f) => f.path);
  console.log('files:', files.join(', '));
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
  const actions = () => d.eval(`[...document.querySelectorAll('.editor-group-container .editor-actions .action-label')].map((a) => (a.getAttribute('aria-label') || '').split(' (')[0]).filter(Boolean)`);
  const status = () => d.eval(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent).join(' | ')`);
  const focusDiff = async () => {
    const at = await d.eval(`(() => { const e = [...document.querySelectorAll('.monaco-diff-editor .editor.modified .view-lines')].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left + 60, y: b.top + 8 }; })()`);
    if (!at) throw new Error('modified editor not found');
    await d.mouse('mousePressed', at.x, at.y);
    await d.mouse('mouseReleased', at.x, at.y);
    await sleep(400);
  };
  const waitTab = async (re, label) => {
    let t = '';
    for (let i = 0; i < 60 && !re.test(t); i++) { await sleep(250); t = await diffTab(); }
    if (!re.test(t)) throw new Error(`${label}: ${t}`);
    return t;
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
    const [f0, f1, f2] = files;
    await d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === ${JSON.stringify(f0)}); r.querySelector('td.vck').click(); return true; }`, 8000, P);
    r = await untilRows((x) => stateOf(x, f0) === 'ok', 'click mark');
    const h1 = await head();
    const bar = await d.webview(`(doc) => { const b = doc.querySelector('.vbar i'); return b ? b.style.width : ''; }`, 8000, P);
    check('click the mark: 확인함, "확인 1/N" and the bar', /확인 1\/3/.test(h1) && bar === '33%', `${h1} · bar ${bar}`);
    // keyboard on a row: Space toggles, H holds
    const keyOn = (p, init) => d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === ${JSON.stringify(p)}); r.focus(); r.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, ${JSON.stringify(init)}))); return true; }`, 8000, P);
    await keyOn(f0, { key: ' ', code: 'Space' });
    await untilRows((x) => stateOf(x, f0) === 'todo', 'Space off');
    await keyOn(f0, { key: ' ', code: 'Space' });
    await untilRows((x) => stateOf(x, f0) === 'ok', 'Space on');
    await keyOn(f2, { key: 'ㅗ', code: 'KeyH' }); // Korean input mode
    await d.waitFor(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`, 8000, 'hold note box');
    await d.type('다시 볼 이유');
    await d.key('Enter');
    r = await untilRows((x) => stateOf(x, f2) === 'hold', 'H');
    check('Space toggles 확인, H (also in Korean mode) 보류 with a note', /보류/.test(r.find((x) => x.path === f2).text) && /다시 볼 이유/.test(r.find((x) => x.path === f2).text) && /보류 1/.test(await head()), r.find((x) => x.path === f2).text);
    check('the latest review comment shows on its file row', /코멘트 1/.test((r.find((x) => x.path === 'app/src/extra.cpp') || {}).text || ''));
    await shot('1-review');

    // ---------------------------------------------------------------- 2. diff
    await d.webview(`(doc) => { [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === ${JSON.stringify(f1)}).click(); return true; }`, 8000, P);
    await waitTab(new RegExp(path.posix.basename(f1).replace('.', '\\.')), 'diff of f1');
    let acts = [];
    for (let i = 0; i < 40 && !acts.includes('확인 표시'); i++) { await sleep(250); acts = await actions(); }
    const st = await status();
    console.log('title bar:', acts.join(' | '));
    check('diff: 확인 표시 is a visible title bar button, the status bar shows the count', acts.includes('확인 표시') && /확인 1\/3/.test(st), st.split(' | ').filter((x) => /확인/.test(x)).join(''));
    const navButtons = acts.filter((a) => a !== 'More Actions...' && a !== '기타 작업...' && !/Split|분할/.test(a));
    check('diff: at most 7 svnwt buttons in the title bar (이전 변경 파일 moved to "…")', navButtons.length <= 7 && !acts.includes('이전 변경 파일'), navButtons.join(' | '));
    await focusDiff();
    await d.key('Enter', { alt: true });
    // f1 marked; f0 is ok and f2 on hold: nothing open is left -> back to the review
    r = await untilRows((x) => stateOf(x, f1) === 'ok', 'Alt+Enter marks f1');
    let back = false;
    for (let i = 0; i < 40 && !back; i++) { await sleep(250); back = await d.eval(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /#${task.no} /.test(t.getAttribute('aria-label') || ''))`); }
    const h2 = await head();
    check('Alt+Enter on the last open file: marked, the review comes back, the hold is what is left', back && /확인 2\/3/.test(h2) && /보류 1/.test(h2), h2);
    check('the file looked at last is marked in the list', /\blast\b/.test(r.find((x) => x.path === f1).cls));
    await shot('2-after-alt-enter');

    // Alt+Enter walking: take the marks off f0 and f1, open f0, Alt+Enter goes to f1 (f2 is on hold)
    await d.webview(`(doc) => { for (const p of ${JSON.stringify([f0, f1])}) [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === p).querySelector('td.vck').click(); return true; }`, 8000, P);
    await untilRows((x) => stateOf(x, f0) === 'todo' && stateOf(x, f1) === 'todo', 'marks off');
    await d.webview(`(doc) => { [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === ${JSON.stringify(f0)}).click(); return true; }`, 8000, P);
    await waitTab(new RegExp(path.posix.basename(f0).replace('.', '\\.')), 'diff of f0');
    await sleep(800);
    await focusDiff();
    await d.key('Enter', { alt: true });
    const t1 = await waitTab(new RegExp(path.posix.basename(f1).replace('.', '\\.')), 'Alt+Enter to the next open file');
    let acts2 = [];
    for (let i = 0; i < 20 && !acts2.includes('확인 표시'); i++) { await sleep(250); acts2 = await actions(); }
    check('Alt+Enter: marks the file and opens the next open one (skipping the hold)', /1\/3|2\/3|3\/3/.test(t1) && acts2.includes('확인 표시'), t1);
    await d.key('Enter', { alt: true, shift: true });
    await d.waitFor(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`, 8000, 'hold note box');
    await d.key('Enter');
    r = await untilRows((x) => stateOf(x, f1) === 'hold', 'Alt+Shift+Enter holds');
    check('Alt+Shift+Enter: 보류', stateOf(r, f0) === 'ok' && stateOf(r, f1) === 'hold');
    await d.key('Escape');
    await sleep(600);

    // "남은 n개만"
    await d.webview(`(doc) => { const a = doc.querySelector('a.vfilter'); if (!a) return undefined; a.click(); return true; }`, 8000, P);
    r = await untilRows((x) => x.length === 2, '남은 것만');
    const h3 = await head();
    check('"남은 2개만" lists the files not marked (hold included), "모두 보기" brings all back', r.every((x) => x.path !== f0) && /모두 보기/.test(h3), h3);
    await d.webview(`(doc) => { doc.querySelector('a.vfilter').click(); return true; }`, 8000, P);
    await untilRows((x) => x.length === 3, '모두 보기');

    // ---------------------------------------------------------------- 3. a new commit to a marked file
    const abs = path.join(task.workPath, ...f0.split('/'));
    fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8') + '// after the check\r\n');
    await svc.commitTask(task.id, 'after the check');
    await d.webview(`(doc) => { const b = doc.querySelector('[data-cmd="refresh"]'); if (b) b.click(); return true; }`, 4000, P).catch(() => {});
    r = await untilRows((x) => stateOf(x, f0) === 'changed', '확인 후 바뀜', 20000);
    check('a commit to a marked file: 확인 후 바뀜 with "바뀐 부분"', /확인 후 바뀜/.test(r.find((x) => x.path === f0).text) && /바뀐 부분/.test(r.find((x) => x.path === f0).text) && /바뀜 1/.test(await head()), r.find((x) => x.path === f0).text);
    await d.webview(`(doc) => { [...doc.querySelectorAll('tr.file')].find((x) => JSON.parse(x.dataset.file).path === ${JSON.stringify(f0)}).querySelector('a.since').click(); return true; }`, 8000, P);
    const t2 = await waitTab(/확인한 때 ↔/, 'since diff');
    await sleep(800);
    const lines = await d.eval(`(() => { const e = [...document.querySelectorAll('.monaco-diff-editor .editor.original .view-lines')].find((x) => x.getBoundingClientRect().width > 0); return e ? e.innerText : ''; })()`);
    check('바뀐 부분: the file as marked ↔ now', !/after the check/.test(lines) && /mul|add|main/.test(lines), `${t2} · left: ${lines.slice(0, 60).replace(/\s+/g, ' ')}`);
    await shot('3-since');

    // ---------------------------------------------------------------- 4. 커밋 준비 with files left
    await d.key('Escape');
    await sleep(600);
    await d.webview(`(doc) => { doc.querySelector('button[data-cmd="commitSvn"]').click(); return true; }`, 8000, P);
    let modal = '';
    for (let i = 0; i < 40 && !/남아 있습니다/.test(modal); i++) { await sleep(250); modal = await d.eval(`(document.querySelector('.monaco-dialog-box') || {}).textContent || ''`); }
    check('커밋 준비 with files left (and holds) asks first', /확인 안 한 파일 d+개/.test(modal) && /보류 d+개/.test(modal), modal.replace(/s+/g, ' ').slice(0, 120));
    await d.key('Escape');
    await sleep(500);
    const prepared = await d.webview(`(doc) => doc.querySelector('.next-title').textContent`, 8000, P);
    check('Esc on that question: nothing prepared', !/커밋 준비됨/.test(prepared), prepared);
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
