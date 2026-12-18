'use strict';
require('./hide-windows');
/**
 * Self-update from an SVN folder (src/core/selfUpdate.js, src/ext/selfUpdate.js, scripts/build-vsix.js) with a real
 * file:// SVN repository and a fake VS Code:
 * the newest VSIX is found and installed once, a restart is asked once per version (an unfocused window waits for
 * focus, a newer VSIX asks again), another window that already installed it only asks to restart, checks run every
 * hour, an unreachable URL fails quietly (the palette command reports it), a build
 * without svnwt.config.json checks nothing, and the build packs the config unless --public.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\self-update.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-update-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const env = require('../src/core/env');
const { run, decode } = require('../src/core/proc');
const core = require('../src/core/selfUpdate');
const { createSelfUpdate } = require('../src/ext/selfUpdate');
const { build, outFile, vsixName } = require('../scripts/build-vsix');

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);

async function sh(exe, args) {
  const r = await run(exe, args, { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`${path.basename(exe)} ${args.join(' ')}: ${decode(r.stderr)}`);
  return decode(r.stdout);
}

/** An installed extension folder (inside an extensions dir) with a fake VS Code around it. */
function fakeWindow({ extensionsDir, version, config }) {
  const extPath = path.join(extensionsDir, `gimangi.svn-worktree-${version}`);
  fs.mkdirSync(extPath, { recursive: true });
  if (config) fs.writeFileSync(path.join(extPath, core.CONFIG_FILE), JSON.stringify(config));
  const shown = []; // { kind, message, buttons }
  const commands = [];
  const focusListeners = new Set();
  const vscode = {
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    Uri: { file: (p) => ({ scheme: 'file', fsPath: p }) },
    window: {
      state: { focused: true },
      onDidChangeWindowState: (fn) => { focusListeners.add(fn); return { dispose: () => focusListeners.delete(fn) }; },
      showInformationMessage: (message, ...buttons) => { shown.push({ kind: 'info', message, buttons }); return Promise.resolve(undefined); },
      showWarningMessage: (message, ...buttons) => { shown.push({ kind: 'warn', message, buttons }); return Promise.resolve(undefined); },
    },
    commands: {
      executeCommand: async (cmd, arg) => {
        commands.push([cmd, arg]);
        if (cmd === 'workbench.extensions.installExtension') {
          // what VS Code does: unpack next to the others and record it in extensions.json
          assert.ok(fs.existsSync(arg.fsPath), 'VSIX exists when installed');
          const v = /-(\d+\.\d+\.\d+)\.vsix$/.exec(arg.fsPath)[1];
          const file = path.join(extensionsDir, 'extensions.json');
          const list = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
          list.push({ identifier: { id: 'gimangi.svn-worktree' }, version: v });
          fs.writeFileSync(file, JSON.stringify(list));
        }
      },
    },
  };
  const subs = [];
  const ctx = {
    extensionPath: extPath,
    extensionMode: 1,
    subscriptions: subs,
    extension: { id: 'gimangi.svn-worktree', packageJSON: { name: 'svn-worktree', publisher: 'gimangi', version } },
  };
  const logs = [];
  const up = createSelfUpdate({ vscode, ctx, log: (m) => logs.push(m) });
  const installs = () => commands.filter((c) => c[0] === 'workbench.extensions.installExtension');
  const setFocus = (f) => { vscode.window.state.focused = f; for (const fn of [...focusListeners]) fn({ focused: f }); };
  return { up, shown, commands, installs, logs, ctx, setFocus, focusListeners, dispose: () => subs.forEach((s) => s.dispose()) };
}

