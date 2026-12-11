'use strict';
require('../hide-windows');
/**
 * Task diffs are read-only until the edit mode, also right after an upgrade.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\diff-readonly.js
 *
 * VS Code runs the extension from a folder that first holds OLD_REV (the last version before read-only diffs: the right
 * side of a diff is the worktree file itself, the diff keys are Alt(+Shift)+←/→) and then this working tree.
 * 1. Old version: a task diff is open and kept, the user's keybindings.json has the diff keys the old version wrote.
 * 2. The new version over it + window reload: the restored diff tab turns read-only by itself, typing changes
 *    nothing; keybindings.json has the new keys (other entries untouched).
 * 3. The read-only diff follows the file on disk (what the agent writes), Alt+E edits at the same line, Alt+E again
 *    saves and is read-only again.
 * 4. "모든 변경 사항 보기" is read-only too; Alt+E opens the file the cursor is in as a single diff in the edit mode.
 *
 * A second extension (OTHER) puts two buttons of its own in the editor title bar, as Claude Code, Copilot or a language
 * extension do in a real profile: VS Code moves what does not fit to "…" from the end of the order, and 편집 모드 /
 * 보기 전용으로 must stay in the bar.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-diffro');
const EXT = path.join(ROOT, 'extension');
const OTHER = path.join(ROOT, 'other-extension');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9341;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
const KEYS = path.join(ROOT, 'ud', 'User', 'keybindings.json');
// 0.5.12: the commit before 0.5.13 brought read-only diffs (not HEAD: every later commit has them already)
const OLD_REV = '17a0804^';
const WHEN = '(svnwt.diffNav || (isInDiffEditor && (resourceScheme == svnwt-git || resourcePath =~ /svnwt[\\\\/](scopes[\\\\/])?[^\\\\/]+[\\\\/]wt[\\\\/]/i)))';

/** The extension's files of OLD_REV / of the working tree in EXT. */
function putExtension(old) {
  for (const n of ['src', 'media', 'package.json']) {
    spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: path.join(EXT, n) }, stdio: 'inherit' });
  }
  fs.mkdirSync(EXT, { recursive: true });
  if (old) {
    const tar = path.join(ROOT, 'old.tar');
    let r = spawnSync('git', ['-C', REPO, 'archive', '--format=tar', '-o', tar, OLD_REV, 'src', 'media', 'package.json'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('git archive: ' + r.stderr);
    // Windows' own tar: the one of Git Bash takes "C:" for a host name
    r = spawnSync(path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'tar.exe'), ['-xf', tar, '-C', EXT], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('tar: ' + r.stderr);
  } else {
    for (const n of ['src', 'media', 'package.json']) fs.cpSync(path.join(REPO, n), path.join(EXT, n), { recursive: true });
  }
}

function setup() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', 'if (Test-Path $env:T) { Remove-Item -LiteralPath $env:T -Recurse -Force }'], { env: { ...process.env, T: ROOT }, stdio: 'inherit' });
  fs.mkdirSync(ROOT, { recursive: true });
  const demo = path.join(ROOT, 'demo');
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'make-demo.js'), demo], { env: nodeEnv, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  const user = path.dirname(KEYS);
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoCheckUpdates': false, 'window.restoreWindows': 'none', 'svnwt.svnWatch': false, 'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never', 'chat.commandCenter.enabled': false, 'window.dialogStyle': 'custom', 'files.hotExit': 'off',
    'workbench.secondarySideBar.defaultVisibility': 'hidden', 'svnwt.autoAddWorktrees': 'never',
  }, null, 2));
  // as the old version wrote them (addNavKeysToUser), after an entry of the user's own on one of the old keys
  const entry = (key, command) => JSON.stringify({ key, command, when: WHEN }, null, 2).replace(/^/gm, '  ');
  fs.writeFileSync(KEYS, `// Place your key bindings in this file to override the defaults\n[\n  {\n    "key": "alt+left",\n    "command": "workbench.action.navigateBack"\n  },\n  // svnwt: diff 에서 변경·파일 이동 (다른 확장의 같은 단축키보다 먼저)\n${
    [entry('shift+alt+right', 'svnwt.nextFile'), entry('shift+alt+left', 'svnwt.prevFile'), entry('alt+right', 'svnwt.nextChange')].join(',\n')}\n]\n`);
  putExtension(true);
  fs.mkdirSync(OTHER, { recursive: true });
  fs.writeFileSync(path.join(OTHER, 'package.json'), JSON.stringify({
    name: 'other-title-buttons', publisher: 'test', version: '0.0.1', engines: { vscode: '^1.90.0' },
    contributes: {
      commands: [{ command: 'other.one', title: 'Other button 1', icon: '$(rocket)' }, { command: 'other.two', title: 'Other button 2', icon: '$(beaker)' }],
      menus: { 'editor/title': [{ command: 'other.one', group: 'navigation' }, { command: 'other.two', group: 'navigation' }] },
    },
  }, null, 2));
  const { Service } = require('../../src/core/service');
  const svc = new Service();
  for (const t of svc.listTasks()) { // not "just created by Copilot": no worktree folder added, no host restart
    const x = svc.resolveTask(t.id);
    x.task.createdAt = new Date(Date.now() - 3600 * 1000).toISOString();
    svc._saveTask(x.scope, x.task);
  }
  return { svc, wc: path.join(demo, 'wc') };
}

