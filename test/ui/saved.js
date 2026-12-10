'use strict';
require('../hide-windows');
/**
 * 보관본 list in a real VS Code (hidden desktop), the extension from this working tree.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\saved.js
 *
 * 1. Changes thrown away earlier: a "보관본 1개" row under the scope, the set "변경 버리기 · 파일 2개", its files.
 * 2. A file row opens a read-only diff "보관본 ↔ working copy".
 * 3. The file row's inline 다시 꺼내기 puts it back; the set shows the one left.
 * 4. Palette 보관본 보기… → the set's files, Enter → back; the 보관본 row goes.
 * 5. Another set, inline 보관본 지우기 → one question → gone.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-savedui');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9344;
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
  for (const t of svc.listTasks()) { // not "just created by Copilot": no worktree folder added, no host restart
    const x = svc.resolveTask(t.id);
    x.task.createdAt = new Date(Date.now() - 3600 * 1000).toISOString();
    svc._saveTask(x.scope, x.task);
  }
  const scope = svc.listScopes()[0];
  const trunk = scope.svnPath;
  fs.appendFileSync(path.join(trunk, 'app', 'src', 'main.cpp'), '// mine\r\n');
  fs.writeFileSync(path.join(trunk, 'app', 'notes.txt'), 'my notes\r\n');
  await svc.discardScopeChanges(scope.id, ['app/src/main.cpp', 'app/notes.txt']);
  return { svc, scope, trunk, wc: path.join(demo, 'wc') };
}

function launch(folder) {
  const env = { ...process.env, SVNWT_NO_HOUSEKEEPING: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-savedui-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-savedui*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { svc, scope, trunk, wc } = await setup();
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
  const ROW = '.sidebar .pane-body .monaco-list-row';
  // tree rows: label + description as drawn
  const rows = () => d.eval(`[...document.querySelectorAll(${JSON.stringify(ROW)})].map((r) => ({
    label: (r.querySelector('.label-name') || r).textContent.trim(),
    desc: ((r.querySelector('.label-description') || {}).textContent || '').trim(),
    expanded: r.getAttribute('aria-expanded'),
  }))`);
  const row = async (label) => (await rows()).find((r) => r.label === label);
  const waitRow = (label, ms = 15000) => d.waitFor(`[...document.querySelectorAll(${JSON.stringify(ROW)})].some((r) => (r.querySelector('.label-name') || r).textContent.trim() === ${JSON.stringify(label)})`, ms, `row ${label}`);
  const clickRow = async (label) => {
    const p = await d.eval(`(() => { const r = [...document.querySelectorAll(${JSON.stringify(ROW)})].find((x) => (x.querySelector('.label-name') || x).textContent.trim() === ${JSON.stringify(label)}); if (!r) return null; r.scrollIntoView(); const b = r.querySelector('.label-name').getBoundingClientRect(); return { x: b.left + 5, y: b.top + b.height / 2 }; })()`);
    if (!p) throw new Error(`row not found: ${label}`);
    await d.mouse('mouseMoved', p.x, p.y); await d.mouse('mousePressed', p.x, p.y); await d.mouse('mouseReleased', p.x, p.y);
    await sleep(600);
  };
  // the inline button of a row: hover the row first (they are drawn on hover / selection)
  const inline = async (label, action) => {
    await clickRow(label);
    const p = await d.eval(`(() => { const r = [...document.querySelectorAll(${JSON.stringify(ROW)})].find((x) => (x.querySelector('.label-name') || x).textContent.trim() === ${JSON.stringify(label)}); const a = r && [...r.querySelectorAll('.actions .action-label')].find((x) => (x.getAttribute('aria-label') || '').startsWith(${JSON.stringify(action)})); if (!a) return null; const b = a.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    if (!p) throw new Error(`inline ${action} not found on ${label}`);
    await d.mouse('mouseMoved', p.x, p.y); await d.mouse('mousePressed', p.x, p.y); await d.mouse('mouseReleased', p.x, p.y);
    await sleep(800);
  };
  const dialog = () => d.eval(`[...document.querySelectorAll('.monaco-dialog-box .dialog-message-text, .monaco-dialog-box .dialog-message-detail')].map((e) => e.textContent.trim()).join(' / ')`);
  const R = (rel) => { try { return fs.readFileSync(path.join(trunk, ...rel.split('/')), 'utf8'); } catch (_) { return null; } };
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');

    // ---------------------------------------------------------------- 1. the row and the set
    await waitRow('보관본', 30000);
    const top = await row('보관본');
    await clickRow('보관본');
    await waitRow('변경 버리기');
    const set = await row('변경 버리기');
    await clickRow('변경 버리기');
    await waitRow('main.cpp');
    await shot('1-tree');
    check('scope shows 보관본 1개; the set 변경 버리기 with 2 files', top.desc === '1개' && /파일 2개/.test(set.desc) && !!(await row('notes.txt')), `${JSON.stringify(top)} ${JSON.stringify(set)}`);

    // ---------------------------------------------------------------- 2. diff
    await clickRow('main.cpp');
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab')].some((t) => /보관본 ↔ working copy/.test(t.getAttribute('aria-label') || ''))`, 15000, 'diff tab');
    await sleep(1500);
    const diff = await d.eval(`(() => {
      const ed = document.querySelector('.editor-instance .monaco-diff-editor');
      const orig = ed && ed.querySelector('.editor.original .view-lines');
      return { has: !!ed, left: orig ? orig.innerText.replace(/\\u00a0/g, ' ') : '' };
    })()`);
    await shot('2-diff');
    check('file row opens 보관본 ↔ working copy, the saved side has the thrown-away line', diff.has && /\/\/ mine/.test(diff.left), JSON.stringify(diff).slice(0, 200));

    // ---------------------------------------------------------------- 3. inline restore of one file
    await d.command('View: Close All Editors');
    await d.command('SVN Worktree: Focus on 작업 View');
    await waitRow('main.cpp');
    await inline('main.cpp', '다시 꺼내기');
    let back = false;
    for (let i = 0; i < 40 && !back; i++) { await sleep(250); back = /\/\/ mine/.test(R('app/src/main.cpp') || ''); }
    await waitRow('notes.txt');
    await sleep(800);
    const after = await row('변경 버리기');
    await shot('3-restored');
    check('inline 다시 꺼내기: main.cpp back in the working copy, the set lists the other one', back && after && /파일 1개/.test(after.desc) && !(await row('main.cpp')), JSON.stringify(after));

    // ---------------------------------------------------------------- 4. palette → quick pick → Enter
    await d.command('SVN Worktree: 보관본 보기');
    await d.waitFor(`[...document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row')].some((x) => /변경 버리기/.test(x.getAttribute('aria-label') || ''))`, 10000, 'set pick');
    await d.key('Enter');
    await d.waitFor(`[...document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row')].some((x) => /notes\\.txt/.test(x.getAttribute('aria-label') || ''))`, 10000, 'file pick');
    const qtitle = await d.eval(`(document.querySelector('.quick-input-widget .quick-input-title') || {}).textContent || ''`);
    await shot('4-quickpick');
    await d.key('Enter');
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { await sleep(250); gone = R('app/notes.txt') === 'my notes\r\n' && !(await row('보관본')); }
    check('보관본 보기: files pick, Enter puts them back, the 보관본 row goes', /보관본: 변경 버리기/.test(qtitle) && gone && svc.savedCount(scope.id) === 0, `${qtitle} · ${R('app/notes.txt')}`);

    // ---------------------------------------------------------------- 5. delete a set
    fs.writeFileSync(path.join(trunk, 'app', 'notes.txt'), 'second notes\r\n');
    await svc.discardScopeChanges(scope.id, ['app/notes.txt']);
    await d.command('SVN Worktree: Focus on 작업 View');
    await waitRow('보관본', 20000);
    await clickRow('보관본');
    await waitRow('변경 버리기');
    await inline('변경 버리기', '보관본 지우기');
    await d.waitFor(`!!document.querySelector('.monaco-dialog-box')`, 10000, 'question');
    const q = await dialog();
    await shot('5-dialog');
    await d.click('.monaco-dialog-box .dialog-buttons .monaco-button', '지우기');
    let deleted = false;
    for (let i = 0; i < 40 && !deleted; i++) { await sleep(250); deleted = svc.savedCount(scope.id) === 0 && !(await row('보관본')); }
    check('보관본 지우기: one question, then the set and the row are gone', /보관본을 지울까요/.test(q) && /되살릴 수 없습니다/.test(q) && deleted, q);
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
