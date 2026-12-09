'use strict';
require('../hide-windows');
/**
 * "저장 취소" on the toast an agent-added rule raises, in a real VS Code (hidden desktop), the extension from this working tree.
 *   Code.exe (ELECTRON_RUN_AS_NODE=1) test\ui\rule-toast.js
 *
 * 1. An agent adds a rule → toast "새 규칙 저장됨: …" with 규칙 보기 / 저장 취소.
 * 2. 저장 취소 → the rule is gone from the rule list, the instructions file no longer has it.
 * 3. A rule removed in the sidebar before the button is pressed → nothing runs, one line says why, no error.
 * 4. A rule the user adds raises no toast.
 * 5. An agent merges two rules into one → toast "규칙 2개 합침: …" with 규칙 보기 / 수정 취소; 수정 취소 brings both back
 *    without a "새 규칙" toast for the one that was removed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Cdp } = require('./cdp');
const { Driver } = require('./run');

const REPO = path.resolve(__dirname, '..', '..');
const ROOT = path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-ruletoast');
const CODE_DIR = path.dirname(process.execPath);
const CODE = fs.existsSync(path.join(path.dirname(CODE_DIR), 'Code.exe')) && /^[0-9a-f]{6,}$/i.test(path.basename(CODE_DIR)) ? path.join(path.dirname(CODE_DIR), 'Code.exe') : process.execPath;
const PORT = 9347;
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
    'workbench.secondarySideBar.defaultVisibility': 'hidden', 'svnwt.autoAddWorktrees': 'never', 'svnwt.rulesInCopilotHome': false,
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
  const env = { ...process.env, SVNWT_NO_HOUSEKEEPING: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${path.join(ROOT, 'ud')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--remote-debugging-port=${PORT}`,
    `--extensionDevelopmentPath=${REPO}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', folder];
  return require('./hidden-desktop').startHidden(CODE, args, env, 'svnwt-ruletoast-test');
}

function killIsolated() {
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | Where-Object { $_.CommandLine -like '*svnwt-ruletoast*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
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
  const toasts = () => d.eval(`[...document.querySelectorAll('.notifications-toasts .notification-list-item')].map((e) => ({ text: (e.querySelector('.notification-list-item-message') || e).textContent.trim(), buttons: [...e.querySelectorAll('.notification-list-item-buttons-container .monaco-button')].map((b) => b.textContent.trim()) }))`);
  const waitToast = async (re, ms = 20000) => {
    for (let i = 0; i < ms / 250; i++) { const t = (await toasts()).find((x) => re.test(x.text)); if (t) return t; await sleep(250); }
    return null;
  };
  // the button of the toast whose text matches (several toasts may have a 저장 취소)
  const press = (re, label) => d.eval(`(() => { const t = [...document.querySelectorAll('.notifications-toasts .notification-list-item')].find((e) => new RegExp(${JSON.stringify(re.source)}).test(e.textContent)); const b = t && [...t.querySelectorAll('.monaco-button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (b) b.click(); return !!b; })()`);
  const clearToasts = () => d.eval(`[...document.querySelectorAll('.notifications-toasts .codicon-notifications-clear')].forEach((x) => x.click())`);
  const has = (text) => svc.listRules().some((r) => r.text === text);
  const rulesFile = path.join(ROOT, 'ud', 'User', 'prompts', 'svnwt-rules.instructions.md');
  try {
    await d.init();
    await d.waitFor(`!!document.querySelector('.activitybar')`, 60000);
    // activation: the extension reads the rules it already knows; a rule added before that raises no toast
    const activated = () => {
      try {
        return fs.readdirSync(path.join(ROOT, 'ud', 'logs'), { recursive: true }).filter((f) => /SVN Worktree\.log$/.test(f))
          .some((f) => /활성화됨/.test(fs.readFileSync(path.join(ROOT, 'ud', 'logs', f), 'utf8')));
      } catch (_) { return false; }
    };
    for (let i = 0; i < 120 && !activated(); i++) await sleep(500);
    await sleep(1500);

    // ---------------------------------------------------------------- 1-2. 저장 취소
    const A = '테스트 코드는 test 폴더에 둔다 (에이전트 추가 A)';
    svc.addRule(A, { by: 'agent', why: 'ui test' });
    const t1 = await waitToast(/새 규칙 저장됨: .*에이전트 추가 A/);
    await shot('1-toast');
    check('agent rule → toast with 규칙 보기 / 저장 취소', !!t1 && t1.buttons.join('|') === '규칙 보기|저장 취소', JSON.stringify(t1));
    await press(/에이전트 추가 A/, '저장 취소');
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { await sleep(250); gone = !has(A); }
    await sleep(1500);
    const file = fs.existsSync(rulesFile) ? fs.readFileSync(rulesFile, 'utf8') : '';
    const after = await toasts();
    check('저장 취소 → rule removed, instructions file without it, no error', gone && !file.includes('에이전트 추가 A') && !after.some((x) => /실패|오류|Error|찾을 수 없/.test(x.text)),
      `rules: ${svc.listRules().map((r) => r.text).join(' / ')} · toasts: ${after.map((x) => x.text).join(' | ')}`);
    await clearToasts();

    // ---------------------------------------------------------------- 3. removed meanwhile
    const B = '커밋 메시지는 한국어로 쓴다 (에이전트 추가 B)';
    const b = svc.addRule(B, { by: 'agent' });
    const t2 = await waitToast(/새 규칙 저장됨: .*에이전트 추가 B/);
    svc.removeRule(b.rule.id);
    await sleep(500);
    const pressed = t2 && await press(/에이전트 추가 B/, '저장 취소');
    const why = await waitToast(/이미 삭제한 규칙입니다\. "저장 취소" 버튼은 실행하지 않았습니다\./, 8000);
    const all = await toasts();
    await shot('3-stale');
    check('rule removed before the button → one line says why, no error', !!pressed && !!why && !all.some((x) => /실패|오류|Error|찾을 수 없/.test(x.text)), all.map((x) => x.text).join(' | '));
    await clearToasts();

    // ---------------------------------------------------------------- 4. user rule
    const C = '사용자가 직접 넣은 규칙 C';
    svc.addRule(C, { by: 'user' });
    const t3 = await waitToast(/사용자가 직접 넣은 규칙 C/, 6000);
    check('user rule → no toast', !t3 && has(C), JSON.stringify(t3));
    await clearToasts();

    // ---------------------------------------------------------------- 5. agent merges two rules → 수정 취소
    const D = '주석은 한국어로 쓴다 (규칙 D)';
    const E = '주석은 짧게 쓴다 (규칙 E)';
    svc.addRule(D, { by: 'user' });
    svc.addRule(E, { by: 'user' });
    await sleep(1500);
    const M = '주석은 한국어로 짧게 쓴다 (합친 규칙)';
    const m = svc.addRule(M, { by: 'copilot', replaces: [D, E] });
    const t5 = await waitToast(/규칙 2개 합침: .*합친 규칙/);
    await shot('5-merged');
    check('agent merge → toast "규칙 2개 합침" with 규칙 보기 / 수정 취소', !!m.updated && !!t5 && t5.buttons.join('|') === '규칙 보기|수정 취소' && !has(E), JSON.stringify(t5));
    await press(/합친 규칙/, '수정 취소');
    let back = false;
    for (let i = 0; i < 40 && !back; i++) { await sleep(250); back = has(D) && has(E) && !has(M); }
    await sleep(2000);
    const after5 = await toasts();
    check('수정 취소 → both rules back, no "새 규칙" toast, no error', back && !after5.some((x) => /새 규칙 저장됨|실패|오류|Error|찾을 수 없/.test(x.text)),
      `rules: ${svc.listRules().map((r) => r.text).join(' / ')} · toasts: ${after5.map((x) => x.text).join(' | ')}`);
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
