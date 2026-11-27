'use strict';
/**
 * Output channel cap and the window memory guard, with a fake vscode (a few seconds):
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\memory.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-mem-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { createCappedOutput } = require('../src/ext/output');
const { createMemoryGuard, queryChildren } = require('../src/ext/memoryGuard');

let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);

function fakeVscode({ warnMB = 3000 } = {}) {
  const shown = [];
  const ran = [];
  const ch = { text: '', replaces: 0, append(s) { this.text += s; }, appendLine(s) { this.text += `${s}\n`; }, replace(s) { this.text = s; this.replaces++; }, clear() { this.text = ''; }, show() {}, hide() {}, dispose() {} };
  const api = {
    ch, shown, ran, answer: undefined,
    window: {
      createOutputChannel: () => ch,
      tabGroups: { all: [{ tabs: [{ input: { original: 1, modified: 2 } }, { input: {} }] }] },
      showWarningMessage(msg, opts, ...items) { shown.push({ msg, opts, items }); return Promise.resolve(api.answer); },
      showInformationMessage(msg) { shown.push({ msg }); return Promise.resolve(undefined); },
    },
    workspace: { getConfiguration: () => ({ get: (k, d) => (k === 'memoryWarnMB' ? warnMB : d) }), workspaceFolders: [] },
    commands: { executeCommand(c) { ran.push(c); return Promise.resolve(); } },
  };
  return api;
}

async function main() {
  // ---- output channel keeps the last lines only
  {
    const v = fakeVscode();
    const out = createCappedOutput(v, 'SVN Worktree', { max: 100, keep: 30 });
    for (let i = 1; i <= 100; i++) out.appendLine(`line ${i}`);
    assert.strictEqual(v.ch.replaces, 0);
    assert.strictEqual(v.ch.text.split('\n').length, 101);
    out.appendLine('line 101');
    assert.strictEqual(v.ch.replaces, 1);
    const lines = v.ch.text.split('\n');
    assert.match(lines[0], /오래된 출력 71줄/);
    assert.strictEqual(lines[1], 'line 72');
    assert.strictEqual(lines[30], 'line 101');
    assert.strictEqual(out.lineCount, 30);
    ok('over max lines: only the last lines stay in the channel, with a note how many were dropped');
    out.append('part a, ');
    out.append('part b');
    out.appendLine(' end');
    assert.ok(v.ch.text.endsWith('line 101\npart a, part b end\n'));
    out.appendLine('multi\nline');
    assert.strictEqual(out.lineCount, 33);
    for (let i = 0; i < 200; i++) out.appendLine(`more ${i}`);
    assert.ok(v.ch.text.split('\n').length <= 101 + 1);
    assert.match(v.ch.text, /more 199\n$/);
    ok('append / multi-line text counted as lines, channel never above max');
    out.clear();
    assert.strictEqual(v.ch.text, '');
    assert.strictEqual(out.lineCount, 0);
    ok('clear');
  }

  // ---- memory guard: asks to reload above the warning, once per 300 MB, logs the numbers
  {
    const v = fakeVscode({ warnMB: 3000 });
    let mb = 1200;
    const file = path.join(ROOT, 'memory.log');
    const logs = [];
    const g = createMemoryGuard({ vscode: v, log: (m) => logs.push(m), mainPid: 1234, file,
      query: async () => [{ pid: 11, mb, kind: 'renderer' }, { pid: 12, mb: 300, kind: 'renderer' }, { pid: 13, mb: 200, kind: 'node' }] });
    const tick = async () => { await g._tick(); await new Promise((r) => setImmediate(r)); };
    const ctxSubs = [];
    await tick();
    assert.strictEqual(v.shown.length, 0);
    let log = fs.readFileSync(file, 'utf8');
    assert.match(log, /main=1234 창\(renderer\) 11:1200 12:300 \| 확장 호스트 등\(node\) 200MB \| 탭 2 \(diff 1\)/);
    ok('below the warning: nothing shown, numbers in memory.log');
    mb = 1250; await tick();
    assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1);
    ok('small change: not logged again');
    mb = 3100; await tick();
    assert.strictEqual(v.shown.length, 1);
    assert.match(v.shown[0].msg, /메모리가 3\.0GB/);
    assert.deepStrictEqual(v.shown[0].items, ['창 다시 로드', '프로세스 탐색기', '나중에']);
    assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2);
    ok('above the warning: asks to reload the window');
    mb = 3200; await tick();
    assert.strictEqual(v.shown.length, 1);
    v.answer = '창 다시 로드';
    mb = 3450; await tick();
    assert.strictEqual(v.shown.length, 2);
    assert.deepStrictEqual(v.ran, ['workbench.action.reloadWindow']);
    ok('asks again only after another 300 MB; 창 다시 로드 reloads');
    mb = 1000; await tick();
    mb = 3050; await tick();
    assert.strictEqual(v.shown.length, 3);
    ok('after it went down (reloaded), asks again at the warning');
    const off = fakeVscode({ warnMB: 0 });
    const g2 = createMemoryGuard({ vscode: off, log: () => {}, mainPid: 1, file, query: async () => [{ pid: 1, mb: 3900, kind: 'renderer' }] });
    await g2._tick(); g2.start({ subscriptions: ctxSubs }); ctxSubs.forEach((d) => d.dispose());
    assert.strictEqual(off.shown.length, 0);
    ok('memoryWarnMB 0: no warning');
  }

  // ---- the real query (Windows): children of this process's parent, parsed
  if (process.platform === 'win32') {
    const list = await queryChildren(process.ppid);
    assert.ok(Array.isArray(list) && list.some((p) => p.pid === process.pid), JSON.stringify(list));
    assert.ok(list.every((p) => Number.isFinite(p.mb) && ['renderer', 'node', 'other'].includes(p.kind)));
    ok(`PowerShell query of child processes (${list.length})`);
  }
  console.log(`# ${n} ok`);
}

main().then(() => { fs.rmSync(ROOT, { recursive: true, force: true }); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
