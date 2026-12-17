'use strict';
require('../hide-windows');
/**
 * Going back after a jump made by mistake.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\nav-back.js
 * 1. The mouse back button (VS Code's Go Back, Alt+←) returns to where Alt+↓ jumped from, also when the next change is
 *    only a few lines away (VS Code keeps no history entry for a cursor move of the API within 10 lines).
 * 2. Alt+Shift+↓ from a file whose blocks are all read goes to the next file; Alt+Shift+↑ right after it comes back to
 *    the line it left (the blocks there are read: "previous unread" would pass over them). After the cursor moved,
 *    Alt+Shift+↑ is "previous unread" again.
 * 3. The mouse back button after a jump into another file: not yet (VS Code drops the history of the preview diff tab
 *    the next file's diff replaces); only reported, NAVBACK_ACROSS=1 makes it a check.
 *
 * The demo task's file gets changes at lines 3, 6 and 9 of its base, a second file one at its top and one 150 lines down.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-navback');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9343;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
const rmTree = (p) => spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: p }, stdio: 'inherit' });

async function setup() {
  rmTree(ROOT);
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
  for (const t of svc.listTasks()) {
    const x = svc.resolveTask(t.id);
    x.task.createdAt = new Date(Date.now() - 3600 * 1000).toISOString();
    svc._saveTask(x.scope, x.task);
  }
  const task = svc.listTasks()[0];
  const { scope } = svc.resolveTask(task.id);
  const info = await svc.taskInfo(task.id, { checkSvn: false });
  const file = info.files.find((f) => f.status === 'M');
  // a second changed file, after the first one in the list
  const tracked = spawnSync('git', ['-C', task.workPath, 'ls-files'], { encoding: 'utf8' }).stdout.split('\n').filter((p) => p && p > file.path && /\.(cpp|h|cs|txt|js)$/.test(p));
  if (!tracked.length) throw new Error('no second file to change');
  const second = path.join(task.workPath, ...tracked[0].split('/'));
  // two blocks far apart: the one at the end is not on screen with the first
  const sl = fs.readFileSync(second, 'utf8').split(/\r?\n/);
  sl[1] = '// navback second file top';
  for (let i = 0; i < 150; i++) sl.push(`// navback filler ${i}`);
  sl.push('// navback second file end');
  fs.writeFileSync(second, sl.join('\n'));
  // committed on the task's branch: a file changed only in the worktree is not in the task's list yet
  const git = (...a) => { const x = spawnSync('git', ['-C', task.workPath, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); if (x.status !== 0) throw new Error(x.stderr); };
  git('add', tracked[0]);
  git('commit', '-m', 'navback second file');
  const { base } = await svc._range(scope, task);
  const show = spawnSync('git', ['-C', task.workPath, 'show', `${base}:${file.path}`], { encoding: 'utf8' });
  if (show.status !== 0) throw new Error('git show: ' + show.stderr);
  const eol = /\r\n/.test(show.stdout) ? '\r\n' : '\n';
  const lines = show.stdout.split(/\r?\n/);
  for (const n of [3, 6, 9]) lines[n - 1] = `// navback changed line ${n}`;
  fs.writeFileSync(path.join(task.workPath, ...file.path.split('/')), lines.join(eol));
  const hunks = await svc.changeLines(task.id, file.path, file.from);
  return { svc, task, file, hunks, wc: path.join(demo, 'wc') };
}

function launch(folder) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', ...(process.env.NAVBACK_TRACE ? ['--log=trace'] : []), '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-navback-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-navback*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { task, file, hunks, wc } = await setup();
  const name = path.posix.basename(file.path);
  console.log(`${file.path}: blocks at`, hunks.map((h) => h.new).join(', '));
  const proc = await launch(wc);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  const activeTab = () => d.eval(`([...document.querySelectorAll('.tabs-container .tab.active')].map((t) => t.getAttribute('aria-label') || '')[0] || '')`);
  const cursorLine = async () => Number((/Ln (\d+)/.exec(await d.eval(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent).join(' | ')`)) || [])[1] || 0);
  const settle = async () => { let a = -1, b = await cursorLine(); for (let i = 0; i < 20 && a !== b; i++) { await sleep(250); a = b; b = await cursorLine(); } return b; };
  const at = async () => `${(await activeTab()).split(' ')[0]}:${await settle()}`;
  const mouseBack = async () => {
    const p = await d.eval(`(() => { const e = document.querySelector('.editor-group-container.active .editor-container') || document.querySelector('.editor-group-container'); const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'back', buttons: 8, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'back', buttons: 0, clickCount: 1 });
    await sleep(600);
  };
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');
    await d.waitFor(`document.querySelectorAll('.sidebar .pane-body .monaco-list-row').length > 1`, 30000, 'task tree');
    await d.click('.sidebar .pane-body .monaco-list-row', `#${task.no} `);
    await d.webview(`(doc) => !!doc.querySelector('tr.file')`, 20000, `${task.no}-`);
    await d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => x.textContent.includes(${JSON.stringify(name)})); r.click(); return true; }`, 8000, `${task.no}-`);
    await d.waitFor(`!!document.querySelector('.editor-group-container .monaco-diff-editor .view-line')`, 15000, 'diff');
    await sleep(1500);
    await d.key('ArrowDown', { alt: true }); // the diff opened on the first change: the first Alt+↓ stays there
    const start = await at();

    // ---------------------------------------------------------------- Alt+↓ through the blocks, then back
    const seen = [start];
    for (let i = 0; i < 2; i++) { await d.key('ArrowDown', { alt: true }); seen.push(await at()); }
    console.log('Alt+↓:', seen.join(' → '));
    const back = [];
    for (let i = 0; i < 2; i++) { await mouseBack(); back.push(await at()); }
    console.log('back :', back.join(' → '));
    check('Alt+↓ x2 in one file (3 lines apart), back x2: each step returns to where the jump before it started',
      new Set(seen).size === 3 && back.join() === seen.slice(0, 2).reverse().join(), `${seen.join(' → ')} | back ${back.join(' → ')}`);

    // ---------------------------------------------------------------- Alt+Shift+↓ into the next file, Alt+Shift+↑ back
    await sleep(1500); // the blocks on screen are read after 0.5 s
    let before = await at(), there = before;
    for (let i = 0; i < 6 && there.split(':')[0] === before.split(':')[0]; i++) { before = there; await d.key('ArrowDown', { alt: true, shift: true }); await sleep(800); there = await at(); }
    await d.key('ArrowUp', { alt: true, shift: true });
    const undone = await at();
    check('Alt+Shift+↓ into another file, Alt+Shift+↑ at once: back at the line it left', there.split(':')[0] !== before.split(':')[0] && undone === before, `${before} → ${there} → ${undone}`);
    await d.key('ArrowDown', { alt: true, shift: true });
    const again = await at();
    await d.key('ArrowDown');
    await d.key('ArrowUp', { alt: true, shift: true });
    const moved = await at();
    check('after the cursor moved, Alt+Shift+↑ does not go back to the line the jump left', again.split(':')[0] === there.split(':')[0] && moved.split(':')[0] === there.split(':')[0], `${undone} → ${again} → ↓ → ${moved}`);
    await d.key('Escape'); // "모두 확인했습니다" when nothing is left

    // ---------------------------------------------------------------- the mouse back button after a jump into another file
    await mouseBack();
    const returned = await at();
    (process.env.NAVBACK_ACROSS ? check : (n, ok, note) => console.log(`${ok ? 'PASS' : 'NOT YET'} ${n} — ${note}`))('Alt+Shift+↓ into another file, mouse back: the file and line it left', returned === before, `${there} → back ${returned}`);
  } catch (e) {
    check('ran to the end', false, e.message.split('\n')[0]);
  } finally {
    try { await Promise.race([cdp.send('Browser.close'), sleep(5000)]); } catch (_) { /* ignore */ }
    cdp.close();
    await sleep(2000);
    killIsolated();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); killIsolated(); process.exit(1); });
