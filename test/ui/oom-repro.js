'use strict';
require('../hide-windows');
/**
 * Renderer memory while opening task diffs ("window terminated unexpectedly (reason: 'oom', code: -536870904)").
 * Builds a demo whose task changes large files, starts VS Code (hidden desktop, extension from source), opens each
 * file's diff from the review and logs the renderer's memory after each one.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\oom-repro.js [--no-setup]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, execFileSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-oom');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9334;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });

const rnd = (n) => crypto.randomBytes(n);
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\r\n') + '\r\n';

async function setup() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: ROOT }, stdio: 'inherit' });
  fs.mkdirSync(ROOT, { recursive: true });
  const demo = path.join(ROOT, 'demo');
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'make-demo.js'), demo], { env: nodeEnv, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  const env = require('../../src/core/env');
  const t = await env.requireTools();
  const svn = (...a) => execFileSync(t.svn.path, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const trunk = path.join(demo, 'wc', 'trunk');
  const big = path.join(trunk, 'big');
  fs.mkdirSync(big, { recursive: true });
  const words = (i, salt) => `    public int Field${i} = ${(i * 7919 + salt) % 100000}; // ${crypto.createHash('md5').update(String(i + salt)).digest('hex')}`;
  const BASE = {
    'Generated.cs': lines(60000, (i) => (i % 5 === 0 ? '' : i % 5 === 1 ? '  {' : i % 5 === 4 ? '  }' : words(i, 0))),
    'app.min.js': `!function(){${Array.from({ length: 120000 }, (_, i) => `var a${i}=${i};`).join('')}}();\r\n`,
    'Resources.resx': lines(30000, (i) => `  <data name="Key${i}" xml:space="preserve"><value>값 ${i}</value></data>`),
  };
  for (const [n, s] of Object.entries(BASE)) fs.writeFileSync(path.join(big, n), s, 'utf8');
  fs.writeFileSync(path.join(big, 'Lib.dll'), rnd(6 * 1024 * 1024));
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(big, `F${String(i).padStart(3, '0')}.cs`), lines(3000, (j) => words(j, i)), 'utf8');
  svn('add', '-q', big);
  svn('commit', '-q', '-m', 'big files', trunk);
  svn('update', '-q', trunk);
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  const scope = svc.listScopes()[0];
  await svc.refreshScope(scope.id);
  const task = await svc.createTask(scope.id, { title: 'big change', description: 'oom repro' });
  const wb = path.join(task.workPath, 'big');
  fs.writeFileSync(path.join(wb, 'Generated.cs'), lines(60000, (i) => (i % 5 === 0 ? '' : i % 5 === 1 ? '  {' : i % 5 === 4 ? '  }' : words(i, i % 3 ? 1 : 0))), 'utf8');
  fs.writeFileSync(path.join(wb, 'app.min.js'), `!function(){${Array.from({ length: 120000 }, (_, i) => `var a${i}=${i % 2 ? i + 1 : i};`).join('')}}();\r\n`, 'utf8');
  fs.writeFileSync(path.join(wb, 'Resources.resx'), lines(30000, (i) => `  <data name="Key${i}" xml:space="preserve"><value>${i % 2 ? '새 값' : '값'} ${i}</value></data>`), 'utf8');
  fs.writeFileSync(path.join(wb, 'Lib.dll'), rnd(6 * 1024 * 1024));
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(wb, `F${String(i).padStart(3, '0')}.cs`), lines(3000, (j) => words(j, j % 4 ? i : i + 1)), 'utf8');
  await svc.commitTask(task.id, 'big change');
  return { wc: path.join(demo, 'wc') };
}

function launch(folder) {
  const user = path.join(ROOT, 'ud', 'User');
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'svnwt.svnWatch': false, 'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never', 'chat.commandCenter.enabled': false,
    ...(process.env.SVNWT_SETTINGS ? JSON.parse(process.env.SVNWT_SETTINGS) : {}),
  }, null, 2));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, ...(process.env.EXTRA_EXT ? [`--extensionDevelopmentPath=${process.env.EXTRA_EXT}`] : []), '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-oom-test');
}

/** Working set / private bytes (MB) of the isolated VS Code's renderer processes. */
function rendererMem() {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-oom*' -and $_.CommandLine -like '*--type=renderer*' } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, [math]::Round($_.WorkingSetSize/1MB), [math]::Round($_.PrivatePageCount/1MB) }"], { encoding: 'utf8' });
  return r.stdout.trim().split(/\r?\n/).filter(Boolean).join(' | ');
}

