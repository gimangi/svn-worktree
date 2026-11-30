'use strict';
require('../hide-windows');
/**
 * The review (작업 화면) follows what happens without loading its page again, and without losing what is typed.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\review-inplace.js
 * A demo task is opened in an isolated VS Code; then, from this process (as the MCP server would): a git commit,
 * an uncommitted file, and in the page: editing the commit message, "탭 유지", the file list of a task with more
 * files than the review lists.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-inplace');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9337;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
const MANY = 320; // more than the review lists (300)

async function setup() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: ROOT }, stdio: 'inherit' });
  fs.mkdirSync(ROOT, { recursive: true });
  const demo = path.join(ROOT, 'demo');
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'make-demo.js'), demo], { env: nodeEnv, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  const scope = svc.listScopes()[0];
  const task = await svc.createTask(scope.id, { title: 'inplace check', description: 'review page updates' });
  fs.appendFileSync(path.join(task.workPath, 'app', 'README.md'), 'one\r\n');
  await svc.commitTask(task.id, 'first');
  const big = await svc.createTask(scope.id, { title: 'many files' });
  for (let i = 0; i < MANY; i++) fs.writeFileSync(path.join(big.workPath, 'app', `gen${String(i).padStart(3, '0')}.txt`), `${i}\r\n`);
  await svc.commitTask(big.id, 'many');
  return { svc, wc: path.join(demo, 'wc'), task, big };
}

function launch(folder) {
  const user = path.join(ROOT, 'ud', 'User');
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'svnwt.svnWatch': false, 'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never', 'chat.commandCenter.enabled': false, 'window.dialogStyle': 'custom', 'svnwt.addWorktreeToWorkspace': 'never',
  }, null, 2));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-inplace-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-inplace*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

/** The tree lists the first 300 changed files of a task and one row for the rest (tree.js with a stand-in vscode). */
async function treeRows(n) {
  const Module = require('module');
  const load = Module._load;
  const fake = {
    ThemeIcon: class {}, ThemeColor: class {}, MarkdownString: class {}, EventEmitter: class { constructor() { this.event = () => {}; } fire() {} },
    TreeItem: class { constructor(label) { this.label = label; } }, TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  };
  Module._load = function (req, ...rest) { return req === 'vscode' ? fake : load.call(this, req, ...rest); };
  try {
    const { TaskTree } = require('../../src/ext/tree');
    const files = Array.from({ length: n }, (_, i) => ({ status: 'A', path: `app/gen${i}.txt`, add: 1, del: 0 }));
    const tree = new TaskTree({ taskInfo: async () => ({ worktree: { dirty: [] }, commits: [], files }) });
    return (await tree.getChildren({ kind: 'task', task: { id: 'x', status: 'active' } })).map((c) => ({ kind: c.kind, label: c.item.label }));
  } finally { Module._load = load; }
}

