'use strict';
require('./hide-windows');
/**
 * An agent checks a task on the local site (the site that runs from the SVN working copy) while 자동 반영 has it
 * there: the path through the MCP tools with a window beside it (fake VS Code), a site served from the working copy,
 * and what the run on the task records (src/core/localTest.js).
 *   svnwt_live_state / svnwt_test_request -> test against the site -> svnwt_task_attach_screenshots -> svnwt_task_review_get
 *   files in the way (another task has them, the user changed them locally): svnwt_live_apply -> the same test
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\local-test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const cp = require('child_process');

// the processes the service starts (proc.js takes spawn from child_process when it loads)
const started = [];
const realSpawn = cp.spawn;
cp.spawn = function (cmd, args, opts) {
  started.push(path.basename(String(cmd)).replace(/\.exe$/i, ''));
  return realSpawn.call(this, cmd, args, opts);
};

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-localtest-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const { createLive } = require('../src/core/live');
const { createLiveUi } = require('../src/ext/live');
const reads = require('../src/core/liveRead');
const localTest = require('../src/core/localTest');
const { callTool, handle } = require('../src/mcp/server'); // the MCP server: a service of its own, as in its own process
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);
async function until(what, fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}

async function main() {
  process.env.SVNWT_IIS_CONFIG = path.join(ROOT, 'no-iis.config'); // this PC's own IIS is not part of the test
  const t = await env.detect(true);
  const SVN = t.svn.path;
  const svn = (...a) => cp.execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  cp.execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const trunk = path.join(wc, 'trunk');
  const web = path.join(trunk, 'Web');
  const f = (rel) => path.join(web, rel);
  W(f('index.html'), '<html><body><h1>Shop</h1><script src="app.js"></script></body></html>\r\n');
  W(f('app.js'), 'document.title = "base";\r\n');
  W(f('Api.cs'), 'class Api { }\r\n');
  W(f('site.css'), 'body { }\r\n');
  svn('add', trunk);
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(trunk, { name: 'shop' })).scope; // named unlike its folder
  const live = createLive(s);
  const tw = (T, rel) => path.join(T.workPath, 'Web', rel);

  // the window (fake VS Code): 자동 반영 runs there
  const settings = { 'localApply.live': true };
  const asked = []; // the questions about an agent's request: answered by the test, every other message is left unanswered
  const bar = [];
  const vscode = {
    workspace: {
      getConfiguration: () => ({ get: (k) => settings[k], update: async (k, v) => { settings[k] = v; } }),
      onDidChangeConfiguration: () => ({ dispose() {} }), onDidSaveTextDocument: () => ({ dispose() {} }),
    },
    ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1 }, QuickPickItemKind: { Separator: -1 },
    window: {
      showInformationMessage: (message, ...rest) => (/^에이전트가 /.test(message) ? new Promise((resolve) => { asked.push({ message, buttons: rest.filter((x) => typeof x === 'string'), answer: resolve }); }) : Promise.resolve(undefined)),
      showWarningMessage: async () => undefined, setStatusBarMessage: (m) => { bar.push(m); },
      createStatusBarItem: () => ({ text: '', show() {}, hide() {}, dispose() {} }), onDidChangeWindowState: () => ({ dispose() {} }), showQuickPick: async () => undefined,
    },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  const subs = [];
  const ui = createLiveUi({
    vscode, service: s, live, refreshAll: () => {}, log: () => {}, output: { appendLine() {}, show() {} },
    withCancel: (_t, fn) => fn({}), unlessStale: (q) => q, applyLegacy: async () => {},
  });
  // the window looks at the agents' requests every few seconds: here on every poll
  const question = async () => until('the question in the window', () => { ui.tick(); return asked.find((a) => !a.done); });
  const answer = (q, a) => { q.done = true; q.answer(a); };
  const get = (u) => new Promise((resolve, reject) => { http.get(u, { agent: false }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(b)); }).on('error', reject); });
  const T1 = await s.createTask(scope.id, { title: 'title' });
  const T2 = await s.createTask(scope.id, { title: 'script' });
  ui.start({ subscriptions: subs });
  W(tw(T1, 'index.html'), R(f('index.html')).replace('Shop', 'Shop v2')); // uncommitted
  W(tw(T1, 'Api.cs'), 'class Api { int v = 2; }\r\n');
  W(tw(T2, 'app.js'), 'document.title = "two";\r\n');
  await until('both tasks on the working copy', () => /v2/.test(R(f('index.html'))) && /two/.test(R(f('app.js'))));

  // the local site: served from the working copy
  const srv = http.createServer((req, res) => {
    fs.readFile(path.join(web, req.url === '/' ? 'index.html' : req.url.slice(1)), (e, b) => { res.statusCode = e ? 404 : 200; res.end(e ? 'not found' : b); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const png = path.join(__dirname, '..', 'media', 'icon.png');

  // 1) what the agent is given before the test
  const names = (await handle({ id: 1, method: 'tools/list' })).tools.map((x) => x.name);
  for (const x of ['svnwt_live_state', 'svnwt_task_attach_screenshots', 'svnwt_local_site_set', 'svnwt_local_build_run']) assert(names.includes(x), x);
  let r = await callTool('svnwt_status', { path: T1.workPath });
  assert(/local site/.test(r.workflow) && /svnwt_live_state/.test(r.workflow) && r.workflow.length < 1500, r.workflow);
  r = await callTool('svnwt_live_state', { task: String(T1.no) });
  assert.strictEqual(r.task.state, 'live');
  assert(/nothing to request or release/.test(r.next) && /localTest\.how/.test(r.next), r.next);
  let lt = r.localTest;
  assert.strictEqual(lt.site, null, 'no address known: the agent asks, it does not guess');
  assert(!lt.siteCandidates, JSON.stringify(lt));
  assert.deepStrictEqual(lt.otherTasks, [{ no: T2.no, title: 'script', files: 1 }]);
  assert.deepStrictEqual([lt.build.last, lt.build.changedSinceBuild], [null, [{ file: 'Web/Api.cs', task: `#${T1.no}` }, { file: 'Web/app.js', task: `#${T2.no}` }, { file: 'Web/index.html', task: `#${T1.no}` }]]);
  assert.strictEqual(lt.workingCopy, trunk);
  assert(fs.statSync(lt.testDir).isDirectory() && path.relative(T1.workPath, lt.testDir).startsWith('..') && path.relative(trunk, lt.testDir).startsWith('..'), lt.testDir);
  for (const re of [/svnwt_local_site_set/, /svnwt_local_build_run/, /testDir/, /svnwt_task_attach_screenshots/, /on="local"/, /NOT in the worktree/]) assert(re.test(lt.how), String(re));
  ok('svnwt_live_state with a task: live, and what a test on the local site needs (address unknown, files changed since the last build, the other task there, a folder for test files)');

  // 2) the address: what the project files name, then what the agent saved
  assert.deepStrictEqual(await localTest.detectSites(s, scope.id), []);
  W(f('Shop.csproj'), '<Project><PropertyGroup><UseIISExpress>false</UseIISExpress></PropertyGroup><ProjectExtensions><VisualStudio><FlavorProperties><WebProjectProperties>\r\n<UseIIS>True</UseIIS><IISUrl>http://localhost/Shop</IISUrl>\r\n</WebProjectProperties></FlavorProperties></VisualStudio></ProjectExtensions></Project>\r\n');
  await sleep(50);
  assert.deepStrictEqual(await localTest.detectSites(s, scope.id), [], 'looked for once in 10 minutes');
  localTest.setSite(s, scope.id, null); // forgets what was found, too
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.deepStrictEqual([r.localTest.site, r.localTest.siteFrom], ['http://localhost/Shop', path.join('Web', 'Shop.csproj')], JSON.stringify(r.localTest));
  // an IIS Express project, an ASP.NET Core project and a web site project of a .sln above the scope: IIS first
  W(f('Admin/Admin.csproj'), '<Project><PropertyGroup><UseIISExpress>true</UseIISExpress></PropertyGroup><IISUrl>http://localhost:51234/</IISUrl></Project>');
  W(f('Core/Properties/launchSettings.json'), '﻿' + JSON.stringify({ iisSettings: { iis: { applicationUrl: 'http://localhost/CoreApp', sslPort: 0 }, iisExpress: { applicationUrl: 'http://localhost:5010' } }, profiles: { CoreApp: { commandName: 'Project', applicationUrl: 'https://localhost:7001;http://localhost:5001' } } }));
  W(path.join(wc, 'All.sln'), 'Project("{E24C65DC-7377-472B-9ABA-BC803B73C61A}") = "http://localhost/Old/", "http://localhost/Old", "{11111111-1111-1111-1111-111111111111}"\r\nEndProject\r\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Shop", "trunk\\Web\\Shop.csproj", "{22222222-2222-2222-2222-222222222222}"\r\nEndProject\r\n');
  localTest.setSite(s, scope.id, null);
  const found = await localTest.detectSites(s, scope.id);
  assert.deepStrictEqual(found.map((x) => [x.url, x.kind]), [
    ['http://localhost/Shop', 'iis'], ['http://localhost/CoreApp', 'iis'], ['http://localhost/Old', 'iis'],
    ['http://localhost:51234/', 'iisExpress'], ['http://localhost:5010', 'iisExpress'], ['https://localhost:7001', 'project'], ['http://localhost:5001', 'project'],
  ], JSON.stringify(found));
  assert.strictEqual(found[2].from, path.join('..', 'All.sln'));
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.strictEqual(r.localTest.site, null, 'several IIS addresses: not picked');
  assert.strictEqual(r.localTest.siteCandidates.length, 7);
  await assert.rejects(() => callTool('svnwt_local_site_set', { scope: scope.id, url: 'localhost/Shop' }), /http/);
  r = await callTool('svnwt_local_site_set', { scope: T1.workPath, url: `${url}?x=1` });
  assert.deepStrictEqual(r, { scope: 'shop', localSite: url });
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.deepStrictEqual([r.localTest.site, r.localTest.siteFrom, r.localTest.siteCandidates], [url, 'saved (svnwt_local_site_set)', undefined]);
  assert.strictEqual((await callTool('svnwt_local_site_set', { scope: scope.id, url: '' })).localSite, null);
  await callTool('svnwt_local_site_set', { scope: scope.id, url });
  for (const x of ['Shop.csproj', 'Admin', 'Core']) fs.rmSync(f(x), { recursive: true, force: true });
  fs.rmSync(path.join(wc, 'All.sln'));
  ok('the site address: IISUrl of a project, launchSettings.json, a web site project of a .sln (IIS first, one IIS address is used, several are offered); svnwt_local_site_set saves the one the user gave');

  // 2b) IIS's own configuration: the site whose folder is this working copy, and where it listens
  const iisFile = path.join(ROOT, 'applicationHost.config');
  const siteXml = (name, bindings, apps) => `<site name="${name}" id="1">${apps.map(([p, dir]) => `<application path="${p}" applicationPool="x"><virtualDirectory path="/" physicalPath="${dir}" /></application>`).join('')}<bindings>${bindings.map(([proto, info]) => `<binding protocol="${proto}" bindingInformation="${info}" />`).join('')}</bindings></site>`;
  const iis = (...sites) => W(iisFile, `<?xml version="1.0" encoding="UTF-8"?>\r\n<configuration><system.applicationHost><sites>\r\n${sites.join('\r\n')}\r\n<!-- ${siteXml('gone', [['http', '*:1:']], [['/', trunk]])} -->\r\n<siteDefaults><logFile logFormat="W3C" /></siteDefaults></sites></system.applicationHost></configuration>\r\n`);
  const siteNow = async () => { const x = (await callTool('svnwt_live_state', { task: T1.id })).localTest; return [x.site, x.siteFrom, x.siteCandidates && x.siteCandidates.map((c) => c.url), x.siteNote]; };
  await callTool('svnwt_local_site_set', { scope: scope.id, url: '' });
  assert.deepStrictEqual(await siteNow(), [null, undefined, undefined, undefined], 'no IIS on this PC, nothing saved: the agent asks');
  // a site with an application whose folder is the scope's Web folder (written in another case, with a trailing
  // separator), an application under that one, a virtual directory elsewhere, and another site
  fs.mkdirSync(f('Api'), { recursive: true });
  iis(siteXml('Default Web Site', [['https', '*:443:'], ['net.tcp', '808:*'], ['http', '*:8080:']], [['/', '%SystemDrive%\\inetpub\\wwwroot'], ['/Shop', web.toUpperCase() + '\\'], ['/Shop/Api', f('Api')]]),
    siteXml('Other', [['http', '*:80:other.local']], [['/', 'C:\\other &amp; more']]));
  process.env.SVNWT_IIS_CONFIG = iisFile;
  r = await siteNow();
  assert.deepStrictEqual([r[0], /^IIS site "Default Web Site" \/Shop \(/.test(r[1]), r[2], r[3]], ['https://localhost/Shop', true, undefined, undefined], 'https when the site has it: ' + JSON.stringify(r));
  // it wins over what a project file names; the saved address wins over it
  W(f('Shop.csproj'), '<Project><IISUrl>http://localhost/Old</IISUrl></Project>');
  localTest.setSite(s, scope.id, null);
  assert.strictEqual((await siteNow())[0], 'https://localhost/Shop');
  await callTool('svnwt_local_site_set', { scope: scope.id, url });
  assert.deepStrictEqual((await siteNow()).slice(0, 2), [url, 'saved (svnwt_local_site_set)']);
  await callTool('svnwt_local_site_set', { scope: scope.id, url: '' });
  // a host header (https first there too); the site's folder above the scope folder (the working copy root); a specific address
  iis(siteXml('Shop', [['http', '*:80:shop.local']], [['/', web]]));
  assert.strictEqual((await siteNow())[0], 'http://shop.local');
  iis(siteXml('Shop', [['http', '*:80:shop.local'], ['https', '*:44300:shop.local']], [['/', web]]));
  assert.strictEqual((await siteNow())[0], 'https://shop.local:44300');
  iis(siteXml('Root', [['http', '127.0.0.1:81:']], [['/app', wc]]));
  assert.strictEqual((await siteNow())[0], 'http://localhost:81/app/trunk');
  iis(siteXml('Lan', [['https', '10.0.0.5:8443:']], [['/', trunk]]));
  assert.strictEqual((await siteNow())[0], 'https://10.0.0.5:8443');
  // two sites run from it: offered, not picked
  iis(siteXml('A', [['http', '*:81:']], [['/', web]]), siteXml('B', [['http', '*:82:']], [['/', trunk]]));
  r = await siteNow();
  assert.deepStrictEqual([r[0], r[2]], [null, ['http://localhost:81', 'http://localhost:82']], JSON.stringify(r));
  // no site there runs from this working copy: what the project file names, and without one the agent is told IIS was read
  iis(siteXml('Other', [['http', '*:80:']], [['/', 'C:\\other']]));
  assert.deepStrictEqual((await siteNow()).slice(0, 2), ['http://localhost/Old', path.join('Web', 'Shop.csproj')]);
  fs.rmSync(f('Shop.csproj'));
  localTest.setSite(s, scope.id, null);
  r = await siteNow();
  assert(r[0] === null && /No IIS site on this PC runs from this working copy/.test(r[3]), JSON.stringify(r));
  // the file cannot be read (administrators only): asked, and told why
  process.env.SVNWT_IIS_CONFIG = ROOT;
  r = await siteNow();
  assert(r[0] === null && /administrator rights/.test(r[3]), JSON.stringify(r));
  process.env.SVNWT_IIS_CONFIG = path.join(ROOT, 'no-iis.config');
  fs.rmSync(f('Api'), { recursive: true, force: true });
  await callTool('svnwt_local_site_set', { scope: scope.id, url });
  ok('IIS\'s configuration: the site whose folder is this working copy gives the address (binding, application path, host header); several are offered; saved address first; unreadable or no such site: the agent asks');

  // 3) svnwt_test_request is what an agent asked to "check it on the local site" reaches for: no request while live
  r = await callTool('svnwt_test_request', { task: String(T1.no), note: '제목 확인' });
  assert.deepStrictEqual([r.status, r.requested, r.id], ['live', false, undefined], JSON.stringify(r));
  assert(/Do NOT call svnwt_test_wait/.test(r.next) && r.localTest.site === url, JSON.stringify(r).slice(0, 300));
  assert.deepStrictEqual(s.testQueue(scope.id), [], 'nothing waits for the user');
  ok('svnwt_test_request for a live task makes no request: the same answer as svnwt_live_state');

  // 4) the test: the site has this task and the other one; the screenshot goes to the test folder, the run to the task
  assert(/Shop v2/.test(await (await fetch(url)).text()) && /two/.test(await (await fetch(`${url}app.js`)).text()));
  fs.copyFileSync(png, path.join(lt.testDir, 'home.png'));
  W(path.join(lt.testDir, 'edge', 'Local State'), '{}'); // the profile of a headless browser: its images are not the test's
  fs.copyFileSync(png, path.join(lt.testDir, 'edge', 'cache.png'));
  r = await callTool('svnwt_task_attach_screenshots', { task: String(T1.no), on: 'local', url, status: 'passed', title: '제목', summary: 'h1 = Shop v2' });
  assert.deepStrictEqual([r.count, r.status, r.testedOn, r.url, r.withTasks, r.inWorktree, r.next], [1, 'passed', 'local', url, [`#${T2.no}`], undefined, undefined], JSON.stringify(r));
  assert(!fs.existsSync(path.join(lt.testDir, 'home.png')), 'moved into the run: the next run starts with no image');
  let run = s.listArtifacts(T1.id)[0];
  assert.deepStrictEqual([run.on, run.url, run.with, run.missing, run.uncommitted, run.build], ['local', url, [{ no: T2.no, title: 'script', files: 1 }], undefined, true, undefined], JSON.stringify(run));
  assert(/^[0-9a-f]{40}$/.test(run.state) && fs.existsSync(run.items[0].file) && path.dirname(run.items[0].file).startsWith(scope.home));
  await assert.rejects(() => callTool('svnwt_task_attach_screenshots', { task: T1.id, on: 'local' }).then((x) => { throw new Error(JSON.stringify(x)); }), /paths|test folder/);
  ok('svnwt_task_attach_screenshots on="local": the run keeps the address, the other task on the working copy and the task\'s content; the image comes from the test folder');

  // 5) a run is stale when the task's content changed, whatever is committed
  const stale = async (T) => (await callTool('svnwt_task_review_get', { task: T.id })).testRuns.map((x) => x.stale);
  r = await callTool('svnwt_task_review_get', { task: T1.id });
  assert.deepStrictEqual([r.testRuns[0].stale, r.testRuns[0].testedOn, r.testRuns[0].url, r.testRuns[0].withTasks, r.testRuns[0].summary], [false, 'local', url, [`#${T2.no}`], 'h1 = Shop v2']);
  assert(r.mustCheck.some((x) => /stale=false/.test(x.text)));
  r = await callTool('svnwt_task_commit', { task: T1.id, message: 'title v2' });
  assert(r.committed);
  assert.deepStrictEqual(await stale(T1), [false], 'committing what was tested changes nothing');
  W(tw(T1, 'index.html'), R(tw(T1, 'index.html')).replace('Shop v2', 'Shop v3'));
  assert.deepStrictEqual(await stale(T1), [true], 'an uncommitted edit after the test');
  W(tw(T1, 'index.html'), R(tw(T1, 'index.html')).replace('Shop v3', 'Shop v2'));
  assert.deepStrictEqual(await stale(T1), [false], 'back to what was tested');
  ok('testRuns.stale follows the content of the task: not stale after committing what was tested, stale after an uncommitted edit');

  // 6) no window (or an edit made this moment): asking about the task brings the working copy up to its worktree
  for (const x of subs) x.dispose();
  W(tw(T1, 'index.html'), R(tw(T1, 'index.html')).replace('Shop v2', 'Shop v4'));
  assert(!/v4/.test(R(f('index.html'))));
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.strictEqual(r.task.state, 'live');
  assert(/v4/.test(R(f('index.html'))), 'the test would have seen the old page');
  assert(/Shop v4/.test(await (await fetch(url)).text()));
  r = await callTool('svnwt_live_state', {});
  assert(!r.localTest && r.scopes[0].live.length === 2, 'without a task: only what is there');
  ok('svnwt_live_state with a task puts the newest edit on the working copy before it answers');

  // 7) a screenshot saved inside the worktree became a file of the task: the agent is told, and it does not count as a change
  fs.copyFileSync(png, tw(T1, 'shot.png'));
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert(fs.existsSync(f('shot.png')), 'a new file in the worktree goes onto the working copy');
  r = await callTool('svnwt_task_attach_screenshots', { task: T1.id, paths: ['Web/shot.png'], on: 'local', url: `${url}index.html`, status: 'failed' });
  assert.deepStrictEqual(r.inWorktree, ['Web/shot.png']);
  assert(/Delete them from the worktree/.test(r.next), r.next);
  fs.rmSync(tw(T1, 'shot.png'));
  assert.deepStrictEqual(await stale(T1), [true, false], 'the first run saw v2; the second one is about the task as it is without the screenshot');
  await callTool('svnwt_live_state', { task: T1.id });
  assert(!fs.existsSync(f('shot.png')));
  ok('a screenshot inside the worktree: attached, the agent is told to delete it, and deleting it does not make the run stale');

  // 8) a task that is there without a file another task has: the run says which
  const T3 = await s.createTask(scope.id, { title: 'third' });
  W(tw(T3, 'index.html'), R(f('index.html')).replace('Shop v4', 'Shop three'));
  W(tw(T3, 'new.js'), '// new\r\n');
  r = await callTool('svnwt_live_state', { task: T3.id });
  assert.deepStrictEqual([r.task.state, r.localTest.notOnWorkingCopy], ['partial', ['Web/index.html']], JSON.stringify(r.task));
  assert(/svnwt_live_apply/.test(r.next) && /localTest\.how/.test(r.next), r.next);
  r = await callTool('svnwt_task_attach_screenshots', { task: T3.id, paths: [png], on: 'local', url });
  assert.deepStrictEqual([r.notOnWorkingCopy, r.withTasks], [['Web/index.html'], [`#${T1.no}`, `#${T2.no}`]], JSON.stringify(r));
  assert(/notOnWorkingCopy/.test(r.next));
  assert.deepStrictEqual(s.listArtifacts(T3.id)[0].missing, ['Web/index.html']);
  ok('a task without a file another task has: localTest and the run name the file');

  // 8a) files in the way, another task's: no test request, svnwt_live_apply moves them (the user is asked in the window)
  const prepared = (T) => !!s.resolveTask(T.id).task.prepared;
  assert.strictEqual(prepared(T1), true, 'T1 is whole on the working copy: 커밋 준비됨');
  r = await callTool('svnwt_test_request', { task: T3.id });
  assert.deepStrictEqual([r.status, r.requested, r.id, r.notOnWorkingCopy], ['partial', false, undefined, [{ file: 'Web/index.html', heldBy: `#${T1.no}` }]], JSON.stringify(r));
  assert(/svnwt_live_apply/.test(r.next) && /Do NOT call svnwt_test_wait/.test(r.next), r.next);
  assert.deepStrictEqual((await callTool('svnwt_test_queue', { scope: scope.id })).requests.filter((x) => ['queued', 'asking', 'applied'].includes(x.status)), [], 'no request was made');
  let p = callTool('svnwt_live_apply', { task: T3.id });
  let q = await question();
  assert.strictEqual(q.message, `에이전트가 #${T3.no} "third" 작업을 로컬에 반영하려고 합니다. #${T1.no} 작업과 겹치는 파일 1개를 이 작업으로 반영합니다 (index.html). 반영할까요?`);
  assert(/Shop v4/.test(R(f('index.html'))), 'nothing moved before the answer');
  answer(q, '예');
  r = await p;
  assert.deepStrictEqual([r.ok, r.state, r.tookOut.map((x) => [x.no, x.files]), r.setAside], [true, 'live', [[T1.no, ['Web/index.html']]], []], JSON.stringify(r));
  assert(/not 커밋 준비됨/.test(r.next) && /localTest\.how/.test(r.next), r.next);
  assert.deepStrictEqual([/^http:/.test(r.localTest.site), r.localTest.notOnWorkingCopy, r.localTest.testDir], [true, undefined, localTest.testDir(s.resolveScope(scope.id), T3)], JSON.stringify(r.localTest));
  assert(/Shop three/.test(await get(url)), 'the site shows this task now');
  // the task that gave the file up: it waits for it, and is not 커밋 준비됨 any more
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.deepStrictEqual([r.task.state, r.task.notOnWorkingCopy, prepared(T1), prepared(T3)], ['partial', [{ file: 'Web/index.html', heldBy: `#${T3.no}` }], false, true], JSON.stringify(r.task));
  r = await callTool('svnwt_task_attach_screenshots', { task: T3.id, paths: [png], on: 'local', url, status: 'passed' });
  assert.deepStrictEqual([r.testedOn, r.notOnWorkingCopy], ['local', undefined], JSON.stringify(r));
  ok('files another task has: svnwt_test_request makes no request, svnwt_live_apply asks in the window and moves them; the site shows the task, the other task waits and is not 커밋 준비됨');

  // 8b) files in the way, the user's own local change: asked every time (also when the agent says the user asked, also
  // with 항상), the user's version goes to the 보관본 list
  W(f('site.css'), 'body { color: red }\r\n');
  W(tw(T3, 'site.css'), 'body { color: blue }\r\n');
  await until('the task waits for the file the user changed', () => { const x = live.taskState(T3.id); return x && x.waiting['Web/site.css'] === 'local'; });
  r = await callTool('svnwt_live_state', { task: T3.id });
  assert.deepStrictEqual([r.task.state, r.task.notOnWorkingCopy], ['partial', [{ file: 'Web/site.css', heldBy: 'local' }]], JSON.stringify(r.task));
  assert(/svnwt_live_apply/.test(r.next) && /보관본/.test(r.next) && !/svnwt_test_request/.test(r.next), r.next);
  settings['localApply.agentRequests'] = 'always';
  p = callTool('svnwt_live_apply', { task: T3.id, userAsked: true });
  q = await question();
  assert.strictEqual(q.message, `에이전트가 #${T3.no} "third" 작업을 로컬에 반영하려고 합니다. 내 로컬 변경과 겹치는 파일 1개를 이 작업으로 반영합니다 (site.css). 내 변경은 보관본에 둡니다. 반영할까요?`);
  assert.deepStrictEqual(q.buttons, ['예', '아니요']);
  assert.strictEqual(R(f('site.css')), 'body { color: red }\r\n', 'the user\'s change is there until the answer');
  answer(q, '아니요');
  r = await p;
  assert.deepStrictEqual([r.ok, r.state, r.localFiles], [false, 'rejected', ['Web/site.css']], JSON.stringify(r));
  assert.strictEqual(R(f('site.css')), 'body { color: red }\r\n');
  const savedBefore = s.listSaved(scope.id).length;
  p = callTool('svnwt_live_apply', { task: T3.id });
  q = await question();
  answer(q, '예');
  r = await p;
  settings['localApply.agentRequests'] = 'ask';
  assert.deepStrictEqual([r.ok, r.state, r.setAside, r.tookOut], [true, 'live', ['Web/site.css'], []], JSON.stringify(r));
  assert(/보관본/.test(r.next), r.next);
  assert.strictEqual(R(f('site.css')), 'body { color: blue }\r\n');
  assert(/color: blue/.test(await get(url + 'site.css')));
  assert.strictEqual(s.listSaved(scope.id).length, savedBefore + 1, 'the user\'s version is in the 보관본 list');
  assert(bar.some((m) => /내 변경은 보관본에 있습니다/.test(m)), JSON.stringify(bar));
  assert.strictEqual((await callTool('svnwt_live_state', { task: T3.id })).task.state, 'live');
  ok('files the user changed locally: svnwt_live_apply asks in the window every time; on yes the task is whole there and the user\'s version is in the 보관본 list');

  // 8c) the task leaves (archived): the other task has its file again and is 커밋 준비됨, the user's change is back
  const d3 = localTest.testDir(s.resolveScope(scope.id), T3);
  W(path.join(d3, 'edge', 'Local State'), '{}');
  await s.removeTask(T3.id, { force: true });
  assert(!fs.existsSync(d3) && s.listArtifacts(T3.id).length === 2, 'archived: the test folder goes, the runs stay');
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.deepStrictEqual([r.task.state, prepared(T1)], ['live', true], JSON.stringify(r.task));
  assert(/Shop v4/.test(R(f('index.html'))));
  assert.strictEqual(R(f('site.css')), 'body { color: red }\r\n', 'the user\'s local change came back');
  assert.strictEqual(s.listSaved(scope.id).length, savedBefore, 'and its copy left the 보관본 list');
  svn('revert', f('site.css'));
  ok('when that task is archived the other task gets its file back (커밋 준비됨 again) and the user\'s local change returns');

  // 9) the build: what changed on the working copy since svnwt last built it
  await callTool('svnwt_local_build_set', { scope: scope.id, command: 'echo built' });
  r = await callTool('svnwt_local_build_run', { scope: scope.id });
  assert(r.ok, JSON.stringify(r));
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.deepStrictEqual([r.localTest.build.last.ok, r.localTest.build.changedSinceBuild], [true, []], JSON.stringify(r.localTest.build));
  await sleep(20);
  W(tw(T1, 'Api.cs'), 'class Api { int v = 3; }\r\n');
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.deepStrictEqual(r.localTest.build.changedSinceBuild, [{ file: 'Web/Api.cs', task: `#${T1.no}` }]);
  fs.copyFileSync(png, path.join(r.localTest.testDir, 'api.png'));
  await callTool('svnwt_task_attach_screenshots', { task: T1.id, on: 'local', url });
  assert.strictEqual(s.listArtifacts(T1.id)[2].build.ok, true);
  ok('localTest.build: the last build and the files written to the working copy since (svnwt_local_build_run)');

  // 10) a Playwright run inside the worktree, as before: test-results is taken, the run says where it ran
  const TR = path.join(T2.workPath, 'e2e', 'test-results', 'title-chromium');
  fs.mkdirSync(TR, { recursive: true });
  fs.copyFileSync(png, path.join(TR, 'test-finished-1.png'));
  W(path.join(T2.workPath, 'e2e', 'test-results', '.last-run.json'), JSON.stringify({ status: 'passed', failedTests: [] }));
  r = await callTool('svnwt_task_attach_screenshots', { task: T2.id });
  assert.deepStrictEqual([r.status, r.testedOn, r.url, r.withTasks], ['passed', 'worktree', undefined, undefined], JSON.stringify(r));
  // the background agent's call (src/agent/tools.js): no `on`
  r = await s.attachArtifacts(T2.id, { paths: [png], title: 'x' });
  assert.strictEqual(r.testedOn, undefined);
  assert(s.listArtifacts(T2.id)[1].state && !s.listArtifacts(T2.id)[1].on);
  ok('a Playwright run in the worktree is attached as before (on = worktree); a caller that says nothing records no place');

  // 11) runs of 0.5.32 and before (no content, only the commit) are told by the commit, as they were
  const af = path.join(scope.home, 'tasks', `${T2.id}.artifacts.json`);
  const old = JSON.parse(R(af)).map(({ state, uncommitted, on, ...x }) => x); // eslint-disable-line no-unused-vars
  fs.writeFileSync(af, JSON.stringify(old));
  await sleep(20);
  assert.deepStrictEqual(await stale(T2), [false, false]);
  await callTool('svnwt_task_commit', { task: T2.id, message: 'two' });
  assert.deepStrictEqual(await stale(T2), [true, true]);
  assert.strictEqual(localTest.isStale({ state: 'a', uncommitted: true, commit: 'c1' }, { tip: 'c2', state: null }), null, 'tested with uncommitted edits, worktree gone: unknown');
  assert.strictEqual(localTest.isStale({ state: 'a', commit: 'c1' }, { tip: 'c1', state: null }), false);
  ok('runs kept by an older version are compared by their commit');

  // 12) the window reads the task's content without git while nothing changed in the worktree
  reads.watched(T1.id, true);
  const sc = s.resolveScope(scope.id);
  const a1 = await localTest.stateOf(s, sc, s.resolveTask(T1.id).task);
  started.length = 0;
  const a2 = await localTest.stateOf(s, sc, s.resolveTask(T1.id).task);
  assert.deepStrictEqual([a1 === a2, started], [true, []], 'no process for an unchanged worktree');
  W(tw(T1, 'Api.cs'), 'class Api { int v = 4; }\r\n');
  reads.touched(T1.id);
  assert.notStrictEqual(await localTest.stateOf(s, sc, s.resolveTask(T1.id).task), a1);
  reads.watched(T1.id, false);
  ok('the content of a task is read with no process while its worktree is unchanged');

  // 13) 자동 반영 off: the request is made as before
  await live.setEnabled(false);
  r = await callTool('svnwt_live_state', { task: T1.id });
  assert.deepStrictEqual([r.task.state, r.localTest], ['off', undefined]);
  r = await callTool('svnwt_test_request', { task: T1.id });
  assert(r.id && r.status === 'queued' && /svnwt_test_wait/.test(r.next), JSON.stringify(r));
  await callTool('svnwt_test_release', { id: r.id, result: 'cancelled' });
  await live.setEnabled(true);
  ok('with 자동 반영 off svnwt_test_request queues the request as before');

  // 14) the review screen: "(이전 커밋 기준)" on a run only when the task's content is not what was tested
  {
    const Module = require('module');
    const load = Module._load;
    const any = () => new Proxy(function () {}, { get: (t, k) => (k === 'prototype' ? t.prototype : k === Symbol.toPrimitive ? () => '' : any()), apply: () => any(), construct: () => any() });
    const vscode = new Proxy({ Uri: { file: (f) => ({ fsPath: f, toString: () => 'file:///' + f }) }, TreeItem: class {} }, { get: (t, k) => (k in t ? t[k] : any()) });
    Module._load = function (req, ...rest) { return req === 'vscode' ? vscode : load.call(this, req, ...rest); };
    let ReviewPanel;
    try { ({ ReviewPanel } = require('../src/ext/review')); } finally { Module._load = load; }
    const panel = { panel: { webview: { asWebviewUri: (u) => u.toString() } } };
    const run = (o) => ({ id: 'r', at: 1, title: 't', status: 'passed', items: [], commit: 'aaa', ...o });
    const marked = (o, tip, state) => /이전 커밋 기준/.test(ReviewPanel.prototype.renderRuns.call(panel, [run(o)], tip, state));
    assert.deepStrictEqual([
      marked({}, 'bbb', null),              // a run of an older version, another commit since
      marked({ state: 's1' }, 'bbb', 's1'), // what was tested is what was committed
      marked({ state: 's1' }, 'bbb', 's2'), // changed and committed since
      marked({ state: 's1' }, 'aaa', 's1'), // same commit
    ], [true, false, true, false]);
  }
  ok('review screen: a run is marked as of an earlier commit only when the task was changed since the test');

  for (const x of subs) x.dispose(); // the window's timers (ui.tick started them)
  srv.close();
  if (srv.closeAllConnections) srv.closeAllConnections();
  console.log(`# all ${n} passed`);
  try { cp.execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