/** Private MB of every process of the isolated VS Code (and its children), by kind. */
function allMem() {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "$all = Get-CimInstance Win32_Process; $ids = @($all | Where-Object { $_.CommandLine -like '*svnwt-oom*' } | ForEach-Object { $_.ProcessId }); " +
    "for ($i = 0; $i -lt 3; $i++) { $ids += @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }) }; " +
    "$all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object { $c = $_.CommandLine; $k = if ($c -match '--type=renderer') { 'renderer' } elseif ($c -match 'utility-sub-type=([\\w.]+)') { $matches[1] -replace 'node.mojom.NodeService','node' } elseif ($c -match '--type=(\\w+)') { $matches[1] } elseif ($c -match 'server.js') { 'mcp' } else { $_.Name }; '{0}:{1}' -f $k, [math]::Round($_.PrivatePageCount/1MB) } | Sort-Object"], { encoding: 'utf8' });
  return r.stdout.trim().split(/\r?\n/).filter(Boolean).join(' ');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-oom*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

async function main() {
  killIsolated();
  const ctx = process.argv.includes('--no-setup') ? { wc: path.join(ROOT, 'demo', 'wc') } : await setup();
  console.log('setup done');
  let open = ctx.wc;
  if (process.env.WORKTREES) {
    // several tasks, each worktree a folder of the workspace (svnwt.addWorktreeToWorkspace = always)
    const { Service } = require('../../src/core/service');
    const svc = new Service();
    const scope = svc.listScopes()[0];
    while (svc.listTasks().length < Number(process.env.WORKTREES)) await svc.createTask(scope.id, { title: `extra ${svc.listTasks().length}` });
    open = path.join(ROOT, 'oom.code-workspace');
    fs.writeFileSync(open, JSON.stringify({ folders: [{ path: ctx.wc }, ...svc.listTasks().map((t) => ({ path: t.workPath, name: `[svnwt] #${t.no} ${t.title}` }))] }, null, 1));
  }
  if (process.env.ATTACH) {
    // test screenshots attached to the task (Playwright runs): real PNGs, the review shows them as <img>
    const zlib = require('zlib');
    const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
    const png = (w, h, seed) => {
      const raw = Buffer.alloc((w * 3 + 1) * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = (x + seed) & 255; raw[o + 1] = (y * seed) & 255; raw[o + 2] = ((x ^ y) + seed * 7) & 255; }
      const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
      return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
    };
    const { Service } = require('../../src/core/service');
    const svc = new Service();
    const task = svc.listTasks().find((t) => t.title === 'big change');
    const dir = path.join(ROOT, 'shots');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < Number(process.env.ATTACH); i++) fs.writeFileSync(path.join(dir, `step${String(i).padStart(2, '0')}.png`), png(1600, 900, i + 1));
    await svc.attachArtifacts(task.id, { dir, title: 'ui test', status: 'passed' });
    console.log('attached', process.env.ATTACH, 'screenshots');
  }
  const proc = await launch(open);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  let gone = false;
  cdp.ws.addEventListener('close', () => { gone = true; console.log('!! CDP closed (renderer gone?)'); });
  cdp.on((m) => { if (m.method === 'Inspector.targetCrashed') { gone = true; console.log('!! renderer crashed'); } });
  const d = new Driver(cdp);
  const heap = async () => { try { const m = await cdp.send('Performance.getMetrics'); const g = (n) => Math.round(m.metrics.find((x) => x.name === n).value / 1048576); return `js ${g('JSHeapUsedSize')}/${g('JSHeapTotalSize')}MB`; } catch (_) { return '-'; } };
  try {
    await d.init();
    await cdp.send('Inspector.enable').catch(() => {});
    await cdp.send('Performance.enable');
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(5000);
    console.log('start', await heap(), rendererMem());
    await d.click('.activitybar .action-item .action-label', 'SVN Worktree');
    // the view may already have been open (restored): then the click above closed it
    await d.click('.monaco-list-row', 'big change', { timeout: 8000 }).catch(async () => {
      await d.click('.activitybar .action-item .action-label', 'SVN Worktree');
      await d.click('.monaco-list-row', 'big change', { timeout: 30000 });
    });
    const n = await d.webview(`(doc) => doc.querySelectorAll('tr.file').length`, 30000);
    console.log('review open, files', n, await heap(), rendererMem());
    if (process.env.SCROLL) {
      // look at the bottom of the review (screenshots, agent session): the page restores this position after each re-render
      await d.webview(`(doc) => { const g = doc.querySelector('.gallery') || doc.body; const run = doc.querySelector('details.run'); if (run) run.open = true; doc.defaultView.scrollTo(0, g.getBoundingClientRect().top + doc.defaultView.scrollY - 40); doc.defaultView.dispatchEvent(new Event('scroll')); return doc.defaultView.scrollY; }`, 15000);
      await sleep(3000);
      console.log('scrolled to the screenshots', await heap(), '|', allMem());
    }
    const order = (process.env.ORDER || '').split(',').filter(Boolean).map(Number);
    const idx = order.length ? order : [...Array(n).keys()];
    for (const i of idx) {
      if (gone) break;
      const name = await d.webview(`(doc) => { const r = doc.querySelectorAll('tr.file')[${i}]; r.click(); return r.textContent.replace(/\\s+/g, ' ').trim(); }`, 15000);
      const t0 = Date.now();
      await sleep(Number(process.env.WAIT || 4000));
      console.log(`${i} ${name.slice(0, 50)} (${Date.now() - t0}ms)`, await heap(), rendererMem());
    }
    if (!gone && process.env.SOAK) {
      // agent-like activity: a commit every second (events → tree + review refresh), a diff every 5th
      const { Service } = require('../../src/core/service');
      const svc = new Service();
      const task = svc.listTasks().find((t) => t.title === 'big change');
      const f = path.join(task.workPath, 'big', 'F000.cs');
      const N = Number(process.env.SOAK);
      for (let k = 1; k <= N && !gone; k++) {
        fs.appendFileSync(f, `// soak ${k}\r\n`);
        for (let a = 0; a < 5; a++) { try { await svc.commitTask(task.id, `soak ${k}`); break; } catch (e) { if (!/index\.lock/.test(e.message)) throw e; await sleep(500); } }
        if (process.env.SOAK_DIFF !== '0' && k % 5 === 0) await d.webview(`(doc) => { const r = doc.querySelectorAll('tr.file')[${k % 10}]; if (r) r.click(); return true; }`, 15000).catch(() => {});
        await sleep(1000);
        if (k % 20 === 0) {
          await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
          console.log(`soak ${k}`, await heap(), '|', allMem());
        }
      }
    }
    if (!gone && process.env.STORM) {
      // builds in several worktrees that are workspace folders: thousands of files written and deleted
      const { Service } = require('../../src/core/service');
      const wts = new Service().listTasks().map((t) => t.workPath);
      for (let k = 1; k <= Number(process.env.STORM) && !gone; k++) {
        for (const w of wts) {
          const out = path.join(w, 'app', 'bin', 'Debug');
          fs.rmSync(path.join(w, 'app', 'bin'), { recursive: true, force: true });
          fs.mkdirSync(out, { recursive: true });
          for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(out, `Lib${i}.dll`), `x${k}`);
        }
        await sleep(3000);
        if (k % 2 === 0) await d.webview(`(doc) => { const r = doc.querySelectorAll('tr.file')[${k % 10}]; if (r) r.click(); return true; }`, 15000).catch(() => {});
        await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
        console.log(`storm ${k}`, await heap(), '|', allMem());
      }
    }
    if (!gone && process.env.IDLE) {
      // nothing done by the test: measure what grows on its own (output channel spam, timers …)
      for (let k = 1; k <= Number(process.env.IDLE) && !gone; k++) {
        await sleep(10000);
        await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
        console.log(`idle ${k * 10}s`, await heap(), '|', allMem());
      }
    }
    if (!gone && process.env.CHANGES) {
      await d.webview(`(doc) => { const b = [...doc.querySelectorAll('[data-cmd="openChanges"]')][0]; if (b) b.click(); return !!b; }`);
      for (let k = 0; k < 6 && !gone; k++) { await sleep(5000); console.log('changes', await heap(), rendererMem()); }
    }
  } finally {
    console.log(gone ? 'RESULT: renderer gone' : 'RESULT: survived');
    cdp.close();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
    killIsolated();
  }
}

main().catch((e) => { console.error('FAILED', e && e.stack); killIsolated(); process.exit(1); });