function launch(folder) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${EXT}`, `--extensionDevelopmentPath=${OTHER}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-diffro-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-diffro*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { svc, wc } = setup();
  const task = svc.listTasks()[0];
  const info = await svc.taskInfo(task.id, { checkSvn: false });
  const file = info.files.find((f) => f.status === 'M') || info.files[0];
  const abs = path.join(task.workPath, ...file.path.split('/'));
  const name = path.posix.basename(file.path);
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
  const diffTab = () => d.eval(`([...document.querySelectorAll('.tabs-container .tab')].map((t) => t.getAttribute('aria-label') || '').find((x) => /↔/.test(x)) || '')`);
  const dirty = () => d.eval(`!!document.querySelector('.editor-group-container .tab.dirty')`);
  const rightText = () => d.eval(`(() => { const e = [...document.querySelectorAll('.monaco-diff-editor .editor.modified .view-lines')].find((x) => x.getBoundingClientRect().width > 0); return e ? e.innerText : ''; })()`);
  const cursorLine = async () => Number((/Ln (\d+)/.exec(await d.eval(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent).join(' | ')`)) || [])[1] || 0);
  const clickRight = async () => {
    const at = await d.eval(`(() => { const e = [...document.querySelectorAll('.monaco-diff-editor .editor.modified .view-lines')].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left + 60, y: b.top + 8 }; })()`);
    if (!at) throw new Error('modified editor not found');
    await d.mouse('mousePressed', at.x, at.y);
    await d.mouse('mouseReleased', at.x, at.y);
    await sleep(400);
  };
  const typeKeys = async (text) => { // real key events: the editor (EditContext) ignores CDP insertText
    for (const ch of text) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code: 'Key' + ch.toUpperCase(), text: ch, unmodifiedText: ch });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: 'Key' + ch.toUpperCase() });
    }
    await sleep(400);
  };
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');
    await d.waitFor(`document.querySelectorAll('.sidebar .pane-body .monaco-list-row').length > 1`, 30000, 'task tree');

    // ---------------------------------------------------------------- 1. the old version
    await d.click('.sidebar .pane-body .monaco-list-row', `#${task.no} `);
    await d.webview(`(doc) => !!doc.querySelector('tr.file')`, 20000, `${task.no}-`);
    await d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => x.textContent.includes(${JSON.stringify(name)})); r.click(); return true; }`, 8000, `${task.no}-`);
    await d.waitFor(`!!document.querySelector('.editor-group-container .monaco-diff-editor .view-line')`, 15000, 'diff');
    await d.command('View: Keep Editor');
    await clickRight();
    await typeKeys('zq');
    const oldEditable = await dirty();
    await d.key('z', { ctrl: true });
    await d.key('z', { ctrl: true });
    for (let i = 0; i < 20 && await dirty(); i++) await sleep(150);
    check('old version: the diff edits the worktree file (what this change is about)', oldEditable && !(await dirty()), await diffTab());

    // ---------------------------------------------------------------- 2. upgrade
    putExtension(false);
    await d.command('Developer: Reload Window');
    await sleep(6000);
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await d.waitFor(`!!document.querySelector('.editor-group-container .monaco-diff-editor .view-line')`, 30000, 'diff after the reload');
    let ro = false;
    for (let i = 0; i < 60 && !ro; i++) { await sleep(250); ro = await d.eval(`!!document.querySelector('.editor-group-container .monaco-diff-editor .editor.modified .monaco-editor.read-only, .editor-group-container .monaco-diff-editor .editor.modified .monaco-editor [aria-readonly="true"]')`); }
    await shot('2-after-upgrade');
    await clickRight();
    await typeKeys('zq');
    const tab = await diffTab();
    check('upgrade: the diff tab left open by the old version is read-only', !(await dirty()) && !/zq/.test(await rightText()) && !/편집/.test(tab), `${tab}${ro ? '' : ' (no read-only marker found)'}`);
    check('upgrade: still one diff tab', (await d.eval(`[...document.querySelectorAll('.tabs-container .tab')].filter((t) => /↔/.test(t.getAttribute('aria-label') || '')).length`)) === 1);
    const keys = fs.readFileSync(KEYS, 'utf8');
    const has = (k, c) => new RegExp(`"key": "${k.replace(/\+/g, '\\+')}",\\s*"command": "${c.replace(/\./g, '\\.')}"`).test(keys);
    check('upgrade: the diff keys in keybindings.json moved to Alt(+Shift)+↑/↓, Alt+Shift to the unread blocks',
      has('shift+alt+down', 'svnwt.nextUnread') && has('shift+alt+up', 'svnwt.prevUnread') && has('alt+down', 'svnwt.nextChange') && !/"key": "(shift\+)?alt\+(left|right)",\s*"command": "svnwt\./.test(keys),
      keys.replace(/\s+/g, ' ').slice(0, 400));
    check('upgrade: the user\'s own entry is untouched', has('alt+left', 'workbench.action.navigateBack') && keys.startsWith('// Place your key bindings'));

    // ---------------------------------------------------------------- 3. follows the disk, edit mode
    const orig = fs.readFileSync(abs);
    fs.writeFileSync(abs, Buffer.concat([Buffer.from('//written_by_the_agent\r\n'), orig]));
    let seen = false;
    for (let i = 0; i < 40 && !seen; i++) { await sleep(250); seen = /written_by_the_agent/.test(await rightText()); }
    await shot('3-disk-change');
    check('read-only diff shows what another program writes to the file', seen);
    const actions = () => d.eval(`[...document.querySelectorAll('.editor-group-container .editor-actions .action-label')].map((a) => (a.getAttribute('aria-label') || '').split(' (')[0])`);
    const bar = await actions();
    console.log('title bar (read-only):', bar.join(' | '));
    check('read-only diff: 편집 모드 is in the title bar beside another extension\'s buttons (이전 변경 is in "…")',
      bar.includes('편집 모드') && bar.some((x) => /^Other button/.test(x)) && !bar.includes('이전 변경'), bar.join(' | '));
    fs.writeFileSync(abs, orig);
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { await sleep(250); gone = !/written_by_the_agent/.test(await rightText()); }
    check('read-only diff follows the file back', gone);

    await clickRight();
    await d.key('ArrowDown');
    await d.key('ArrowDown');
    const l0 = await cursorLine();
    await d.key('e', { alt: true });
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /— 편집/.test(t.getAttribute('aria-label') || ''))`, 10000, 'edit mode');
    await sleep(800);
    const l1 = await cursorLine();
    await typeKeys('zq');
    for (let i = 0; i < 20 && !(await dirty()); i++) await sleep(150);
    const editBar = await actions();
    console.log('title bar (edit mode):', editBar.join(' | '));
    check('edit mode: 보기 전용으로 is in the title bar', editBar.includes('보기 전용으로') && !editBar.includes('편집 모드'), editBar.join(' | '));
    check('Alt+E: edit mode at the same line, typing edits the file', l0 === l1 && l0 > 1 && await dirty() && /zq/.test(await rightText()), `Ln ${l0} → ${l1} · ${await diffTab()}`);
    await d.key('e', { alt: true });
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /↔/.test(t.getAttribute('aria-label') || '') && !/편집/.test(t.getAttribute('aria-label') || ''))`, 10000, 'read-only again');
    await sleep(800);
    const saved = fs.readFileSync(abs, 'utf8');
    check('Alt+E again: saved, read-only, one diff tab', /zq/.test(saved) && !(await dirty()) && /zq/.test(await rightText())
      && (await d.eval(`[...document.querySelectorAll('.tabs-container .tab')].filter((t) => /↔/.test(t.getAttribute('aria-label') || '')).length`)) === 1, await diffTab());
    await typeKeys('zq');
    check('read-only again: typing changes nothing', !(await dirty()) && fs.readFileSync(abs, 'utf8') === saved);
    await shot('3-end');

    // ---------------------------------------------------------------- 4. "모든 변경 사항 보기"
    await d.key('Escape');
    await d.webview(`(doc) => { doc.querySelector('button[data-cmd="openChanges"]').click(); return true; }`, 8000, `${task.no}-`);
    await d.waitFor(`!!document.querySelector('.multiDiffEntry .editor.modified .view-lines')`, 15000, 'multi-file diff');
    await sleep(1500);
    const clickMulti = async () => {
      const at = await d.eval(`(() => { const e = [...document.querySelectorAll('.multiDiffEntry .editor.modified .view-lines')].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left + 60, y: b.top + 8 }; })()`);
      if (!at) throw new Error('no modified editor in the multi-file diff');
      await d.mouse('mousePressed', at.x, at.y);
      await d.mouse('mouseReleased', at.x, at.y);
      await sleep(400);
    };
    await clickMulti();
    const before = fs.readFileSync(abs, 'utf8');
    await typeKeys('zq');
    await shot('4-changes');
    check('모든 변경 사항 보기: read-only', !(await dirty()) && fs.readFileSync(abs, 'utf8') === before);
    console.log('title bar (changes):', (await actions()).join(' | '));
    await d.key('e', { alt: true });
    let edit = '';
    for (let i = 0; i < 40 && !/— 편집/.test(edit); i++) { await sleep(250); edit = await d.eval(`([...document.querySelectorAll('.tabs-container .tab.active')].map((t) => t.getAttribute('aria-label') || '').find((x) => /↔/.test(x)) || '')`); }
    await sleep(800);
    await typeKeys('zq');
    for (let i = 0; i < 20 && !(await dirty()); i++) await sleep(150);
    check('모든 변경 사항 보기 → Alt+E: that file as a single diff in the edit mode', /— 편집/.test(edit) && edit.startsWith(name) && await dirty(), edit);
    await d.key('z', { ctrl: true });
    await d.key('z', { ctrl: true });
    for (let i = 0; i < 20 && await dirty(); i++) await sleep(150);
    await shot('4-end');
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
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); killIsolated(); process.exit(1); });