async function main() {
  killIsolated();
  const results = [];
  const check = (name, ok, note) => { results.push({ name, ok, note }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };
  {
    const rows = await treeRows(MANY);
    const last = rows[rows.length - 1];
    check(`tree, ${MANY} files: 300 rows and one for the rest`, rows.filter((r) => r.kind === 'file').length === 300 && last.kind === 'hint' && last.label.includes(`나머지 ${MANY - 300}개`), last.label);
    check('tree, 3 files: all of them', (await treeRows(3)).every((r) => r.kind === 'file'));
  }
  const ctx = await setup();
  const { svc, task, big } = ctx;
  console.log('setup done', task.id, big.id);
  const proc = await launch(ctx.wc);
  const cdp = await Cdp.connect(PORT, (t) => /workbench/.test(t.url));
  const d = new Driver(cdp);
  const prefix = `${task.no}-`;
  const page = (fn, timeout = 15000, p = prefix) => d.webview(fn, timeout, p);
  // waits until fn (in the page) returns something truthy
  const until = async (fn, ms, p = prefix) => {
    const t0 = Date.now();
    for (;;) {
      const v = await page(fn, 5000, p).catch(() => null);
      if (v) return { v, ms: Date.now() - t0 };
      if (Date.now() - t0 > ms) return { v: null, ms: Date.now() - t0 };
      await sleep(300);
    }
  };
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(5000);
    const shown = `[...document.querySelectorAll('.monaco-list-row')].some((e) => (e.textContent || '').includes('inplace check'))`;
    if (!(await d.eval(shown))) await d.click('.activitybar .action-item .action-label', 'SVN Worktree');
    await d.waitFor(shown, 20000, 'task tree');
    await d.click('.monaco-list-row', 'inplace check', { timeout: 15000 });
    const first = await until(`(doc) => /커밋 1개/.test(doc.querySelector('header').textContent) && doc.querySelectorAll('tr.file').length === 1`, 20000);
    check('review shows the task', !!first.v);
    // a mark on the page: gone if the page is loaded again
    await page(`(doc) => { doc.body.dataset.mark = 'kept'; return true; }`);
    const marked = `doc.body.dataset.mark === 'kept'`;

    // ---- a commit from another process (the agent)
    fs.appendFileSync(path.join(task.workPath, 'app', 'README.md'), 'two\r\n');
    fs.writeFileSync(path.join(task.workPath, 'app', 'added.txt'), 'x\r\n');
    await svc.commitTask(task.id, 'second');
    const c = await until(`(doc) => /커밋 2개/.test(doc.querySelector('header').textContent) && doc.querySelectorAll('tr.file').length === 2 && doc.querySelectorAll('li.commit').length === 2 && { mark: ${marked}, parts: [...doc.querySelectorAll('#parts > .part')].map((p) => p.dataset.part).join(' ') }`, 15000);
    check('new commit: header, files and commits follow', !!c.v, `${c.ms} ms`);
    check('new commit: the page was not loaded again', !!c.v && c.v.mark, c.v ? c.v.parts : '');
    // sections with nothing in them (no test run, no review yet) are not on the page
    check('sections in order, empty ones left out', !!c.v && /^header next agent desc files commits message$/.test(c.v.parts), c.v ? c.v.parts : '');

    // ---- "탭 유지": the preview note goes, nothing else is touched
    const pv = await page(`(doc) => { const a = doc.querySelector('a.pv[data-cmd="keep"]'); if (!a) return 'no note'; a.click(); return 'clicked'; }`);
    const kept = await until(`(doc) => !doc.querySelector('.pv') && { mark: ${marked} }`, 8000);
    check('탭 유지: the preview note is removed in place', pv === 'clicked' && !!kept.v && kept.v.mark, pv);

    // ---- typing the commit message: saved, and the text box keeps the focus and the text
    await page(`(doc) => { const m = doc.getElementById('msg'); m.focus(); m.value = '직접 쓴 메시지'; m.dispatchEvent(new Event('input', { bubbles: true })); return true; }`);
    let saved = '';
    for (let i = 0; i < 40 && saved !== '직접 쓴 메시지'; i++) { await sleep(250); saved = await svc.getCommitMessage(task.id); }
    await sleep(3500); // the save is an event: the review reads everything again
    const m1 = await page(`(doc) => { const m = doc.getElementById('msg'); return { focus: doc.activeElement === m, value: m.value, mark: ${marked} }; }`);
    check('commit message: saved', saved === '직접 쓴 메시지', JSON.stringify(saved));
    check('commit message: still focused with the typed text after the save', m1.focus && m1.value === '직접 쓴 메시지' && m1.mark, JSON.stringify(m1));
    // typed on (not saved yet) while the message changes elsewhere: the text box is left alone until the focus leaves it
    await page(`(doc) => { const m = doc.getElementById('msg'); m.value = '직접 쓴 메시지 더'; return true; }`);
    await svc.saveCommitMessage(task.id, '밖에서 바꾼 메시지');
    await sleep(3500);
    const m2 = await page(`(doc) => { const m = doc.getElementById('msg'); return { focus: doc.activeElement === m, value: m.value }; }`);
    check('commit message: what is being typed is not replaced', m2.focus && m2.value === '직접 쓴 메시지 더', JSON.stringify(m2));
    await page(`(doc) => { doc.getElementById('msg').blur(); return true; }`);
    const m3 = await until(`(doc) => doc.getElementById('msg').value === '밖에서 바꾼 메시지' && { mark: ${marked} }`, 5000);
    check('commit message: the new text once the focus left', !!m3.v && m3.v.mark, `${m3.ms} ms`);

    // ---- an uncommitted file written by another program: no svnwt event tells which task, shown after the events settle
    fs.writeFileSync(path.join(task.workPath, 'app', 'loose.txt'), 'x\r\n');
    require('../../src/core/store').touchEvents({ test: 'inplace' });
    const dirty = await until(`(doc) => [...doc.querySelectorAll('button[data-cmd="commitWorktree"]')].some((b) => /변경 1개 git 커밋/.test(b.textContent)) && { mark: ${marked} }`, 20000);
    check('uncommitted file: shown once the events settle', !!dirty.v && dirty.v.mark, `${dirty.ms} ms`);

    // ---- a task with more files than the review lists
    await d.click('.monaco-list-row', 'many files', { timeout: 15000 });
    const bp = `${big.no}-`;
    const capped = await until(`(doc) => doc.querySelector('tr.more') && { rows: doc.querySelectorAll('tr.file').length, more: doc.querySelector('tr.more').textContent.replace(/\\s+/g, ' ').trim(), head: doc.querySelector('header').textContent.replace(/\\s+/g, ' ') }`, 20000, bp);
    check(`${MANY} files: 300 rows and a note`, !!capped.v && capped.v.rows === 300 && capped.v.more.includes(`나머지 ${MANY - 300}개`) && capped.v.head.includes(`파일 ${MANY}개`), JSON.stringify(capped.v));
    await page(`(doc) => { doc.body.dataset.mark = 'kept'; doc.querySelector('a[data-cmd="showAllFiles"]').click(); return true; }`, 8000, bp);
    const all = await until(`(doc) => doc.querySelectorAll('tr.file').length === ${MANY} && !doc.querySelector('tr.more') && { mark: ${marked} }`, 10000, bp);
    check('모두 표시: every file, in place', !!all.v && all.v.mark, `${all.ms} ms`);
  } finally {
    cdp.close();
    try { proc.holder.kill(); } catch (_) { /* ignore */ }
    killIsolated();
  }
  const failed = results.filter((x) => !x.ok);
  console.log(failed.length ? `RESULT: ${failed.length} failed` : 'RESULT: all passed');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('FAILED', e && e.stack); killIsolated(); process.exit(1); });
