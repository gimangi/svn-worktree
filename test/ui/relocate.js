'use strict';
require('../hide-windows');
/**
 * Moving a scope's data out of <working copy>.svnwt in a real VS Code window (the upgrade path):
 *   1) the committed version of this repository (git archive HEAD) builds a demo: scope home next to the working copy,
 *      one task with a git commit and an uncommitted file
 *   2) VS Code with the current source opens a workspace of the working copy + that task's worktree
 *   -> asked once ("옮길까요?"), "옮기기": data under <app home>\scopes, the worktree folder of the window follows,
 *      commits and uncommitted files as before, the old folder gone, and a new task works.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\relocate.js
 * SNAP_DIR=<folder>: screenshots of the steps there.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-reloc');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9342;
const OLD_REV = process.env.SVNWT_OLD_REV || 'HEAD';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
const lower = (p) => path.resolve(p).toLowerCase();
const inside = (p, dir) => lower(p) === lower(dir) || lower(p).startsWith(lower(dir) + path.sep);

function rm(p) { spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: p }, stdio: 'inherit', cwd: os.tmpdir() }); }
function run(exe, args, opts = {}) {
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, ...opts });
  if (r.status !== 0) throw new Error(`${path.basename(exe)} ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

/** The demo as the committed version makes it, plus a commit and an uncommitted file in its task. */
async function setup() {
  const tools = await require('../../src/core/env').requireTools();
  rm(ROOT);
  fs.mkdirSync(ROOT, { recursive: true });
  const old = path.join(ROOT, 'old-src');
  fs.mkdirSync(old);
  const tar = path.join(ROOT, 'old.tar');
  run(tools.git.path, ['-C', REPO, 'archive', '--format=tar', '-o', tar, OLD_REV, 'src', 'scripts', 'test/hide-windows.js', 'package.json']);
  run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', tar, '-C', old]);
  const demo = path.join(ROOT, 'demo');
  run(process.execPath, [path.join(old, 'scripts', 'make-demo.js'), demo], { env: nodeEnv });
  const prep = path.join(ROOT, 'prep.js');
  fs.writeFileSync(prep, `
    require(${JSON.stringify(path.join(old, 'test', 'hide-windows.js'))});
    const fs = require('fs'); const path = require('path');
    const { Service } = require(${JSON.stringify(path.join(old, 'src', 'core', 'service.js'))});
    (async () => {
      const svc = new Service();
      const t = svc.listTasks()[0];
      fs.writeFileSync(path.join(t.workPath, 'app', 'committed.txt'), 'committed before the move\\r\\n');
      await svc.commitTask(t.id, 'before the move');
      fs.writeFileSync(path.join(t.workPath, 'app', 'uncommitted.txt'), 'not committed\\r\\n');
      const s = svc.listScopes()[0];
      console.log(JSON.stringify({ id: t.id, no: t.no, title: t.title, workPath: t.workPath, worktree: t.worktree, home: s.home, scope: s.id }));
    })().catch((e) => { console.error(e && e.stack); process.exit(1); });
  `);
  const info = JSON.parse(run(process.execPath, [prep], { env: nodeEnv }).trim().split('\n').pop());
  const ws = path.join(ROOT, 'reloc.code-workspace');
  fs.writeFileSync(ws, JSON.stringify({ folders: [{ path: path.join(demo, 'wc') }, { path: info.workPath, name: `[svnwt] #${info.no} ${info.title}` }] }, null, 2));
  return { demo, wc: path.join(demo, 'wc'), ws, tools, ...info };
}

function launch(target) {
  const user = path.join(ROOT, 'ud', 'User');
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'svnwt.svnWatch': false, 'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never', 'chat.commandCenter.enabled': false, 'files.hotExit': 'off', 'window.dialogStyle': 'custom',
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
  }, null, 2));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', target];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-reloc-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-reloc*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

function extLog() {
  let out = '';
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/SVN Worktree\.log$/.test(e.name)) out += fs.readFileSync(p, 'utf8');
    }
  };
  walk(path.join(ROOT, 'ud', 'logs'));
  return out;
}

