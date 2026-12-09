'use strict';
require('../hide-windows');
/**
 * 여러 작업 보관 in a real VS Code (hidden desktop), the extension from this working tree.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\bulk-archive.js
 *
 * 1. The task view's title button puts checkboxes on the task rows; the title says how many are checked.
 * 2. Esc leaves the mode: no checkboxes.
 * 3. Check two of three, 선택한 작업 보관 → one question listing both → both archived, the third stays, the mode ends.
 * 4. With the task view hidden (palette): a quick pick with checkboxes instead.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-bulkarch');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9343;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });

async function setup() {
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
    'workbench.secondarySideBar.defaultVisibility': 'hidden', 'svnwt.autoAddWorktrees': 'never',
  }, null, 2));
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  const scope = svc.listScopes()[0];
  await svc.createTask(scope.id, { title: 'bulk one' });
  await svc.createTask(scope.id, { title: 'bulk two' });
  for (const t of svc.listTasks()) { // not "just created by Copilot": no worktree folder added, no host restart
    const x = svc.resolveTask(t.id);
    x.task.createdAt = new Date(Date.now() - 3600 * 1000).toISOString();
    svc._saveTask(x.scope, x.task);
  }
  return { svc, wc: path.join(demo, 'wc') };
}

function launch(folder) {
  const env = { ...process.env, SVNWT_NO_HOUSEKEEPING: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-bulkarch-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-bulkarch*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { svc, wc } = await setup();
  const proc = await launch(wc);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  const shot = async (n) => {
    try {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
      fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'shots', `${n}.jpg`), Buffer.from(data, 'base64'));
    } catch (_) { /* diagnostics only */ }
  };
  // task rows of the tree: label, whether a checkbox is drawn and whether it is checked
  const rows = () => d.eval(`[...document.querySelectorAll('.sidebar .pane-body .monaco-list-row')].map((r) => {
    const cb = r.querySelector('.custom-view-tree-node-item-checkbox');
    return { label: (r.getAttribute('aria-label') || '').split(',')[0], cb: !!cb, on: !!(cb && (cb.classList.contains('checked') || cb.getAttribute('aria-checked') === 'true' || cb.querySelector('.codicon-check'))) };
  }).filter((x) => /^#\\d+ /.test(x.label))`);
  const titleActions = () => d.eval(`[...document.querySelectorAll('.sidebar .title-actions .action-label, .sidebar .pane-header .actions .action-label')].filter((a) => a.getBoundingClientRect().width > 0).map((a) => (a.getAttribute('aria-label') || '').split(' (')[0])`);
  const viewTitle = () => d.eval(`[...document.querySelectorAll('.sidebar .pane-body .message')].filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.textContent.replace(/\\s+/g, ' ').trim()).join(' | ')`);
  const dialog = () => d.eval(`[...document.querySelectorAll('.monaco-dialog-box .dialog-message-text, .monaco-dialog-box .dialog-message-detail')].map((e) => e.textContent.trim()).join(' / ')`);
  const live = () => svc.listTasks().map((t) => t.title).sort();
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');
    await d.waitFor(`[...document.querySelectorAll('.sidebar .pane-body .monaco-list-row')].filter((r) => /^#\\d+ /.test(r.getAttribute('aria-label') || '')).length === 3`, 30000, 'three task rows');
    const before = await titleActions();
    check('title bar: 여러 작업 보관 button, no checkboxes yet', before.includes('여러 작업 보관') && !(await rows()).some((r) => r.cb), before.join(' | '));

    // ---------------------------------------------------------------- 1. checkboxes
    await d.click('.sidebar .action-label', '여러 작업 보관');
    await d.waitFor(`!!document.querySelector('.sidebar .custom-view-tree-node-item-checkbox')`, 10000, 'checkboxes');
    await sleep(500);
    let r = await rows();
    let acts = await titleActions();
    await shot('1-select');
    check('checkboxes on every task row, none checked (nothing committed)', r.length === 3 && r.every((x) => x.cb && !x.on), JSON.stringify(r));
    check('title bar swaps to 선택한 작업 보관 / 선택 취소, "0개 선택"', acts.includes('선택한 작업 보관') && acts.includes('선택 취소') && !acts.includes('새 작업') && /보관할 작업 0개 선택/.test(await viewTitle()), `${acts.join(' | ')} · ${await viewTitle()}`);

    // ---------------------------------------------------------------- 2. Esc
    await d.click('.sidebar .pane-body .monaco-list-row', 'bulk one'); // focus in the tree (opens the review beside, focus stays)
    await sleep(800);
    await d.eval(`document.querySelector('.sidebar .pane-body .monaco-list').focus()`);
    await d.key('Escape');
    let gone = false;
    for (let i = 0; i < 30 && !gone; i++) { await sleep(200); gone = !(await rows()).some((x) => x.cb); }
    check('Esc in the tree leaves the mode', gone && (await titleActions()).includes('여러 작업 보관'), (await titleActions()).join(' | '));

    // ---------------------------------------------------------------- 3. check two, archive
    await d.click('.sidebar .action-label', '여러 작업 보관');
    await d.waitFor(`!!document.querySelector('.sidebar .custom-view-tree-node-item-checkbox')`, 10000, 'checkboxes again');
    await sleep(400);
    for (const title of ['bulk one', 'bulk two']) {
      await d.eval(`(() => { const row = [...document.querySelectorAll('.sidebar .pane-body .monaco-list-row')].find((x) => (x.getAttribute('aria-label') || '').includes(${JSON.stringify(title)})); row.querySelector('.custom-view-tree-node-item-checkbox').scrollIntoView(); })()`);
      const at = await d.eval(`(() => { const row = [...document.querySelectorAll('.sidebar .pane-body .monaco-list-row')].find((x) => (x.getAttribute('aria-label') || '').includes(${JSON.stringify(title)})); const b = row.querySelector('.custom-view-tree-node-item-checkbox').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
      await d.mouse('mouseMoved', at.x, at.y);
      await d.mouse('mousePressed', at.x, at.y);
      await d.mouse('mouseReleased', at.x, at.y);
      await sleep(400);
    }
    r = await rows();
    await shot('3-checked');
    check('two checked, "2개 선택"', r.filter((x) => x.on).map((x) => /bulk (one|two)/.exec(x.label)[0]).sort().join(',') === 'bulk one,bulk two' && /보관할 작업 2개 선택/.test(await viewTitle()), `${JSON.stringify(r)} · ${await viewTitle()}`);
    await d.click('.sidebar .action-label', '선택한 작업 보관');
    await d.waitFor(`!!document.querySelector('.monaco-dialog-box')`, 10000, 'confirmation');
    const q = await dialog();
    await shot('3-dialog');
    check('one question listing both tasks', /작업 2개를 보관할까요\?/.test(q) && /bulk one/.test(q) && /bulk two/.test(q) && !/main에서 mul 사용/.test(q), q);
    await d.click('.monaco-dialog-box .dialog-buttons .monaco-button', '보관');
    let left = [];
    for (let i = 0; i < 100; i++) { await sleep(300); left = live(); if (left.length === 1) break; }
    let off = false;
    for (let i = 0; i < 30 && !off; i++) { await sleep(200); off = !(await rows()).some((x) => x.cb); }
    await shot('3-done');
    check('both archived, the third stays, mode ended', left.join() === 'main에서 mul 사용' && off && svc.listArchived().length === 2,
      `${left.join(', ')} · archived ${svc.listArchived().map((t) => t.title).join(', ')}`);

    // ---------------------------------------------------------------- 4. palette with the tree hidden: quick pick
    await d.command('View: Show Explorer');
    await sleep(800);
    await d.command('SVN Worktree: 여러 작업 보관');
    await d.waitFor(`!!document.querySelector('.quick-input-widget .quick-input-list .monaco-list-row')`, 10000, 'quick pick');
    const qp = await d.eval(`({ title: (document.querySelector('.quick-input-widget .quick-input-title') || {}).textContent || '', items: [...document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row')].map((x) => x.getAttribute('aria-label') || ''), checkboxes: document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row input[type=checkbox], .quick-input-widget .quick-input-list .monaco-list-row .monaco-custom-toggle').length })`);
    await shot('4-quickpick');
    check('tree hidden: quick pick with checkboxes', /여러 작업 보관/.test(qp.title) && qp.items.length === 1 && qp.checkboxes >= 1, JSON.stringify(qp));
    await d.key('Escape');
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
