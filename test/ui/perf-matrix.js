'use strict';
require('../hide-windows');
/**
 * What makes VS Code hang ("The window is not responding") or grow: one factor at a time, measured.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\perf-matrix.js [--no-setup]
 * env WS=0: only the working copy is open (worktrees not workspace folders). FILES=5000 source files in the scope.
 * REVIEW=0: no review (작업 화면) open and the task not expanded in the tree; REVIEW=2: review open, task collapsed
 * in the tree; REVIEW=3: task expanded in the tree, review closed (default 1: both, as after clicking a task).
 * PHASES=idle,events,commit: only phases whose name has one.
 * TASK=1: open (and commit to) "perf 1", a task with one changed file (perf 0 collects thousands over the runs).
 * EXT=<folder>: run that copy of the extension instead of this repository (to compare with an earlier version).
 * Per phase: renderer main-thread long tasks (sum / max ms), worst heartbeat lag (a 100 ms timer in the window:
 * how long the UI was frozen), CPU seconds per process kind, renderer JS heap.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-perf');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9336;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
const WS = process.env.WS !== '0';
const FILES = Number(process.env.FILES || 5000);
const PHASE_MS = Number(process.env.PHASE_MS || 20000);
const REVIEW = process.env.REVIEW === undefined ? 1 : Number(process.env.REVIEW);
const PHASES = (process.env.PHASES || '').split(',').map((x) => x.trim()).filter(Boolean);
const TASK = Number(process.env.TASK || 0);
const EXT = process.env.EXT ? path.resolve(process.env.EXT) : REPO;

async function setup() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: ROOT }, stdio: 'inherit' });
  fs.mkdirSync(ROOT, { recursive: true });
  const demo = path.join(ROOT, 'demo');
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'make-demo.js'), demo], { env: nodeEnv, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  const env = require('../../src/core/env');
  const t = await env.requireTools();
  const svn = (...a) => execFileSync(t.svn.path, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
  const trunk = path.join(demo, 'wc', 'trunk');
  const src = path.join(trunk, 'src');
  for (let i = 0; i < FILES; i++) {
    const d = path.join(src, `Module${Math.floor(i / 100)}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `Class${i}.cs`), Array.from({ length: 80 }, (_, j) => `    // Class${i} line ${j}`).join('\r\n') + '\r\n');
  }
  svn('add', '-q', src);
  svn('commit', '-q', '-m', 'big tree', trunk);
  svn('update', '-q', trunk);
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  const scope = svc.listScopes()[0];
  await svc.refreshScope(scope.id);
  for (let i = 0; i < 3; i++) {
    const task = await svc.createTask(scope.id, { title: `perf ${i}` });
    fs.appendFileSync(path.join(task.workPath, 'src', 'Module0', 'Class0.cs'), `// change ${i}\r\n`);
    await svc.commitTask(task.id, `perf ${i}`);
  }
}

function launch(open) {
  const user = path.join(ROOT, 'ud', 'User');
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'svnwt.svnWatch': false, 'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never', 'chat.commandCenter.enabled': false, 'window.dialogStyle': 'custom',
    'svnwt.addWorktreeToWorkspace': WS ? 'always' : 'never',
    ...(process.env.SVNWT_SETTINGS ? JSON.parse(process.env.SVNWT_SETTINGS) : {}),
  }, null, 2));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${EXT}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', open];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-perf-test');
}

/** CPU seconds and private MB per process kind of the isolated VS Code (and its children: git, svn …). */
function procStats() {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "$all = Get-CimInstance Win32_Process; $ids = @($all | Where-Object { $_.CommandLine -like '*svnwt-perf*' } | ForEach-Object { $_.ProcessId }); " +
    "for ($i = 0; $i -lt 3; $i++) { $ids += @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }) }; " +
    "$all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object { $c = [string]$_.CommandLine; $k = if ($c -match '--type=renderer') { 'renderer' } elseif ($c -match 'utility-sub-type=([\\w.]+)') { $matches[1] -replace 'node.mojom.NodeService','node' } elseif ($c -match '--type=(\\w+)') { $matches[1] } elseif ($c -match 'server.js') { 'mcp' } else { $_.Name -replace '\\.exe$','' }; '{0}|{1}|{2}' -f $k, (($_.UserModeTime + $_.KernelModeTime) / 1e7), [math]::Round($_.PrivatePageCount/1MB) }"], { encoding: 'utf8' });
  const out = {};
  for (const l of r.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const [k, cpu, mb] = l.split('|');
    const o = out[k] || (out[k] = { cpu: 0, mb: 0, n: 0, each: [] });
    o.cpu += Number(cpu); o.mb += Number(mb); o.n++; o.each.push(Number(mb));
  }
  return out;
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*svnwt-perf*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const PROBE = `(() => {
  if (window.__perf) { const p = window.__perf; const r = { lt: Math.round(p.lt), ltMax: Math.round(p.ltMax), ltN: p.ltN, lag: Math.round(p.lag) }; p.lt = 0; p.ltMax = 0; p.ltN = 0; p.lag = 0; return r; }
  const p = window.__perf = { lt: 0, ltMax: 0, ltN: 0, lag: 0, last: performance.now() };
  new PerformanceObserver((l) => { for (const e of l.getEntries()) { p.lt += e.duration; p.ltN++; if (e.duration > p.ltMax) p.ltMax = e.duration; } }).observe({ entryTypes: ['longtask'] });
  setInterval(() => { const n = performance.now(); const lag = n - p.last - 100; if (lag > p.lag) p.lag = lag; p.last = n; }, 100);
  return null;
})()`;

