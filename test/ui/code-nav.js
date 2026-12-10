'use strict';
require('../hide-windows');
/**
 * F12, Shift+F12, hover and semantic colours in a task diff (src/ext/codeNav.js), in a real VS Code.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\code-nav.js
 *
 * A second extension (LANG) is the language server: it answers for file: documents inside the folder the window is
 * open on (the SVN working copy) and for nothing else, as OmniSharp answers for the solution it has loaded. Without
 * svnwt's part the diff documents (svnwt-git:) get no answer at all.
 * The task's worktree differs from the working copy: two lines on top of report.cpp, one on top of main.cpp.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-codenav');
const EXT = path.join(ROOT, 'extension');
const LANG = path.join(ROOT, 'lang-extension');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9347;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const nodeEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
const MAGENTA = 'rgb(255, 0, 255)';

const LANG_SRC = `
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
exports.activate = (ctx) => {
  const root = () => vscode.workspace.workspaceFolders[0].uri.fsPath;
  const inside = (f) => f.toLowerCase().startsWith(root().toLowerCase() + path.sep);
  const knows = (doc) => doc.uri.scheme === 'file' && inside(doc.uri.fsPath);
  const walk = (d, out = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name.startsWith('.')) continue; const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else if (/\\.(cpp|h)$/.test(e.name)) out.push(p); } return out; };
  const word = (doc, pos) => { const r = doc.getWordRangeAtPosition(pos, /[A-Za-z_]\\w*/); return r ? doc.getText(r) : null; };
  const find = (name, re) => {
    const out = [];
    for (const f of walk(root())) {
      fs.readFileSync(f, 'utf8').split(/\\r?\\n/).forEach((text, line) => {
        let m; const r = new RegExp(re, 'g');
        while ((m = r.exec(text))) { const c = m.index + m[0].indexOf(name); out.push({ text, loc: new vscode.Location(vscode.Uri.file(f), new vscode.Range(line, c, line, c + name.length)) }); }
      });
    }
    return out;
  };
  const defs = (name) => { const all = find(name, '\\\\b(int|void) ' + name + '\\\\('); const body = all.filter((x) => /\\{/.test(x.text)); return body.length ? body : all; };
  const sel = [{ scheme: 'file', language: 'cpp' }, { scheme: 'file', language: 'c' }];
  const legend = new vscode.SemanticTokensLegend(['function'], []);
  ctx.subscriptions.push(
    vscode.languages.registerDefinitionProvider(sel, { provideDefinition: (doc, pos) => { const w = knows(doc) && word(doc, pos); return w ? defs(w).map((x) => x.loc) : []; } }),
    vscode.languages.registerReferenceProvider(sel, { provideReferences: (doc, pos) => { const w = knows(doc) && word(doc, pos); return w ? find(w, '\\\\b' + w + '\\\\b').map((x) => x.loc) : []; } }),
    vscode.languages.registerWorkspaceSymbolProvider({ provideWorkspaceSymbols: (query) => (/^[A-Za-z_]\\w*$/.test(query) ? walk(root()).flatMap((f) => fs.readFileSync(f, 'utf8').split(/\\r?\\n/).map((text, line) => {
      const m = /\\b(?:int|void) (\\w+)\\(([^)]*)\\)/.exec(text);
      return m && m[1].includes(query) ? new vscode.SymbolInformation(m[1] + '(' + m[2] + ')', vscode.SymbolKind.Function, '', new vscode.Location(vscode.Uri.file(f), new vscode.Range(line, m.index, line, m.index + m[0].length))) : null;
    }).filter(Boolean)) : []) }),
    vscode.languages.registerHoverProvider(sel, { provideHover: (doc, pos) => { const w = knows(doc) && word(doc, pos); const d = w ? defs(w) : []; return d.length ? new vscode.Hover('fake-server: ' + d[0].text.trim()) : null; } }),
    vscode.languages.registerDocumentSemanticTokensProvider(sel, { provideDocumentSemanticTokens: (doc) => {
      if (!knows(doc)) return null;
      const b = new vscode.SemanticTokensBuilder(legend);
      for (let l = 0; l < doc.lineCount; l++) { const text = doc.lineAt(l).text; const r = /[A-Za-z_]\\w*(?=\\()/g; let m; while ((m = r.exec(text))) b.push(new vscode.Range(l, m.index, l, m.index + m[0].length), 'function'); }
      return b.build();
    } }, legend),
  );
};
`;

function setup() {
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
    'workbench.secondarySideBar.defaultVisibility': 'hidden', 'svnwt.autoAddWorktrees': 'never', 'svnwt.addWorktreeToWorkspace': 'never',
    'editor.semanticHighlighting.enabled': true, 'editor.semanticTokenColorCustomizations': { enabled: true, rules: { function: '#ff00ff' } },
    'editor.minimap.enabled': false,
  }, null, 2));
  for (const n of ['src', 'media', 'package.json']) fs.cpSync(path.join(REPO, n), path.join(EXT, n), { recursive: true });
  fs.mkdirSync(LANG, { recursive: true });
  fs.writeFileSync(path.join(LANG, 'package.json'), JSON.stringify({ name: 'fake-language-server', publisher: 'test', version: '0.0.1', engines: { vscode: '^1.90.0' }, main: './extension.js', activationEvents: ['*'] }, null, 2));
  fs.writeFileSync(path.join(LANG, 'extension.js'), LANG_SRC);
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
    `--extensionDevelopmentPath=${EXT}`, `--extensionDevelopmentPath=${LANG}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-codenav-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-codenav*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
}