async function main() {
  killIsolated();
  const ctx = await setup();
  console.log('setup done', JSON.stringify({ home: ctx.home, workPath: ctx.workPath }));
  const results = [];
  const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };
  check('the committed version kept the scope next to the working copy', inside(ctx.home, path.join(ctx.demo, 'wc.svnwt')), ctx.home);

  const proc = await launch(ctx.ws);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  const SNAP = process.env.SNAP_DIR;
  const snap = async (name) => {
    if (!SNAP) return;
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(SNAP, { recursive: true });
    fs.writeFileSync(path.join(SNAP, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const toasts = () => d.eval(`[...document.querySelectorAll('.notifications-toasts .notification-list-item')].map((e) => ({ text: (e.querySelector('.notification-list-item-message') || e).textContent.trim(), buttons: [...e.querySelectorAll('.notification-list-item-buttons-container .monaco-button')].map((b) => b.textContent.trim()) }))`);
  const waitToast = async (re, timeout) => {
    const t0 = Date.now();
    for (;;) {
      const list = await toasts().catch(() => []);
      const hit = list.find((x) => re.test(x.text));
      if (hit) return hit;
      if (Date.now() - t0 > timeout) return null;
      await sleep(300);
    }
  };
  const folders = () => JSON.parse(fs.readFileSync(ctx.ws, 'utf8')).folders.map((f) => path.resolve(path.dirname(ctx.ws), f.path));
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);

    // asked without any command, a little after the start
    const ask = await waitToast(/옮길까요/, 90000);
    await snap('1-asked');
    check('asked once whether to move the data', !!ask && ask.buttons.includes('옮기기') && ask.buttons.includes('나중에'), ask ? `${ask.text} [${ask.buttons.join(' | ')}]` : JSON.stringify(await toasts()));
    if (!ask) throw new Error('no question: nothing to click');
    check('the question names the old and the new place', ask.text.includes(path.join(ctx.demo, 'wc.svnwt')) && ask.text.includes(path.join(ROOT, 'home', 'scopes')), ask.text);

    // the toast slides in: a click during that misses the button. Click until the question is gone.
    for (let i = 0; i < 5; i++) {
      await sleep(1000);
      if (!(await toasts()).some((x) => /옮길까요/.test(x.text))) break;
      await d.click('.notifications-toasts .notification-list-item-buttons-container .monaco-button', '옮기기').catch(() => {});
    }
    const done = await waitToast(/옮겼습니다|옮길 수 없습니다|실패|오류/, 180000);
    await snap('2-moved');
    check('moved, and said so', !!done && /옮겼습니다/.test(done.text), done ? done.text : JSON.stringify(await toasts()));
    await sleep(3000);

    const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'home', 'registry.json'), 'utf8'));
    const home = reg.scopes[0].home;
    check('scope data is under the app home', inside(home, path.join(ROOT, 'home', 'scopes')), home);
    const how = (/저장 위치 .* → .* \((rename|copy)\)/.exec(extLog()) || [])[1];
    console.log('  how:', how || '(not in the log)');

    const task = JSON.parse(fs.readFileSync(path.join(home, 'tasks', `${ctx.id}.json`), 'utf8'));
    check('the task points at the new worktree', inside(task.workPath, home) && fs.existsSync(task.workPath), task.workPath);
    const f = folders();
    check('the window follows: workspace folder is the new worktree, not the old', f.some((p) => lower(p) === lower(task.workPath)) && !f.some((p) => inside(p, ctx.home)) && lower(f[0]) === lower(ctx.wc), f.join(' | '));

    const git = (...a) => execFileSync(ctx.tools.git.path, ['-C', task.workPath, ...a], { encoding: 'utf8', windowsHide: true });
    let st = '';
    let lg = '';
    try { st = git('status', '--porcelain'); lg = git('log', '--oneline', '-3'); } catch (e) { st = 'ERR ' + e.message; }
    check('git works in the moved worktree: the commit and the uncommitted file are there', /uncommitted\.txt/.test(st) && /before the move/.test(lg), `${st.trim()} / ${lg.trim().split('\n')[0]}`);

    // the old folder: gone at once (rename) or after the window lets go of it (copy -> deleted in the background)
    let gone = false;
    for (let i = 0; i < 40 && !(gone = !fs.existsSync(path.join(ctx.demo, 'wc.svnwt'))); i++) await sleep(1000);
    check('nothing left next to the working copy', gone, gone ? '' : `left: ${fs.readdirSync(path.join(ctx.demo, 'wc.svnwt')).join(', ')} / trash: ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'home', 'registry.json'), 'utf8')).trash || [])}`);

    // the views still show the task, and its review opens
    await d.click('.activitybar .action-item .action-label', 'SVN Worktree');
    const row = await d.click('.monaco-list-row', ctx.title, { timeout: 30000 }).then(() => true).catch(() => false);
    check('the task is in the list', row);
    const review = row ? await d.webview(`(doc) => (doc.querySelector('tr.file') ? [...doc.querySelectorAll('tr.file')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim()).join(' | ') : undefined)`, 30000).catch((e) => 'ERR ' + e.message) : '';
    await snap('3-review');
    check('its review opens with the files of the moved worktree', /committed\.txt/.test(review) && /main\.cpp/.test(review) && !/^ERR/.test(review), review.slice(0, 200));

    // a new task after the move (the MCP server / another process: a fresh Service)
    const prep = path.join(ROOT, 'after.js');
    fs.writeFileSync(prep, `
      require(${JSON.stringify(path.join(REPO, 'test', 'hide-windows.js'))});
      const { Service } = require(${JSON.stringify(path.join(REPO, 'src', 'core', 'service.js'))});
      (async () => { const svc = new Service(); const t = await svc.createTask(${JSON.stringify(ctx.scope)}, { title: 'after the move' }); console.log(JSON.stringify({ workPath: t.workPath, mis: svc.misplacedScopes().length })); })().catch((e) => { console.error(e && e.stack); process.exit(1); });
    `);
    const after = JSON.parse(run(process.execPath, [prep], { env: nodeEnv }).trim().split('\n').pop());
    check('a new task gets its worktree in the new place, nothing left to move', inside(after.workPath, home) && fs.existsSync(after.workPath) && after.mis === 0, after.workPath);

    const left = await toasts();
    check('not asked again, no error notification', !left.some((x) => /옮길까요|실패|오류|Error/.test(x.text)), left.map((x) => x.text).join(' | '));
    const errs = extLog().split('\n').filter((l) => /저장 위치: |폴더 정리: |실패/.test(l) && !/저장 위치 .* → /.test(l));
    check('no failure in the extension log', !errs.length, errs.join(' / ').slice(0, 300));
  } finally {
    try { await Promise.race([cdp.send('Browser.close'), sleep(5000)]); } catch (_) { /* ignore */ }
    cdp.close();
    await sleep(2000);
    try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); proc.holder.kill(); } catch (_) { /* ignore */ }
    killIsolated();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `\n# ${failed.length} of ${results.length} checks FAILED` : `\n# all ${results.length} relocation checks passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => { console.error('FAILED:', e && e.stack); killIsolated(); process.exitCode = 1; });
