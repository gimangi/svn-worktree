'use strict';
require('./hide-windows');
/**
 * 로컬 반영 only (fast, ~1 min): the cases that broke on a real working copy.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\local-apply.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-la-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);

async function main() {
  const t = await env.detect(true);
  const SVN = t.svn.path;
  const svn = (...a) => execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const app = path.join(wc, 'trunk', 'Web');
  W(path.join(app, 'Views', 'Home', 'Index.cshtml'), 'home\r\n');
  W(path.join(app, 'Web.config'), '<configuration/>\r\n');
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(path.join(wc, 'trunk'))).scope;
  const st = () => svn('status', path.join(wc, 'trunk')).split(/\r?\n/).filter(Boolean).sort();

  // the task adds a new view folder
  const T = await s.createTask(scope.id, { title: 'reports view' });
  W(path.join(T.workPath, 'Web', 'Views', 'Reports', 'Index.cshtml'), 'index (task)\r\n');
  W(path.join(T.workPath, 'Web', 'Views', 'Reports', 'List.cshtml'), 'list (task)\r\n');
  W(path.join(T.workPath, 'Web', 'Views', 'Home', 'Index.cshtml'), 'home (task)\r\n');
  await s.commitTask(T.id, 'reports view');

  // 1) the same folder is already in the working copy, unversioned, with the task's files and a file of the user's
  const rc = path.join(app, 'Views', 'Reports');
  W(path.join(rc, 'Index.cshtml'), 'index (old copy)\r\n');
  W(path.join(rc, 'List.cshtml'), 'list (old copy)\r\n');
  W(path.join(rc, 'Mine.txt'), 'user note\r\n');
  W(path.join(app, 'Web.config'), '<configuration debug="true"/>\r\n'); // a local edit of the user
  const before = st();
  const r = await s.localApply(T.id, { build: false });
  assert(r.ok, '로컬 반영 blocked: ' + JSON.stringify(r.blocked || r));
  assert.strictEqual(R(path.join(rc, 'Index.cshtml')), 'index (task)\r\n');
  assert.strictEqual(R(path.join(app, 'Views', 'Home', 'Index.cshtml')), 'home (task)\r\n');
  assert(!fs.existsSync(path.join(rc, 'Mine.txt')), 'other files of the folder set aside while applied');
  assert.strictEqual(R(path.join(app, 'Web.config')), '<configuration/>\r\n', 'user edit set aside');
  ok('task files inside an unversioned folder already in the working copy: 로컬 반영 works');
  const e = await s.endTest(T.id);
  assert(!e.errors.length && !e.kept.length, JSON.stringify(e));
  assert.deepStrictEqual(st(), before);
  assert.strictEqual(R(path.join(rc, 'Index.cshtml')), 'index (old copy)\r\n');
  assert.strictEqual(R(path.join(rc, 'Mine.txt')), 'user note\r\n');
  assert.strictEqual(R(path.join(app, 'Web.config')), '<configuration debug="true"/>\r\n');
  ok('되돌리기: the folder and its files, and the user edit, back exactly');

  // 2) 로컬 반영 → 커밋 준비 → 취소, same state
  assert((await s.localApply(T.id, { build: false })).ok);
  assert((await s.prepareFromLocal(T.id)).ok);
  await s.endCommit(T.id);
  assert.deepStrictEqual(st(), before);
  assert.strictEqual(R(path.join(rc, 'Mine.txt')), 'user note\r\n');
  ok('로컬 반영 → 커밋 준비 → 취소: everything back');

  // 2b) the user reverts the applied task in the working copy (TortoiseSVN): seen, and 되돌리기 leaves nothing of it
  assert((await s.localApply(T.id, { build: false })).ok);
  assert.deepStrictEqual(await s.testReverted(T.id), []);
  W(path.join(app, 'Views', 'Home', 'Index.cshtml'), 'home (edited while applied)\r\n');
  assert.deepStrictEqual(await s.testReverted(T.id), [], 'an edit is not a revert');
  svn('revert', '-R', path.join(wc, 'trunk'));
  assert.strictEqual(R(path.join(app, 'Views', 'Home', 'Index.cshtml')), 'home\r\n');
  assert.strictEqual(R(path.join(rc, 'Index.cshtml')), 'index (task)\r\n', 'svn revert leaves added files there, unversioned');
  assert.deepStrictEqual((await s.testReverted(T.id)).sort(), ['Web/Views/Home/Index.cshtml', 'Web/Views/Reports/Index.cshtml', 'Web/Views/Reports/List.cshtml']);
  const e2 = await s.endTest(T.id);
  assert(!e2.errors.length && !e2.kept.length && !e2.edited.length, JSON.stringify(e2));
  assert.deepStrictEqual(st(), before);
  assert.strictEqual(R(path.join(rc, 'Index.cshtml')), 'index (old copy)\r\n');
  assert.strictEqual(R(path.join(rc, 'Mine.txt')), 'user note\r\n');
  assert.strictEqual(R(path.join(app, 'Web.config')), '<configuration debug="true"/>\r\n');
  ok('로컬 반영 reverted by hand with svn revert: told apart from an edit, 되돌리기 puts everything back');

  // 3) build detection: fake MSBuild + the .sln above the scope
  W(path.join(wc, 'trunk', 'App.sln'), '');
  const fake = path.join(ROOT, 'msbuild.cmd');
  fs.writeFileSync(fake, '@echo fake msbuild %*\r\n@exit /b 0\r\n');
  process.env.SVNWT_MSBUILD = fake;
  const d = await s.detectLocalBuild(scope.id);
  assert(d.command && d.target === 'App.sln', JSON.stringify(d));
  // the folder walk is kept (it ran synchronously before every build and froze the extension host on big working copies)
  W(path.join(wc, 'trunk', 'Other.sln'), '');
  assert.deepStrictEqual((await s.detectLocalBuild(scope.id)).candidates, d.candidates, 'kept: no new walk before each build');
  s.setLocalBuild(scope.id, null);
  assert.strictEqual((await s.detectLocalBuild(scope.id)).candidates.length, 2, 'build command reset: searched again');
  fs.rmSync(path.join(wc, 'trunk', 'Other.sln'));
  s.setLocalBuild(scope.id, null);
  ok('build detection: the .sln walk is kept between builds, searched again after a reset or when a file is gone');
  const lb = await s.localApply(T.id);
  assert(lb.ok && lb.build && lb.build.ok && lb.build.tail.some((l) => /fake msbuild "?App\.sln/.test(l)), JSON.stringify(lb.build));
  await s.endTest(T.id);
  fs.rmSync(path.join(wc, 'trunk', 'App.sln'));
  s.setLocalBuild(scope.id, null);

  // 3b) several .sln deeper down (Sites\SiteA\SiteA.sln, Sites\SiteB\SiteB.sln): the ones with the changes, else all
  const sites = path.join(wc, 'trunk', 'Sites');
  W(path.join(sites, 'SiteA', 'SiteA.sln'), '');
  W(path.join(sites, 'SiteA', 'Inner', 'Inner.sln'), ''); // below a .sln: not a separate build
  W(path.join(sites, 'SiteB', 'SiteB.sln'), '');
  W(path.join(sites, 'SiteB', 'bin', 'Copy.sln'), '');
  const all = await s.detectLocalBuild(scope.id);
  assert.deepStrictEqual(all.candidates, [path.join('Sites', 'SiteA', 'SiteA.sln'), path.join('Sites', 'SiteB', 'SiteB.sln')], JSON.stringify(all));
  const one = await s.detectLocalBuild(scope.id, { files: ['Sites/SiteB/App_Code/X.cs'] });
  assert.deepStrictEqual(one.targets, [path.join('Sites', 'SiteB', 'SiteB.sln')], JSON.stringify(one));
  const both = await s.localApply(T.id); // the task's files are under Web\: no .sln holds them, so both
  assert(both.ok && both.build && both.build.ok, JSON.stringify(both.build));
  assert(both.build.tail.some((l) => /fake msbuild "?Sites\\SiteA\\SiteA\.sln/.test(l)) && both.build.tail.some((l) => /fake msbuild "?Sites\\SiteB\\SiteB\.sln/.test(l)), JSON.stringify(both.build.tail));
  await s.endTest(T.id);
  execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: sites }, stdio: 'ignore' });
  s.setLocalBuild(scope.id, null);
  ok('build: several .sln at any depth below the scope found; the ones holding the changes, else all, built in turn');

  // 3c) IIS (w3wp.exe) holding the site's DLLs: app_offline.htm while MSBuild retries, the build goes through
  const iis = require('../src/core/iisUnlock');
  const proj = path.join(app, 'Web.csproj');
  const TARGETS = 'C:\\Program Files\\Microsoft Visual Studio\\18\\Professional\\MSBuild\\Current\\Bin\\Microsoft.Common.CurrentVersion.targets(4807,5)';
  const en = iis.parseLock(`${TARGETS}: warning MSB3026: Could not copy "obj\\Debug\\Web.dll" to "bin\\Web.dll". Beginning retry 1 in 1000ms. The process cannot access the file '${app}\\bin\\Web.dll' because it is being used by another process. The file is locked by: "IIS Worker Process (4321), Microsoft Visual Studio 2026 (77)" [${proj}]`, 'C:\\');
  assert.deepStrictEqual(en, { dest: path.join(app, 'bin', 'Web.dll'), project: proj, lockers: [{ name: 'IIS Worker Process', pid: 4321 }, { name: 'Microsoft Visual Studio 2026', pid: 77 }] });
  const ko = iis.parseLock(`  ${TARGETS}: error MSB3027: "obj\\Debug\\Web.dll"을(를) "bin\\Debug\\net8.0\\Web.dll"(으)로 복사할 수 없습니다. 재시도 횟수 10을(를) 초과했습니다. 실패했습니다. 파일이 "w3wp.exe (1234)"에 의해 잠겨 있습니다. [${proj}]`, 'C:\\');
  assert.deepStrictEqual(ko && [ko.dest, ko.lockers[0].name], [path.join(app, 'bin', 'Debug', 'net8.0', 'Web.dll'), 'w3wp.exe']);
  const old = iis.parseLock(`${TARGETS}: error MSB3021: Unable to copy file "obj\\Debug\\Web.dll" to "bin\\Web.dll". The process cannot access the file 'bin\\Web.dll' because it is being used by another process. [${proj}]`, 'C:\\');
  assert(old && old.dest === path.join(app, 'bin', 'Web.dll') && !old.lockers.length, JSON.stringify(old));
  assert.strictEqual(iis.parseLock(`${TARGETS}: error CS1002: ; expected [${proj}]`, 'C:\\'), null);
  ok('IIS lock: MSB3021 / MSB3026 / MSB3027 lines (English, Korean, without a locker) give the locked file and who holds it');

  const fakeJs = path.join(ROOT, 'fake-locked-build.js');
  const runs = path.join(ROOT, 'fake-runs.log');
  fs.writeFileSync(fakeJs, `
const fs = require('fs'); const path = require('path');
const [mode, proj, rel, site] = process.argv.slice(2);
const off = () => fs.existsSync(path.join(site, 'app_offline.htm'));
fs.appendFileSync(${JSON.stringify(runs)}, mode + ' offline=' + off() + '\\n');
const T = ${JSON.stringify(TARGETS)};
const who = mode === 'vs' ? 'Microsoft Visual Studio 2026 (999999)' : 'IIS Worker Process (999999)';
const msg = (kind, code) => T + ': ' + kind + ' ' + code + ': Could not copy "obj\\\\Debug\\\\Web.dll" to "' + rel + '". The file is locked by: "' + who + '" [' + proj + ']';
if (off()) { console.log('copied'); process.exit(0); }
if (mode !== 'retry') { console.log(msg('error', 'MSB3027')); process.exit(1); }
console.log(msg('warning', 'MSB3026'));
const t0 = Date.now();
const iv = setInterval(() => {
  if (off()) { clearInterval(iv); console.log('copied after retry'); process.exit(0); }
  if (Date.now() - t0 > 8000) { clearInterval(iv); console.log(msg('error', 'MSB3027')); process.exit(1); }
}, 100);
`);
  const fakeBuild = async (mode, rel = 'bin\\Web.dll', site = app) => {
    fs.rmSync(runs, { force: true });
    s.setLocalBuild(scope.id, `"${process.execPath}" "${fakeJs}" ${mode} "${proj}" ${rel} "${site}"`);
    const b = await s.runLocalBuild(scope.id);
    return { b, runs: fs.existsSync(runs) ? R(runs).trim().split('\n') : [] };
  };
  const forget = () => { const sc = s.resolveScope(scope.id); delete sc.localBuildOffline; s._saveScope(sc); };
  const offFile = path.join(app, 'app_offline.htm');
  const leftRecords = () => fs.readdirSync(s.resolveScope(scope.id).home).filter((x) => /^app-offline-/.test(x));

  let fb = await fakeBuild('retry');
  assert(fb.b.ok && fb.runs.length === 1, JSON.stringify(fb));
  assert(fb.b.tail.some((l) => /IIS 사이트를 빌드 동안 내림/.test(l)) && fb.b.tail.includes('copied after retry'), JSON.stringify(fb.b.tail));
  assert.deepStrictEqual(fb.b.iisOffline, [app]);
  assert(!fs.existsSync(offFile) && !leftRecords().length, 'site back up after the build');
  assert.deepStrictEqual(s.resolveScope(scope.id).localBuildOffline, [app], 'the site folder is remembered');
  ok('IIS lock while MSBuild retries: the site goes down (app_offline.htm), the same build goes through, the site is back up');

  fb = await fakeBuild('fail');
  assert(fb.b.ok && fb.runs.length === 1 && fb.runs[0] === 'fail offline=true', JSON.stringify(fb));
  assert(!fs.existsSync(offFile));
  ok('IIS lock next time: the remembered site goes down before the build, no retry needed');

  forget();
  fb = await fakeBuild('fail');
  assert(fb.b.ok && fb.runs.join('|') === 'fail offline=false|fail offline=true', JSON.stringify(fb));
  assert(fb.b.tail.some((l) => /다시 빌드합니다/.test(l)), JSON.stringify(fb.b.tail));
  assert(!fs.existsSync(offFile));
  ok('IIS lock that failed the build anyway: built once more after the site went down');

  forget();
  const core = path.join(app, 'bin', 'Debug', 'net8.0');
  W(path.join(core, 'web.config'), '<configuration/>\r\n');
  fb = await fakeBuild('retry', 'bin\\Debug\\net8.0\\Web.dll', core);
  assert(fb.b.ok, JSON.stringify(fb));
  assert.deepStrictEqual(fb.b.iisOffline, [core, app], 'ASP.NET Core: IIS pointed at the output folder');
  assert(!fs.existsSync(path.join(core, 'app_offline.htm')) && !fs.existsSync(offFile));
  ok('ASP.NET Core with IIS pointed at bin\\Debug\\net8.0: that folder (its web.config) goes down too');

  forget();
  fb = await fakeBuild('vs');
  assert(!fb.b.ok && fb.runs.length === 1 && !fb.b.iisOffline.length && !fs.existsSync(offFile), JSON.stringify(fb));
  ok('locked by something else (Visual Studio): no site taken down, no second build');

  forget();
  W(offFile, 'user maintenance page');
  fb = await fakeBuild('fail');
  assert(fb.b.ok && R(offFile) === 'user maintenance page', 'the user\'s own app_offline.htm is left as it is');
  fs.rmSync(offFile);
  W(offFile, `<!-- ${iis.MARK} -->`);
  fs.writeFileSync(path.join(s.resolveScope(scope.id).home, 'app-offline-999999-x.json'), JSON.stringify({ pid: 999999, files: [offFile] }));
  assert.deepStrictEqual(s.clearAppOffline(scope.id), [offFile]);
  assert(!fs.existsSync(offFile) && !leftRecords().length);
  ok('app_offline.htm of a build whose process is gone is removed; the user\'s own one is never touched');
  forget();
  s.setLocalBuild(scope.id, null);
  delete process.env.SVNWT_MSBUILD;
  process.env.SVNWT_MSBUILD = path.join(ROOT, 'none.exe');
  const nb = await s.localApply(T.id);
  assert(nb.ok && nb.build && !nb.build.ok && nb.build.missing, JSON.stringify(nb.build));
  await s.endTest(T.id);
  ok('build: MSBuild + .sln found without asking; nothing found -> applied, build.missing (agent can take over)');

  // 4) git commit of hand edits in the worktree: only the picked files, the rest stays uncommitted
  W(path.join(T.workPath, 'Web', 'Views', 'Home', 'Index.cshtml'), 'home (edited by hand)\r\n');
  W(path.join(T.workPath, 'Web', 'Views', 'Reports', 'New.cshtml'), 'new\r\n');
  fs.rmSync(path.join(T.workPath, 'Web', 'Views', 'Reports', 'List.cshtml'));
  const dirty0 = (await s.taskInfo(T.id, { checkSvn: false })).worktree.dirty.map((d) => d.path).sort();
  assert.deepStrictEqual(dirty0, ['Web/Views/Home/Index.cshtml', 'Web/Views/Reports/List.cshtml', 'Web/Views/Reports/New.cshtml'], JSON.stringify(dirty0));
  const c1 = await s.commitTask(T.id, 'hand edit', { paths: ['Web/Views/Reports/New.cshtml', 'Web/Views/Reports/List.cshtml'] });
  assert(c1.committed, JSON.stringify(c1));
  const dirty1 = (await s.taskInfo(T.id, { checkSvn: false })).worktree.dirty.map((d) => d.path);
  assert.deepStrictEqual(dirty1, ['Web/Views/Home/Index.cshtml'], JSON.stringify(dirty1));
  const shown = execFileSync((t.git && t.git.path) || 'git', ['show', '--name-status', '--format=%s', c1.sha], { cwd: T.workPath, encoding: 'utf8' });
  assert(/hand edit/.test(shown) && /A\tWeb\/Views\/Reports\/New\.cshtml/.test(shown) && /D\tWeb\/Views\/Reports\/List\.cshtml/.test(shown) && !/Home/.test(shown), shown);
  const c2 = await s.commitTask(T.id, 'rest');
  assert(c2.committed && !(await s.taskInfo(T.id, { checkSvn: false })).worktree.dirty.length);
  ok('git 커밋 of hand edits: picked files only (add / delete), then the rest');

  // 5) the project's instruction files (above the scope too) reach the agents, filtered by the changed files
  const gh = path.join(wc, '.github', 'instructions');
  W(path.join(gh, 'csharp.instructions.md'), "---\napplyTo: '**/*.cs'\ndescription: 'C# style'\n---\nC#: use var.\n");
  W(path.join(gh, 'views.md'), "---\napplyTo: \"trunk/Web/Views/**\"\n---\nViews: no inline script.\n");
  W(path.join(gh, 'review-only.instructions.md'), "---\nexcludeAgent: \"coding-agent\"\n---\nOnly for code review.\n");
  W(path.join(wc, 'trunk', 'AGENTS.md'), 'Build with MSBuild before you finish.\n');
  const texts = (l) => l.map((i) => i.text).sort();
  assert.deepStrictEqual(texts(s.projectInstructions(scope.id)), ['Build with MSBuild before you finish.', 'C#: use var.', 'Views: no inline script.'], JSON.stringify(s.projectInstructions(scope.id)));
  assert.deepStrictEqual(texts(s.projectInstructions(scope.id, { files: ['Web/Views/Home/Index.cshtml'] })), ['Build with MSBuild before you finish.', 'Views: no inline script.']);
  assert.deepStrictEqual(texts(s.projectInstructions(scope.id, { files: ['Web/App_Code/A.cs'] })), ['Build with MSBuild before you finish.', 'C#: use var.']);
  const { TOOLS } = require('../src/mcp/tools');
  const tool = (name, a) => TOOLS.find((x) => x.name === name).handler(s, a, { workspaceFolders: [wc] });
  const rg = await tool('svnwt_task_review_get', { task: T.id });
  assert.deepStrictEqual(texts(rg.projectInstructions), ['Build with MSBuild before you finish.', 'Views: no inline script.'], JSON.stringify(rg.projectInstructions));
  // review: every rule, applicable instruction and checklist item has to be checked, or the review is refused
  const ins = rg.mustCheck.filter((m) => m.kind === 'instruction');
  assert.deepStrictEqual(ins.map((m) => m.ref), ['I1', 'I2'], JSON.stringify(rg.mustCheck));
  assert(rg.mustCheck.some((m) => m.kind === 'checklist') && /mustCheck/.test(rg.howToReview));
  const allOk = rg.mustCheck.map((m) => ({ ref: m.ref, result: 'ok', note: 'checked' }));
  const refused = async (a, re) => {
    let err = null;
    try { await tool('svnwt_task_review_submit', Object.assign({ task: T.id, verdict: 'comment', summary: 'x' }, a)); } catch (e) { err = e; }
    assert(err && re.test(err.message), err ? err.message : 'not refused');
  };
  await refused({ checks: allOk.filter((c) => c.ref !== 'I2') }, /no entry for I2/);
  await refused({ checks: allOk.map((c) => (c.ref === 'I1' ? { ref: 'I1', result: 'ok', note: ' ' } : c)) }, /empty for I1/);
  await refused({ verdict: 'approve', checks: allOk.map((c) => (c.ref === 'I1' ? { ref: 'i1', result: 'violation', note: 'Index.cshtml:3 inline script' } : c)) }, /request_changes/);
  await refused({ verdict: 'approve', checks: allOk, comments: [{ file: 'a.cs', severity: 'major', body: 'x' }] }, /request_changes/);
  const rv = await tool('svnwt_task_review_submit', { task: T.id, verdict: 'request_changes', summary: 'inline script', checks: allOk.map((c) => (c.ref === 'I2' ? { ref: 'i2', result: 'violation', note: 'Index.cshtml:3' } : c)) });
  assert.strictEqual(rv.checks.length, rg.mustCheck.length);
  const i2 = rv.checks.find((c) => c.ref === 'I2');
  assert(i2.result === 'violation' && i2.kind === 'instruction' && i2.item === ins[1].text, JSON.stringify(i2));
  const stat = await tool('svnwt_status', { path: path.join(wc, 'trunk', 'Web') });
  assert(stat.projectInstructions.length === 1 && stat.projectInstructions[0].files.length === 3 && /ALL/.test(stat.mustFollow), JSON.stringify(stat.projectInstructions));
  const { systemPrompt } = require('../src/agent/runner');
  const sp = systemPrompt(scope, T, [{ text: '주석은 한국어로' }], s.projectInstructions(scope.id));
  assert(/MUST follow/.test(sp) && /주석은 한국어로/.test(sp) && /C#: use var\./.test(sp) && /applies to: \*\*\/\*\.cs; paths relative to \.\./.test(sp), sp);
  ok('project instruction files (.github/instructions above the scope, AGENTS.md) go to the MCP results and the built-in agent, by applyTo');

  // 5a) an agent sent to an existing task never calls svnwt_status: the rules come with task_info, are checked on
  //     commit, and the task is not marked ready before the agent says it went through them
  {
    const rule = s.addRule('주석은 한국어로 쓴다', { by: 'user' }).rule;
    const ti = await tool('svnwt_task_info', { task: T.id });
    assert(ti.rules.includes(rule.text) && /ALL/.test(ti.mustFollow) && ti.projectInstructions.length === 3 && ti.task.id === T.id, JSON.stringify(ti).slice(0, 600));
    assert.strictEqual(Object.keys(ti)[0], 'mustFollow', 'the rules come first in the result');
    // the scope is a folder of the working copy: where the files outside it are (not next to the worktree)
    assert(/NOT next to the worktree/.test(ti.outsideFiles) && ti.outsideFiles.includes(path.dirname(scope.svnPath)) && /Read only/.test(ti.outsideFiles), String(ti.outsideFiles));
    const idx = path.join(T.workPath, 'Web', 'Views', 'Home', 'Index.cshtml');
    W(idx, R(idx) + '<!-- follow-up -->\r\n');
    const tc = await tool('svnwt_task_commit', { task: T.id, message: 'follow-up' });
    const names = (l) => l.map((i) => path.basename(i.file)).sort();
    assert(tc.committed && tc.check.rules.includes(rule.text) && /fix it/.test(tc.check.todo), JSON.stringify(tc));
    assert.deepStrictEqual(names(tc.check.instructions), ['AGENTS.md', 'views.md'], JSON.stringify(tc.check.instructions));
    assert(tc.check.instructions.every((i) => i.text === undefined), 'by name only: the text came with status / info');
    const none = await tool('svnwt_task_commit', { task: T.id, message: 'nothing' });
    assert(!none.committed && !none.check, JSON.stringify(none));
    const before = s.resolveTask(T.id).task.readyAt;
    const dry = await tool('svnwt_task_changelist', { task: T.id, dryRun: true });
    assert(dry.ready && dry.dryRun && dry.beforeReady.rules.includes(rule.text) && /rulesChecked=true/.test(dry.beforeReady.todo), JSON.stringify(dry));
    const gate = await tool('svnwt_task_changelist', { task: T.id });
    assert(gate.ready === false && gate.needs === 'rulesChecked' && gate.rules.includes(rule.text), JSON.stringify(gate));
    assert.deepStrictEqual(names(gate.instructions), ['AGENTS.md', 'views.md']);
    assert.strictEqual(s.resolveTask(T.id).task.readyAt, before, 'not marked ready without the check');
    const done = await tool('svnwt_task_changelist', { task: T.id, rulesChecked: true });
    assert(done.ready && !done.needs && s.resolveTask(T.id).task.readyAt && s.resolveTask(T.id).task.readyAt !== before, JSON.stringify(done));
    // the MCP server instructions carry the rules for a client that loads no instruction files
    const init = await require('../src/mcp/server').handle({ id: 1, method: 'initialize', params: {} });
    assert(init.instructions.includes(`- ${rule.text}`) && /svnwt_task_info/.test(init.instructions), init.instructions.slice(-400));
    s.removeRule(rule.id);
    const bare = await require('../src/mcp/server').handle({ id: 1, method: 'initialize', params: {} });
    assert(!/lasting rules \(follow every one/.test(bare.instructions));
    ok('rules reach an agent that continues a task: svnwt_task_info, check on commit, changelist waits for rulesChecked, MCP instructions');
  }

  // 5b) .github/instructions deeper down (several projects): found recursively, the first one by default, pickable
  const subA = path.join(wc, 'trunk', 'Sites', 'A', '.github', 'instructions');
  const subB = path.join(wc, 'trunk', 'Sites', 'B', '.github', 'instructions');
  W(path.join(subA, 'a.md'), 'A rules.\n');
  W(path.join(subB, 'b.md'), "---\napplyTo: '**/*.cs'\n---\nB: C# rules.\n");
  W(path.join(wc, 'trunk', 'node_modules', 'x', '.github', 'instructions', 'skip.md'), 'never\n');
  const dirsFound = s.findInstructionDirs(scope.id);
  assert.deepStrictEqual(dirsFound, [gh, subA, subB], JSON.stringify(dirsFound));
  assert.strictEqual(s.instructionsDir(scope.id).dir, gh);
  let r5 = s.setInstructionsDir(scope.id, subB);
  assert(r5.dir === subB && !r5.auto);
  assert.deepStrictEqual(texts(s.projectInstructions(scope.id)), ['B: C# rules.', 'Build with MSBuild before you finish.']);
  assert.deepStrictEqual(texts(s.projectInstructions(scope.id, { files: ['Web/App_Code/X.cs'] })), ['B: C# rules.', 'Build with MSBuild before you finish.'], 'globs of a sub-project folder count from the scope for files outside it');
  assert.deepStrictEqual(texts(s.projectInstructions(scope.id, { files: ['Web/Views/Home/Index.cshtml'] })), ['Build with MSBuild before you finish.']);
  // the same text in several files (root AGENTS.md copied into the sub-project, one rule twice with other globs): sent once
  W(path.join(wc, 'trunk', 'Sites', 'B', 'AGENTS.md'), 'Build with MSBuild before you finish.\r\n\r\n');
  W(path.join(subB, 'b-copy.md'), "---\napplyTo: '**/*.cshtml'\n---\nB: C# rules.  \n");
  const dd = s.projectInstructions(scope.id);
  assert.deepStrictEqual(texts(dd), ['B: C# rules.', 'Build with MSBuild before you finish.'], JSON.stringify(dd));
  const bRule = dd.find((i) => i.text === 'B: C# rules.');
  assert(bRule.appliesTo === '**/*.cshtml, **/*.cs' && bRule.sameTextAlsoIn.length === 1 && /b\.md$/.test(bRule.sameTextAlsoIn[0]), JSON.stringify(bRule));
  assert(/Sites[\\/]B[\\/]AGENTS\.md$/.test(dd.find((i) => /MSBuild/.test(i.text)).sameTextAlsoIn[0]));
  assert.deepStrictEqual(texts(s.projectInstructions(scope.id, { files: ['Web/Views/Home/Index.cshtml'] })), ['B: C# rules.', 'Build with MSBuild before you finish.']);
  fs.rmSync(path.join(wc, 'trunk', 'Sites', 'B', 'AGENTS.md'));
  fs.rmSync(path.join(subB, 'b-copy.md'));
  r5 = s.setInstructionsDir(scope.id, '');
  assert(r5.none && !r5.dir && texts(s.projectInstructions(scope.id)).length === 1);
  r5 = s.setInstructionsDir(scope.id, null);
  assert(r5.auto && r5.dir === gh, JSON.stringify(r5));
  for (const p of [path.join(wc, '.github'), path.join(wc, 'trunk', 'Sites'), path.join(wc, 'trunk', 'node_modules')]) {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: p }, stdio: 'ignore' });
  }
  fs.rmSync(path.join(wc, 'trunk', 'AGENTS.md'));
  assert.strictEqual(s.instructionsDir(scope.id).dir, null, 'the remembered folder is gone: searched again');
  ok('.github/instructions found recursively under the working copy: first by default, another or none can be picked');

  // 6) committed to SVN, then 커밋 완료 취소 to add more: 로컬 반영 / 커밋 준비 must not block with "양쪽에서 새로 추가됨"
  //    (the working copy now has the task's first version as SVN files; svnwt's SVN base does not have them yet)
  const U = await s.createTask(scope.id, { title: 'audit page' });
  W(path.join(U.workPath, 'Web', 'Views', 'Audit', 'Index.cshtml'), 'audit v1\r\n');
  W(path.join(U.workPath, 'Web', 'Web.config'), '<configuration audit="1"/>\r\n');
  await s.commitTask(U.id, 'audit v1');
  assert((await s.localApply(U.id, { build: false })).ok);
  assert((await s.prepareFromLocal(U.id)).ok);
  const sc = await s.runSvnCommit(U.id);
  assert(sc.ok, sc.output);
  assert(await s.commitDone(U.id), 'commit detected');
  assert((await s.endCommit(U.id)).committed);
  await s.reopenTask(U.id);
  W(path.join(U.workPath, 'Web', 'Views', 'Audit', 'Index.cshtml'), 'audit v1\r\naudit v2\r\n');
  W(path.join(U.workPath, 'Web', 'Web.config'), '<configuration audit="1"/>\r\n<!-- v2 -->\r\n');
  await s.commitTask(U.id, 'audit v2');
  const audit = path.join(app, 'Views', 'Audit', 'Index.cshtml');
  const la = await s.localApply(U.id, { build: false });
  assert(la.ok, '로컬 반영 blocked: ' + JSON.stringify(la.blocked || la));
  assert.strictEqual(R(audit), 'audit v1\r\naudit v2\r\n');
  assert.strictEqual(R(path.join(app, 'Web.config')), '<configuration audit="1"/>\r\n<!-- v2 -->\r\n');
  const pf = await s.prepareFromLocal(U.id);
  assert(pf.ok, '커밋 준비 blocked: ' + JSON.stringify(pf.blocked || pf));
  const d6 = svn('diff', path.join(wc, 'trunk'));
  assert(/\+audit v2/.test(d6) && !/\+audit v1/.test(d6) && /\+<!-- v2 -->/.test(d6) && !/\+<configuration audit/.test(d6), d6);
  await s.endCommit(U.id);
  ok('SVN 커밋 → 커밋 완료 취소 → 추가 수정: 로컬 반영 / 커밋 준비가 이어서 고친 부분만 올림');

  // 7) a file held by IIS / Visual Studio (EBUSY) half way through the apply: what the apply already wrote goes too
  const V = await s.createTask(scope.id, { title: 'busy files' });
  W(path.join(V.workPath, 'Web', 'Views', 'Busy', 'A.cshtml'), 'a\r\n');
  W(path.join(V.workPath, 'Web', 'Views', 'Busy', 'C.cshtml'), 'c\r\n');
  W(path.join(V.workPath, 'Web', 'Views', 'Busy', 'Sub', 'B.cshtml'), 'b\r\n');
  W(path.join(V.workPath, 'Web', 'Views', 'Home', 'Index.cshtml'), 'home (busy task)\r\n');
  await s.commitTask(V.id, 'busy');
  const cfg = path.join(app, 'Web.config');
  W(cfg, R(cfg) + '<!-- mine -->\r\n'); // a local edit of the user, set aside and put back
  const cfg7 = R(cfg);
  const home7 = R(path.join(app, 'Views', 'Home', 'Index.cshtml'));
  const busy = path.join(app, 'Views', 'Busy');
  const before7 = st();
  const inBusyTask = (f) => typeof f === 'string' && /[\\/]Views[\\/](Busy|Home)[\\/]/i.test(f) && f.toLowerCase().startsWith(app.toLowerCase());
  const realWrite = fs.writeFileSync;
  let writes = 0;
  fs.writeFileSync = function (f, ...a) {
    // apply order: Busy/A, Busy/C, Busy/Sub/B (3rd: in a folder the apply just created), Home/Index
    if (inBusyTask(f) && ++writes === 3) { const e = new Error(`EBUSY: resource busy or locked, open '${f}'`); e.code = 'EBUSY'; throw e; }
    return realWrite.call(this, f, ...a);
  };
  let r7;
  try { r7 = await s.localApply(V.id, { build: false }); } finally { fs.writeFileSync = realWrite; }
  assert(!r7.ok && writes >= 3, JSON.stringify(r7));
  assert(r7.blocked.some((b) => b.path === 'Web/Views/Busy/Sub/B.cshtml' && /EBUSY/.test(b.reason)), 'explainBlocked gets the file and why: ' + JSON.stringify(r7.blocked));
  assert.deepStrictEqual(st(), before7, 'nothing of the half applied task left (no unversioned A/C, no folder)');
  assert(!fs.existsSync(busy), 'folders the apply created are gone');
  assert.strictEqual(R(cfg), cfg7);
  assert.strictEqual(R(path.join(app, 'Views', 'Home', 'Index.cshtml')), home7);
  assert.strictEqual(s.testState(scope.id), null);
  ok('EBUSY on the 3rd file of 로컬 반영: blocked names the file, every file/folder already written is taken back');

  // 7b) svn add fails: the files are written but never versioned, the rollback still removes them
  const { Svn } = require('../src/core/svn');
  const realTargets = Svn.prototype.withTargets;
  Svn.prototype.withTargets = async function (args, targets, opts) {
    if (args[0] === 'add' && targets.some(inBusyTask)) { Svn.prototype.withTargets = realTargets; throw new Error('svn: E200009: injected add failure'); }
    return realTargets.call(this, args, targets, opts);
  };
  let r7b;
  try { r7b = await s.localApply(V.id, { build: false }); } finally { Svn.prototype.withTargets = realTargets; }
  assert(!r7b.ok && r7b.blocked.length === 3 && r7b.blocked.every((b) => /svn add/.test(b.reason)), JSON.stringify(r7b));
  assert.deepStrictEqual(st(), before7);
  assert(!fs.existsSync(busy) && R(cfg) === cfg7 && R(path.join(app, 'Views', 'Home', 'Index.cshtml')) === home7);
  ok('svn add fails: blocked lists the files, the written but unversioned files are taken back');

  // 8) files the user creates inside a folder the task added, during 로컬 반영: they stay, the task's files go
  assert((await s.localApply(V.id, { build: false })).ok);
  W(path.join(busy, 'Sub', 'note.txt'), 'note written during the test\r\n');
  W(path.join(busy, 'Sub', 'Deeper', 'x.log'), 'x');
  const e8 = await s.endTest(V.id);
  assert(!e8.errors.length, JSON.stringify(e8));
  assert.strictEqual(R(path.join(busy, 'Sub', 'note.txt')), 'note written during the test\r\n');
  assert(fs.existsSync(path.join(busy, 'Sub', 'Deeper', 'x.log')));
  for (const f of ['A.cshtml', 'C.cshtml', path.join('Sub', 'B.cshtml')]) assert(!fs.existsSync(path.join(busy, f)), f);
  assert(e8.leftInDirs.includes('Web/Views/Busy/Sub/note.txt'), JSON.stringify(e8.leftInDirs));
  const st8 = st();
  assert(st8.some((l) => /^\?\s+.*[\\/]Views[\\/]Busy$/.test(l)), st8.join('\n'));
  assert.deepStrictEqual(st8.filter((l) => !/[\\/]Views[\\/]Busy$/.test(l)), before7);
  assert.strictEqual(R(cfg), cfg7);
  fs.rmSync(busy, { recursive: true, force: true });
  ok('되돌리기: a file the user made in a folder the task added stays (only the task files and empty folders go)');

  // 9) 로컬 반영 of an earlier commit, interrupted before it was recorded: what that commit added goes (not the tip's paths)
  const X = await s.createTask(scope.id, { title: 'earlier commit' });
  W(path.join(X.workPath, 'Web', 'Views', 'Old', 'Gone.cshtml'), 'only in the first commit\r\n');
  const x1 = (await s.commitTask(X.id, 'add Gone')).sha;
  fs.rmSync(path.join(X.workPath, 'Web', 'Views', 'Old'), { recursive: true });
  W(path.join(X.workPath, 'Web', 'Views', 'Home', 'Index.cshtml'), 'home (X)\r\n');
  await s.commitTask(X.id, 'drop Gone');
  assert((await s.localApply(X.id, { at: x1, build: false })).ok);
  assert(fs.existsSync(path.join(app, 'Views', 'Old', 'Gone.cshtml')));
  const sc9 = s.resolveScope(scope.id);
  const mk = s._commitMarker(sc9);
  mk.phase = 'stashing'; // as if VS Code stopped while writing: no revs / applied / written, the task not recorded as landed
  for (const k of ['revs', 'applied', 'written', 'landedHash']) delete mk[k];
  fs.writeFileSync(s._markerFile(sc9), JSON.stringify(mk));
  const xt = s.resolveTask(X.id).task;
  xt.landed = null;
  s._saveTask(sc9, xt);
  await s.endCommit(X.id);
  assert.deepStrictEqual(st(), before7);
  assert(!fs.existsSync(path.join(app, 'Views', 'Old')), 'the earlier commit\'s added file (and folder) taken back');
  ok('interrupted 로컬 반영 of an earlier commit: undone with that commit\'s paths');

  // 10) the whole 로컬 반영 runs under the scope lock: a land (another window / MCP) during its copy phase waits and is refused
  const Y = await s.createTask(scope.id, { title: 'lock check' });
  W(path.join(Y.workPath, 'Web', 'Views', 'Lock', 'L.cshtml'), 'l\r\n');
  await s.commitTask(Y.id, 'lock');
  const s2 = new Service();
  let lockHeld = null;
  let raced = null;
  s.onLog = (msg) => {
    if (raced || !/보관본 저장/.test(msg)) return;
    lockHeld = fs.existsSync(path.join(sc9.home, 'lock'));
    raced = s2.landTask(Y.id, {}).then(() => 'landed', (e) => e.message);
  };
  let la10;
  try { la10 = await s.localApply(V.id, { build: false }); } finally { s.onLog = null; }
  assert(la10.ok && raced, JSON.stringify(la10));
  const raceRes = await raced;
  assert.strictEqual(lockHeld, true, 'scope lock held during the copy phase');
  assert(/로컬\(SVN working copy\)에 반영돼 있습니다/.test(raceRes), raceRes);
  assert(!fs.existsSync(path.join(app, 'Views', 'Lock')) && s.resolveTask(Y.id).task.status === 'active');
  await s.endTest(V.id);
  assert.deepStrictEqual(st(), before7);
  ok('scope lock over the whole 로컬 반영: a land started during the copy phase waits, then sees it and refuses');

  // 11) a folder the user svn-added, with unversioned files in it (made after the add / not added): set aside without
  //     deleting those files, everything back afterwards
  const mine = path.join(app, 'Mine');
  W(path.join(mine, 'added.txt'), 'added by the user\r\n');
  svn('add', mine);
  W(path.join(mine, 'later.txt'), 'made after svn add\r\n');
  W(path.join(mine, 'Sub', 'deep.txt'), 'unversioned folder inside\r\n');
  const before11 = st();
  assert((await s.localApply(V.id, { build: false })).ok);
  assert(!fs.existsSync(path.join(mine, 'added.txt')), 'the svn-added file is set aside');
  assert.strictEqual(R(path.join(mine, 'later.txt')), 'made after svn add\r\n');
  assert.strictEqual(R(path.join(mine, 'Sub', 'deep.txt')), 'unversioned folder inside\r\n');
  const e11 = await s.endTest(V.id);
  assert(!e11.errors.length && !e11.kept.length, JSON.stringify(e11));
  assert.deepStrictEqual(st(), before11);
  assert.strictEqual(R(path.join(mine, 'added.txt')), 'added by the user\r\n');
  assert.strictEqual(R(path.join(mine, 'later.txt')), 'made after svn add\r\n');
  assert.strictEqual(R(path.join(mine, 'Sub', 'deep.txt')), 'unversioned folder inside\r\n');
  svn('revert', '--depth', 'infinity', mine);
  fs.rmSync(mine, { recursive: true, force: true });
  assert.deepStrictEqual(st(), before7);
  ok('unversioned files in a folder the user svn-added: not deleted by 로컬 반영, folder added again afterwards');

  // 12) 변경 버리기 / 남은 변경 버리기 started while a 로컬 반영 holds the scope lock: refused once they get the lock
  const scratch = path.join(app, 'scratch.txt');
  W(scratch, 'user scratch\r\n');
  const Z = await s.createTask(scope.id, { title: 'committed (fake)' });
  const zt = s.resolveTask(Z.id).task;
  zt.status = 'committed';
  s._saveTask(sc9, zt);
  let rDiscard = null;
  let rLeft = null;
  s.onLog = (msg) => {
    if (rDiscard || !/보관본 저장/.test(msg)) return;
    rDiscard = s2.discardScopeChanges(scope.id, ['Web/scratch.txt']).then(() => 'discarded', (er) => er.message);
    rLeft = s2.discardLeftovers(Z.id).then(() => 'discarded', (er) => er.message);
  };
  let la12;
  try { la12 = await s.localApply(V.id, { build: false }); } finally { s.onLog = null; }
  assert(la12.ok && rDiscard, JSON.stringify(la12));
  const d12 = await rDiscard;
  const l12 = await rLeft;
  assert(/로컬\(SVN working copy\)에 반영돼 있습니다/.test(d12), d12);
  assert(/로컬\(SVN working copy\)에 반영돼 있습니다/.test(l12), l12);
  assert.strictEqual(R(scratch), 'user scratch\r\n');
  await s.endTest(V.id);
  fs.rmSync(scratch);
  zt.status = 'active';
  s._saveTask(sc9, zt);
  assert.deepStrictEqual(st(), before7);
  ok('discard started during a 로컬 반영: waits for the lock, then sees it and refuses');

  // 13) 로컬 반영 with local changes left where they are (the list of what would be set aside, some of it checked)
  const local = path.join(app, 'Local');
  W(path.join(local, 'site.config'), 'local site settings\r\n');
  W(path.join(local, 'other.txt'), 'other local file\r\n');
  svn('add', local);
  svn('move', path.join(app, 'Views', 'Audit'), path.join(app, 'Views', 'Audit2'));
  const before13 = st();
  W(path.join(app, 'Views', 'Home', 'Index.cshtml'), home7 + 'local line\r\n'); // a file the task changes: cannot stay
  const p13 = await s.localApplyPlan(V.id);
  assert.deepStrictEqual(p13.choices.map((c) => c.path), ['Web/Local/other.txt', 'Web/Local/site.config', 'Web/Views/Audit2', 'Web/Web.config'], JSON.stringify(p13.choices));
  assert.strictEqual(p13.choices.find((c) => c.path === 'Web/Views/Audit2').movedFrom, 'Web/Views/Audit', JSON.stringify(p13.choices));
  assert.strictEqual(p13.always, 1, JSON.stringify(p13));
  W(path.join(app, 'Views', 'Home', 'Index.cshtml'), home7);
  const keep13 = ['Web/Local/site.config', 'Web/Views/Audit2', 'Web/Web.config', 'Web/Views/Home/Index.cshtml', 'Web/not-changed.txt'];
  const r13 = await s.localApply(V.id, { build: false, keep: keep13 });
  assert(r13.ok, JSON.stringify(r13.blocked || r13));
  assert.deepStrictEqual(r13.left, ['Web/Local', 'Web/Local/site.config', 'Web/Views/Audit', 'Web/Views/Audit2', 'Web/Web.config'], JSON.stringify(r13.left));
  assert.strictEqual(r13.setAside, 1, JSON.stringify(r13));
  assert.strictEqual(R(cfg), cfg7, 'the kept edit is still there');
  assert.strictEqual(R(path.join(local, 'site.config')), 'local site settings\r\n');
  assert(!fs.existsSync(path.join(local, 'other.txt')), 'the one not checked is set aside');
  assert(fs.existsSync(path.join(app, 'Views', 'Audit2', 'Index.cshtml')) && !fs.existsSync(path.join(app, 'Views', 'Audit')), 'the kept move is untouched');
  assert.strictEqual(R(path.join(app, 'Views', 'Home', 'Index.cshtml')), 'home (busy task)\r\n');
  assert.strictEqual(R(path.join(busy, 'A.cshtml')), 'a\r\n');
  const during13 = st();
  for (const l of before13.filter((x) => !/other\.txt$/.test(x))) assert(during13.includes(l), `kept as it was: ${l}\n${during13.join('\n')}`);
  const e13 = await s.endTest(V.id);
  assert(!e13.errors.length && !e13.kept.length && e13.restored === 1, JSON.stringify(e13));
  assert.deepStrictEqual(st(), before13);
  assert.strictEqual(R(path.join(local, 'other.txt')), 'other local file\r\n');
  assert.strictEqual(R(cfg), cfg7);
  ok('로컬 반영 with kept changes: the checked ones (with the svn-added folder above, the other half of a move) stay, the rest is set aside and comes back');

  // 13b) the apply fails half way with kept changes: taken back, the kept ones untouched
  writes = 0;
  fs.writeFileSync = function (f, ...a) {
    if (inBusyTask(f) && ++writes === 3) { const e = new Error(`EBUSY: resource busy or locked, open '${f}'`); e.code = 'EBUSY'; throw e; }
    return realWrite.call(this, f, ...a);
  };
  let r13b;
  try { r13b = await s.localApply(V.id, { build: false, keep: keep13 }); } finally { fs.writeFileSync = realWrite; }
  assert(!r13b.ok, JSON.stringify(r13b));
  assert.deepStrictEqual(st(), before13);
  assert.strictEqual(R(cfg), cfg7);
  assert.strictEqual(R(path.join(local, 'other.txt')), 'other local file\r\n');
  ok('로컬 반영 with kept changes, blocked half way: everything as before');

  // 13c) 커밋 준비 on top: the kept changes are set aside too (the commit dialog holds the task alone), back on cancel
  svn('revert', '--depth', 'infinity', path.join(app, 'Views', 'Audit'), path.join(app, 'Views', 'Audit2'));
  fs.rmSync(path.join(app, 'Views', 'Audit2'), { recursive: true, force: true });
  const before13c = st();
  assert((await s.localApply(V.id, { build: false, keep: keep13 })).ok);
  assert.strictEqual(R(cfg), cfg7);
  const pf13 = await s.prepareFromLocal(V.id);
  assert(pf13.ok && pf13.setAside === 4, JSON.stringify(pf13)); // other.txt, Web.config, Local, Local/site.config
  assert.notStrictEqual(R(cfg), cfg7, 'set aside for the commit');
  assert(!fs.existsSync(path.join(local, 'site.config')));
  const during13c = st();
  assert(!during13c.some((l) => /Web\.config$|[\\/]Web[\\/]Local/.test(l)), during13c.join('\n'));
  const e13c = await s.endCommit(V.id);
  assert(!e13c.errors.length && !e13c.kept.length, JSON.stringify(e13c));
  assert.deepStrictEqual(st(), before13c);
  assert.strictEqual(R(cfg), cfg7);
  assert.strictEqual(R(path.join(local, 'site.config')), 'local site settings\r\n');
  assert.strictEqual(R(path.join(local, 'other.txt')), 'other local file\r\n');
  ok('로컬 반영 with kept changes → 커밋 준비 → 취소: the kept ones set aside for the commit, everything back');

  // 13d) the choice is remembered per scope
  assert.deepStrictEqual(s.setLocalKeep(scope.id, ['Web/Web.config', 'Web/Web.config', 'Web/Local/site.config']), ['Web/Local/site.config', 'Web/Web.config']);
  assert.deepStrictEqual((await s.localApplyPlan(V.id)).remembered, ['Web/Local/site.config', 'Web/Web.config']);
  s.setLocalKeep(scope.id, []);
  assert.deepStrictEqual((await s.localApplyPlan(V.id)).remembered, []);
  ok('what stayed is remembered per scope');

  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
