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

  // 3) build detection: fake MSBuild + the .sln above the scope
  W(path.join(wc, 'trunk', 'App.sln'), '');
  const fake = path.join(ROOT, 'msbuild.cmd');
  fs.writeFileSync(fake, '@echo fake msbuild %*\r\n@exit /b 0\r\n');
  process.env.SVNWT_MSBUILD = fake;
  const d = s.detectLocalBuild(scope.id);
  assert(d.command && d.target === 'App.sln', JSON.stringify(d));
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
  const all = s.detectLocalBuild(scope.id);
  assert.deepStrictEqual(all.candidates, [path.join('Sites', 'SiteA', 'SiteA.sln'), path.join('Sites', 'SiteB', 'SiteB.sln')], JSON.stringify(all));
  const one = s.detectLocalBuild(scope.id, { files: ['Sites/SiteB/App_Code/X.cs'] });
  assert.deepStrictEqual(one.targets, [path.join('Sites', 'SiteB', 'SiteB.sln')], JSON.stringify(one));
  const both = await s.localApply(T.id); // the task's files are under Web\: no .sln holds them, so both
  assert(both.ok && both.build && both.build.ok, JSON.stringify(both.build));
  assert(both.build.tail.some((l) => /fake msbuild "?Sites\\SiteA\\SiteA\.sln/.test(l)) && both.build.tail.some((l) => /fake msbuild "?Sites\\SiteB\\SiteB\.sln/.test(l)), JSON.stringify(both.build.tail));
  await s.endTest(T.id);
  execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: sites }, stdio: 'ignore' });
  s.setLocalBuild(scope.id, null);
  ok('build: several .sln at any depth below the scope found; the ones holding the changes, else all, built in turn');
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
  assert(/projectInstructions/.test(rg.checklist[0]), rg.checklist[0]);
  const stat = await tool('svnwt_status', { path: path.join(wc, 'trunk', 'Web') });
  assert(stat.projectInstructions.length === 1 && stat.projectInstructions[0].files.length === 3 && /ALL/.test(stat.mustFollow), JSON.stringify(stat.projectInstructions));
  const { systemPrompt } = require('../src/agent/runner');
  const sp = systemPrompt(scope, T, [{ text: '주석은 한국어로' }], s.projectInstructions(scope.id));
  assert(/MUST follow/.test(sp) && /주석은 한국어로/.test(sp) && /C#: use var\./.test(sp) && /applies to: \*\*\/\*\.cs; paths relative to \.\./.test(sp), sp);
  ok('project instruction files (.github/instructions above the scope, AGENTS.md) go to the MCP results and the built-in agent, by applyTo');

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

  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