const results = [];
const check = (name, ok, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`); };

async function main() {
  killIsolated();
  const { svc, wc } = setup();
  const task = svc.listTasks()[0];
  // the worktree moves away from the working copy: answers have to be placed by the lines, not by their numbers
  const inWork = (rel) => path.join(task.workPath, ...rel.split('/'));
  fs.writeFileSync(inWork('app/src/report.cpp'), '// svnwt-worktree-only\r\n// second line\r\n' + fs.readFileSync(inWork('app/src/report.cpp'), 'utf8'));
  fs.writeFileSync(inWork('app/src/main.cpp'), '// top of main\r\n' + fs.readFileSync(inWork('app/src/main.cpp'), 'utf8'));
  await svc.commitTask(task.id, 'report, main: 주석');
  const mainLines = fs.readFileSync(inWork('app/src/main.cpp'), 'utf8').split(/\r?\n/);
  const callLine = mainLines.findIndex((l) => /^\s*report\(4, 5\);/.test(l)) + 1; // 1-based, in the worktree
  const callCol = mainLines[callLine - 1].indexOf('report') + 3;
  const mulLine = mainLines.findIndex((l) => /int x = mul\(2, 3\);/.test(l)) + 1; // the line the task changed: the working copy has add( there
  const mulCol = mainLines[mulLine - 1].indexOf('mul') + 2;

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
  const press = async (key, vk, { shift = false, ctrl = false, alt = false } = {}) => {
    const base = { modifiers: (alt ? 1 : 0) | (ctrl ? 2 : 0) | (shift ? 8 : 0), key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(300);
  };
  const typeKeys = async (text) => {
    for (const ch of text) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code: 'Key' + ch.toUpperCase(), text: ch, unmodifiedText: ch });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: 'Key' + ch.toUpperCase() });
    }
    await sleep(400);
  };
  const activeTab = () => d.eval(`([...document.querySelectorAll('.tabs-container .tab.active')].map((t) => t.getAttribute('aria-label') || '').find((x) => x) || '')`);
  const status = () => d.eval(`[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent).join(' | ')`);
  const cursor = async () => { const m = /Ln (\d+), Col (\d+)/.exec(await status()); return m ? [Number(m[1]), Number(m[2])] : [0, 0]; };
  const dirty = () => d.eval(`!!document.querySelector('.editor-group-container .tab.dirty')`);
  const editorText = () => d.eval(`(() => { const e = [...document.querySelectorAll('.editor-group-container.active .editor-instance .view-lines')].find((x) => x.getBoundingClientRect().width > 0); return e ? e.innerText : ''; })()`);
  /** Colours of the spans that spell `word` on one side of the diff ('original' | 'modified'). */
  const colours = (side, word) => d.eval(`(() => {
    const out = [];
    for (const s of document.querySelectorAll('.monaco-diff-editor .editor.${side} .view-line span span')) if (s.textContent === ${JSON.stringify(word)}) out.push(getComputedStyle(s).color);
    return out;
  })()`);
  const clickSide = async (side) => {
    const at = await d.eval(`(() => { const e = [...document.querySelectorAll('.monaco-diff-editor .editor.${side} .view-lines')].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left + 60, y: b.top + 66 }; })()`); // not the first line: the left side has a filler there
    if (!at) throw new Error(`${side} editor not found`);
    await d.mouse('mousePressed', at.x, at.y);
    await d.mouse('mouseReleased', at.x, at.y);
    await sleep(400);
  };
  const goto = async (line, col) => {
    await d.key('g', { ctrl: true });
    await d.waitFor(`!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`, 5000, 'go to line');
    await d.type(`${line}:${col}`);
    await sleep(300);
    await d.key('Enter');
    await sleep(500);
  };
  const openDiff = async (name) => {
    await d.click('.sidebar .pane-body .monaco-list-row', `#${task.no} `);
    await d.webview(`(doc) => !!doc.querySelector('tr.file')`, 20000, `${task.no}-`);
    await d.webview(`(doc) => { const r = [...doc.querySelectorAll('tr.file')].find((x) => x.textContent.includes(${JSON.stringify(name)})); r.click(); return true; }`, 8000, `${task.no}-`);
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => (t.getAttribute('aria-label') || '').includes(${JSON.stringify(name)}) && /↔/.test(t.getAttribute('aria-label') || ''))`, 15000, `diff of ${name}`);
    await d.waitFor(`!!document.querySelector('.editor-group-container .monaco-diff-editor .editor.modified .view-line')`, 15000, 'diff lines');
    await sleep(800);
  };
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    await sleep(4000);
    await d.command('SVN Worktree: Focus on 작업 View');
    await d.waitFor(`document.querySelectorAll('.sidebar .pane-body .monaco-list-row').length > 1`, 30000, 'task tree');

    // ---------------------------------------------------------------- 1. semantic colours
    await openDiff('main.cpp');
    let right = [];
    let left = [];
    for (let i = 0; i < 80 && !(right.includes(MAGENTA) && left.includes(MAGENTA)); i++) { await sleep(250); right = await colours('modified', 'report'); left = await colours('original', 'report'); }
    await shot('1-colours');
    check('diff: the working copy\'s semantic colours on both sides (report = function)', right.length > 0 && right.every((c) => c === MAGENTA) && left.length > 0 && left.every((c) => c === MAGENTA), `right ${right.join(',')} · left ${left.join(',')}`);
    const changed = await colours('modified', 'mul');
    check('diff: a line the task changed keeps the grammar colour (its tokens are not in the working copy)', changed.length > 0 && !changed.includes(MAGENTA), changed.join(','));

    // ---------------------------------------------------------------- 2. F12 on the right side
    await clickSide('modified');
    await goto(callLine, callCol);
    const before = await cursor();
    await press('F12', 123);
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /^report\\.cpp/.test(t.getAttribute('aria-label') || ''))`, 10000, 'report.cpp after F12').catch(() => {});
    await sleep(800);
    await shot('2-f12-right');
    let tab = await activeTab();
    let text = await editorText();
    let at = await cursor();
    // working copy: "void report(int a, int b) {" is line 5; the worktree has two more lines on top
    check('F12 (read-only right side): the worktree version of report.cpp at the definition', /^report\.cpp/.test(tab) && /svnwt-worktree-only/.test(text) && at[0] === 7, `from Ln ${before[0]} → ${tab} · Ln ${at[0]}, Col ${at[1]}`);
    await typeKeys('zq');
    check('F12 target is read-only', !(await dirty()) && !/zq/.test(await editorText()));
    // the next F12 from there works too: add( in report.cpp → mathutil.cpp
    const reportLines = fs.readFileSync(inWork('app/src/report.cpp'), 'utf8').split(/\r?\n/);
    const addAt = reportLines.findIndex((l) => /add\(a, b\)/.test(l));
    await goto(addAt + 1, reportLines[addAt].indexOf('add(a, b)') + 2);
    await press('F12', 123);
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /^mathutil\\.cpp/.test(t.getAttribute('aria-label') || ''))`, 10000, 'mathutil.cpp after the second F12').catch(() => {});
    await sleep(600);
    tab = await activeTab();
    at = await cursor();
    check('F12 again from that file: mathutil.cpp', /^mathutil\.cpp/.test(tab) && at[0] === 3, `${tab} · Ln ${at[0]}`);

    // ---------------------------------------------------------------- 2b. F12 on a name the task put in: by the name
    await openDiff('main.cpp');
    await clickSide('modified');
    await goto(mulLine, mulCol);
    await press('F12', 123);
    // mul is declared in mathutil.h and defined in mathutil.cpp: two symbols of that name, shown as a list
    await d.waitFor(`!!document.querySelector('.reference-zone-widget .ref-tree .monaco-list-row') || [...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /^mathutil\\./.test(t.getAttribute('aria-label') || ''))`, 10000, 'mul after F12').catch(() => {});
    await sleep(1000);
    await shot('2b-f12-added');
    const named = await d.eval(`[...document.querySelectorAll('.reference-zone-widget .ref-tree .monaco-list-row')].map((r) => (r.getAttribute('aria-label') || r.textContent || '').replace(/\\s+/g, ' ').trim())`);
    tab = await activeTab();
    check('F12 on a line the task changed, a name the working copy file does not have there: the project\'s symbols of that name', (named.some((r) => /mathutil\.cpp/.test(r)) && named.some((r) => /mathutil\.h/.test(r))) || /^mathutil\./.test(tab), `${tab} · ${named.join(' / ').slice(0, 200)}`);
    await d.key('Escape');

    // ---------------------------------------------------------------- 3. Shift+F12
    await openDiff('main.cpp');
    await clickSide('modified');
    await goto(callLine, callCol);
    await press('F12', 123, { shift: true });
    await d.waitFor(`!!document.querySelector('.reference-zone-widget .ref-tree .monaco-list-row')`, 10000, 'references').catch(() => {});
    await sleep(1000);
    await shot('3-references');
    const refs = await d.eval(`[...document.querySelectorAll('.reference-zone-widget .ref-tree .monaco-list-row')].map((r) => (r.getAttribute('aria-label') || r.textContent || '').replace(/\\s+/g, ' ').trim())`);
    const title = await d.eval(`(document.querySelector('.reference-zone-widget .peekview-title') || { textContent: '' }).textContent.replace(/\\s+/g, ' ').trim()`);
    check('Shift+F12 (read-only right side): the references of the working copy, in the worktree\'s files', refs.some((r) => /main\.cpp/.test(r)) && refs.some((r) => /report\.cpp/.test(r)) && refs.filter((r) => /wc[\\/]trunk/.test(r)).length === 0, `${title} · ${refs.join(' / ').slice(0, 300)}`);
    await d.key('Escape');

    // ---------------------------------------------------------------- 4. hover
    await clickSide('modified');
    await goto(callLine, callCol);
    await d.command('Show or Focus Hover');
    let hover = '';
    for (let i = 0; i < 30 && !/fake-server/.test(hover); i++) { await sleep(200); hover = await d.eval(`[...document.querySelectorAll('.monaco-hover .hover-contents')].map((e) => e.textContent).join(' ')`); }
    await shot('4-hover');
    check('hover (read-only right side): the server\'s text', /fake-server: void report\(int a, int b\)/.test(hover), hover.slice(0, 120));
    await d.key('Escape');

    // ---------------------------------------------------------------- 5. the left side (base revision)
    await openDiff('main.cpp'); // Esc on a diff goes back to the review
    // "Go to Line" in a diff goes to the right side whichever has the focus: click the name itself
    const addAtLeft = await d.eval(`(() => { const s = [...document.querySelectorAll('.monaco-diff-editor .editor.original .view-line span span')].find((x) => x.textContent === 'add'); if (!s) return null; const b = s.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    if (!addAtLeft) throw new Error('add not found on the left side');
    await d.mouse('mousePressed', addAtLeft.x, addAtLeft.y);
    await d.mouse('mouseReleased', addAtLeft.x, addAtLeft.y);
    await sleep(500);
    await press('F12', 123);
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /^mathutil\\.cpp/.test(t.getAttribute('aria-label') || ''))`, 10000, 'mathutil.cpp after F12 on the left').catch(() => {});
    await sleep(600);
    tab = await activeTab();
    at = await cursor();
    await shot('5-f12-left');
    check('F12 (left side, add in the base revision): mathutil.cpp', /^mathutil\.cpp/.test(tab) && at[0] === 3, `${tab} · Ln ${at[0]}`);

    // ---------------------------------------------------------------- 6. edit mode: the worktree file itself
    await openDiff('main.cpp');
    await clickSide('modified');
    await d.key('e', { alt: true });
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /— 편집/.test(t.getAttribute('aria-label') || ''))`, 10000, 'edit mode');
    await sleep(800);
    await goto(callLine, callCol);
    await press('F12', 123);
    await d.waitFor(`[...document.querySelectorAll('.tabs-container .tab.active')].some((t) => /^report\\.cpp/.test(t.getAttribute('aria-label') || ''))`, 10000, 'report.cpp after F12 in the edit mode').catch(() => {});
    await sleep(800);
    tab = await activeTab();
    text = await editorText();
    at = await cursor();
    await typeKeys('zq');
    for (let i = 0; i < 20 && !(await dirty()); i++) await sleep(150);
    const editable = await dirty();
    await shot('6-f12-edit');
    check('F12 (edit mode): the worktree file of report.cpp, editable', /^report\.cpp/.test(tab) && /svnwt-worktree-only/.test(text) && at[0] === 7 && editable, `${tab} · Ln ${at[0]} · dirty ${editable}`);
    await d.key('z', { ctrl: true });
    await d.key('z', { ctrl: true });
    for (let i = 0; i < 20 && await dirty(); i++) await sleep(150);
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