async function main() {
  // --- pure helpers
  assert.strictEqual(core.cmpVersion('0.5.10', '0.5.9'), 1);
  assert.strictEqual(core.cmpVersion('0.5.9', '0.5.9'), 0);
  assert.strictEqual(core.cmpVersion('0.5', '0.5.1'), -1);
  assert.deepStrictEqual(core.newestIn(['svn-worktree-0.5.9.vsix', 'svn-worktree-0.5.10.vsix/', 'svn-worktree-0.5.10.vsix', 'other-9.9.9.vsix', 'svn-worktree-1.0.0.zip', ''], 'svn-worktree'),
    { version: '0.5.10', file: 'svn-worktree-0.5.10.vsix' });
  assert.strictEqual(core.newestIn([], 'svn-worktree'), null);
  assert.deepStrictEqual(core.newestIn(['svn-worktree-0.5.9.vsix', 'gimangi.svn-worktree-0.5.11.vsix', 'svnwt.svn-worktree-0.9.0.vsix'], ['svn-worktree', 'gimangi.svn-worktree']),
    { version: '0.5.11', file: 'gimangi.svn-worktree-0.5.11.vsix' });
  ok('version compare, newest VSIX by name (build name or extension id)');

  const t = await env.detect(true);
  if (!t.svn) throw new Error('svn.exe needed');
  const SVN = t.svn.path;
  const SVNADMIN = path.join(path.dirname(SVN), 'svnadmin.exe');
  const repo = path.join(ROOT, 'repo');
  await sh(SVNADMIN, ['create', repo]);
  const repoUrl = 'file:///' + repo.replace(/\\/g, '/');
  const url = `${repoUrl}/tools/svnwt`;
  const imp = path.join(ROOT, 'import');
  fs.mkdirSync(imp);
  fs.writeFileSync(path.join(imp, 'svn-worktree-0.5.13.vsix'), 'old');
  fs.writeFileSync(path.join(imp, 'gimangi.svn-worktree-0.5.15.vsix'), 'new');
  fs.writeFileSync(path.join(imp, 'readme.txt'), 'x');
  await sh(SVN, ['import', '--non-interactive', '-m', 'vsix', imp, url]);

  // --- core against the real repository
  const newest = await core.findNewest({ svnExe: SVN, url, pkgName: ['svn-worktree', 'gimangi.svn-worktree'] });
  assert.deepStrictEqual(newest, { version: '0.5.15', file: 'gimangi.svn-worktree-0.5.15.vsix' });
  const dest = path.join(ROOT, 'dl', newest.file);
  await core.download({ svnExe: SVN, url, file: newest.file, dest });
  assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'new');
  await assert.rejects(core.findNewest({ svnExe: SVN, url: `${repoUrl}/nope`, pkgName: 'svn-worktree' }), core.SvnUpdateError);
  ok('svn list finds the newest VSIX, svn export downloads it, a wrong URL is an SvnUpdateError');

  // --- a VSIX named after the update folder: <url .../team.svnwt>/team.svnwt-x.y.z.vsix
  const furl = `${repoUrl}/tools/extensions/team.svnwt`;
  const fimp = path.join(ROOT, 'fimport');
  fs.mkdirSync(fimp);
  for (const [file, body] of [['team.svnwt-0.5.9.vsix', 'v9'], ['team.svnwt-0.5.33.vsix', 'v33'], ['svn-worktree-0.5.20.vsix', 'v20'], ['other.ext-9.0.0.vsix', 'no']]) fs.writeFileSync(path.join(fimp, file), body);
  await sh(SVN, ['import', '--non-interactive', '-m', 'vsix', fimp, furl]);
  const fnew = await core.findNewest({ svnExe: SVN, url: furl, pkgName: ['svn-worktree', 'gimangi.svn-worktree'] });
  assert.deepStrictEqual(fnew, { version: '0.5.33', file: 'team.svnwt-0.5.33.vsix' });
  ok('VSIX named after the update folder (team.svnwt-x.y.z.vsix) is found, other extensions ignored');

  // --- config file
  const cfgDir = path.join(ROOT, 'cfg');
  fs.mkdirSync(cfgDir);
  assert.strictEqual(core.readConfig(cfgDir), null);
  fs.writeFileSync(path.join(cfgDir, core.CONFIG_FILE), '﻿{ "updateUrl": " https://svn.example/x/ " }');
  assert.deepStrictEqual(core.readConfig(cfgDir), { updateUrl: 'https://svn.example/x' });
  fs.writeFileSync(path.join(cfgDir, core.CONFIG_FILE), '{ broken');
  assert.ok(core.readConfig(cfgDir).error);
  ok('config: missing → null, BOM and trailing slash handled, broken → error');

  // --- window 1 updates; window 2 (another VS Code window, same extensions dir) only asks to reload
  const extensionsDir = path.join(ROOT, 'extensions');
  const w1 = fakeWindow({ extensionsDir, version: '0.5.14', config: { updateUrl: url } });
  const r1 = await w1.up.check(false);
  assert.deepStrictEqual(r1, { installed: '0.5.15' });
  assert.strictEqual(w1.installs().length, 1);
  assert.ok(/svn-worktree-0\.5\.15\.vsix$/.test(w1.installs()[0][1].fsPath));
  assert.ok(!fs.existsSync(w1.installs()[0][1].fsPath), 'downloaded VSIX removed after install');
  const reload = w1.shown.filter((s) => s.buttons.includes('다시 시작'));
  assert.strictEqual(reload.length, 1, JSON.stringify(w1.shown));
  assert.ok(reload[0].message.includes('0.5.15') && reload[0].buttons.includes('나중에'), reload[0].message);
  assert.deepStrictEqual(await w1.up.check(false), { installed: '0.5.15' });
  assert.strictEqual(w1.installs().length, 1, 'not installed again');
  assert.strictEqual(w1.shown.length, 1, 'not asked again by the background check');
  await w1.up.check(true);
  assert.strictEqual(w1.shown.length, 2, 'the command asks again');
  assert.ok(w1.shown[1].buttons.includes('다시 시작'));
  ok('newer VSIX installed once, restart asked once per version, the command asks again');

  const w2 = fakeWindow({ extensionsDir, version: '0.5.14', config: { updateUrl: url } });
  assert.deepStrictEqual(await w2.up.check(false), { installed: '0.5.15' });
  assert.strictEqual(w2.installs().length, 0, 'other window does not install again');
  assert.strictEqual(w2.shown.filter((s) => s.buttons.includes('다시 시작')).length, 1);
  ok('another window that finds it installed only asks to restart');

  // --- unfocused window: the question waits until the user comes back
  const wf = fakeWindow({ extensionsDir: path.join(ROOT, 'extF'), version: '0.5.14', config: { updateUrl: url } });
  wf.setFocus(false);
  assert.deepStrictEqual(await wf.up.check(false), { installed: '0.5.15' });
  assert.strictEqual(wf.shown.length, 0, 'not shown while another program is in front');
  await wf.up.check(false);
  wf.setFocus(true);
  assert.strictEqual(wf.shown.length, 1, JSON.stringify(wf.shown));
  wf.setFocus(false);
  wf.setFocus(true);
  assert.strictEqual(wf.shown.length, 1, 'asked once');
  assert.strictEqual(wf.focusListeners.size, 0);
  ok('unfocused window: restart asked once when the window is focused again');

  // --- a newer VSIX arrives before the restart: installed, asked again
  const imp2 = path.join(ROOT, 'import2');
  fs.mkdirSync(imp2);
  fs.writeFileSync(path.join(imp2, 'svn-worktree-0.5.16.vsix'), 'newer');
  await sh(SVN, ['import', '--non-interactive', '-m', 'vsix', imp2, url]);
  assert.deepStrictEqual(await w1.up.check(false), { installed: '0.5.16' });
  assert.strictEqual(w1.installs().length, 2);
  assert.ok(w1.shown[2].message.includes('0.5.16'), JSON.stringify(w1.shown));
  await w1.up.check(false);
  assert.strictEqual(w1.shown.length, 3);
  ok('newer VSIX before the restart: installed and asked again');
  assert.strictEqual(require('../src/ext/selfUpdate').EVERY_MS, 60 * 60 * 1000);
  ok('background check every hour');

  const w3 = fakeWindow({ extensionsDir: path.join(ROOT, 'ext3'), version: '0.5.16', config: { updateUrl: url } });
  assert.deepStrictEqual(await w3.up.check(false), { latest: true });
  assert.strictEqual(w3.shown.length, 0, 'background check on the latest version is silent');
  await w3.up.check(true);
  assert.ok(w3.shown[0].message.includes('최신 버전'));
  ok('latest version: silent in the background, the command says so');

  // --- unreachable URL: quiet in the background, the command reports it
  const w4 = fakeWindow({ extensionsDir: path.join(ROOT, 'ext4'), version: '0.5.14', config: { updateUrl: `${repoUrl}/wrong/path` } });
  const r4 = await w4.up.check(false);
  assert.ok(r4.error);
  await w4.up.check(false);
  await w4.up.check(false);
  assert.strictEqual(w4.shown.length, 0, JSON.stringify(w4.shown));
  assert.strictEqual(w4.installs().length, 0);
  assert.ok(w4.logs.some((l) => l.includes('svn list')), 'details in the log');
  await w4.up.check(true);
  await w4.up.check(true);
  const warns = w4.shown.filter((s) => s.kind === 'warn');
  assert.strictEqual(warns.length, 2, 'the command reports every time');
  assert.ok(warns[0].message.includes('SVN 경로가 올바르지 않') && warns[0].message.includes('/wrong/path'), warns[0].message);
  ok('unreachable SVN URL: no notification in the background, details logged, the command reports it');

  // svn missing (test PC without SVN)
  const w5 = fakeWindow({ extensionsDir: path.join(ROOT, 'ext5'), version: '0.5.14', config: { updateUrl: url } });
  const realDetect = env.detect;
  env.detect = async () => ({ git: null, svn: null });
  try {
    const r5 = await w5.up.check(false);
    assert.ok(r5.error);
    assert.strictEqual(w5.shown.length, 0);
    assert.ok(w5.logs.some((l) => l.includes('svn.exe')));
  } finally { env.detect = realDetect; }
  ok('svn not installed: quiet, logged');

  // --- build without config / extension development: nothing scheduled
  const w6 = fakeWindow({ extensionsDir: path.join(ROOT, 'ext6'), version: '0.5.14' });
  assert.strictEqual(w6.up.start(), false);
  assert.deepStrictEqual(await w6.up.check(false), { skipped: true });
  assert.strictEqual(w6.shown.length, 0);
  await w6.up.check(true);
  assert.ok(w6.shown[0].message.includes(core.CONFIG_FILE));
  const w7 = fakeWindow({ extensionsDir: path.join(ROOT, 'ext7'), version: '0.5.14', config: { updateUrl: url } });
  w7.ctx.extensionMode = 2;
  assert.strictEqual(w7.up.start(), false, 'not in extension development');
  const w8 = fakeWindow({ extensionsDir: path.join(ROOT, 'ext8'), version: '0.5.14', config: { updateUrl: url } });
  assert.strictEqual(w8.up.start(), true);
  w8.dispose();
  ok('no config or extension development: no background check; with config: scheduled');

  // --- build packs the config unless --public
  const cfgFile = path.join(ROOT, 'team.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ updateUrl: url }));
  const outA = path.join(ROOT, 'buildA');
  const a = build({ configFile: cfgFile, outDir: outA });
  assert.strictEqual(a.config, url);
  assert.strictEqual(path.basename(a.out), `svnwt-${require('../package.json').version}.vsix`, 'named after the update folder (.../tools/svnwt)');
  assert.strictEqual(a.out, outFile({ configFile: cfgFile, outDir: outA }));
  assert.ok(fs.readFileSync(a.out).includes('extension/svnwt.config.json'));
  const b = build({ configFile: cfgFile, outDir: path.join(ROOT, 'buildB'), publicBuild: true });
  assert.strictEqual(b.config, null);
  assert.strictEqual(path.basename(b.out), `svn-worktree-${require('../package.json').version}.vsix`, 'public build: package name');
  assert.strictEqual(vsixName('0.5.33', 'https://svn.example/extensions/team.svnwt/'), 'team.svnwt-0.5.33.vsix');
  assert.strictEqual(vsixName('0.5.33', 'https://svn.example/svn/%ED%8C%80%20%EB%B0%B0%ED%8F%AC'), 'svn-worktree-0.5.33.vsix', 'not a plain file name: package name');
  assert.ok(!fs.readFileSync(b.out).includes('svnwt.config.json'));
  const c = build({ configFile: path.join(ROOT, 'none.json'), outDir: path.join(ROOT, 'buildC') });
  assert.strictEqual(c.config, null);
  fs.writeFileSync(cfgFile, '{ "other": 1 }');
  assert.throws(() => build({ configFile: cfgFile, outDir: path.join(ROOT, 'buildD') }), /updateUrl/);
  ok('build: config packed, left out with --public or when absent, a config without updateUrl fails the build; VSIX named after the update folder');

  console.log(`# ${step} passed`);
}

main().then(() => {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) { /* read-only svn files */ }
}, (e) => { console.error(e); process.exitCode = 1; });