async function main() {
  killIsolated();
  if (!process.argv.includes('--no-setup')) await setup();
  console.log(`setup done (files ${FILES}, worktrees in workspace: ${WS})`);
  const { Service } = require('../../src/core/service');
  const store = require('../../src/core/store');
  const svc = new Service();
  const tasks = svc.listTasks().filter((t) => /^perf /.test(t.title));
  const wc = path.join(ROOT, 'demo', 'wc');
  let open = wc;
  if (WS) {
    open = path.join(ROOT, 'perf.code-workspace');
    fs.writeFileSync(open, JSON.stringify({ folders: [{ path: wc }, ...tasks.map((t) => ({ path: t.workPath, name: `[svnwt] #${t.no} ${t.title}` }))] }, null, 1));
  }
  const proc = await launch(open);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  const heap = async () => { try { const m = await cdp.send('Performance.getMetrics'); return Math.round(m.metrics.find((x) => x.name === 'JSHeapUsedSize').value / 1048576); } catch (_) { return -1; } };
  const rows = [];
  const phase = async (name, work) => {
    if (PHASES.length && !PHASES.some((p) => name.includes(p))) return;
    await d.eval(PROBE);
    const before = procStats();
    const h0 = await heap();
    const t0 = Date.now();
    let stop = false;
    const loop = work ? (async () => { while (!stop) await work(); })() : null;
    while (Date.now() - t0 < PHASE_MS) await sleep(500);
    stop = true;
    if (loop) await loop;
    await sleep(1500); // let the window catch up with what the phase caused
    const p = await d.eval(PROBE);
    const after = procStats();
    const cpu = {};
    for (const k of Object.keys(after)) cpu[k] = +((after[k].cpu - ((before[k] || {}).cpu || 0))).toFixed(1);
    const row = { phase: name, longTaskMs: p.lt, longTaskMax: p.ltMax, longTasks: p.ltN, worstFreezeMs: p.lag, heapMB: `${h0}→${await heap()}`, cpu, mb: Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v.mb])), rendererMB: ((after.renderer || {}).each || []).sort((a, b) => b - a).join('+') };
    rows.push(row);
    console.log(JSON.stringify(row));
  };
  try {
    await d.init();
    await cdp.send('Performance.enable');
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(15000); // startup work (git scans, indexing) settles
    // the side bar is as the last run left it, and clicking the icon of the view that is shown hides it
    const TREE_SHOWN = `[...document.querySelectorAll('.monaco-list-row')].some((e) => (e.textContent || '').includes('perf ${TASK}'))`;
    if (!(await d.eval(TREE_SHOWN))) await d.click('.activitybar .action-item .action-label', 'SVN Worktree').catch(() => {});
    await d.waitFor(TREE_SHOWN, 15000, 'task tree');
    if (REVIEW) await d.click('.monaco-list-row', `perf ${TASK}`, { timeout: 15000 }).catch(() => {});
    if (REVIEW === 2) await d.key('ArrowLeft'); // the click expanded the task: collapse it, the review stays
    if (REVIEW === 3) { await sleep(3000); await d.command('View: Close All Editors'); }
    await sleep(5000);
    // the review must be shown and keep up with the commits (refreshes are throttled, not lost)
    const reviewCommits = () => d.webview(`(doc) => { const m = /커밋 (\\d+)개/.exec(doc.body.textContent); return m ? +m[1] : -1; }`, 15000).catch(() => -2);
    console.log(REVIEW && REVIEW !== 3 ? `review open (task ${REVIEW === 2 ? 'collapsed' : 'expanded'} in the tree), commits shown: ${await reviewCommits()}` : `no review open${REVIEW === 3 ? ' (task expanded in the tree)' : ''}`);
    await phase('idle (review open)');
    let k = 0;
    await phase('svnwt events every 0.5 s (agent MCP calls)', async () => { store.touchEvents({ perf: k++ }); await sleep(500); });
    await phase('agent git commit every 2 s', async () => {
      const t = tasks[TASK];
      fs.appendFileSync(path.join(t.workPath, 'src', 'Module1', 'Class100.cs'), `// ${k++}\r\n`);
      try { await svc.commitTask(t.id, `perf ${k}`); } catch (_) { /* index.lock */ }
      await sleep(2000);
    });
    const real = (await svc.taskInfo(tasks[TASK].id, { checkSvn: false })).commits.length;
    if (REVIEW && REVIEW !== 3) console.log(`after the commits: review shows ${await reviewCommits()}, git has ${real}`);
    const churn = (dir) => async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(dir, `Lib${i}.dll`), `x${k}`);
      k++;
      await sleep(3000);
    };
    // build output that is not in svn:ignore (src/bin here): untracked for git in the worktree
    await phase('build output (not ignored) in a worktree, 3000 files / 3 s', churn(path.join(tasks[0].workPath, 'src', 'bin')));
    await phase('idle after worktree build output', null);
    await phase('build output in the SVN working copy, 3000 files / 3 s', churn(path.join(wc, 'trunk', 'src', 'bin')));
    await phase('idle at the end', null);
  } finally {
    cdp.close();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
    killIsolated();
  }
  console.log('\nphase | long tasks ms (max) | worst freeze ms | heap MB | CPU s renderer / exthost / git+other');
  for (const r of rows) {
    const other = Object.entries(r.cpu).filter(([k]) => !['renderer', 'node'].includes(k)).map(([k, v]) => `${k} ${v}`).join(', ');
    console.log(`${r.phase} | ${r.longTaskMs} (${r.longTaskMax}) | ${r.worstFreezeMs} | ${r.heapMB} | ${r.cpu.renderer} / ${r.cpu.node} / ${other}`);
  }
}

main().catch((e) => { console.error('FAILED', e && e.stack); killIsolated(); process.exit(1); });
