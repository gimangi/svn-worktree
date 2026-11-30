'use strict';
require('./hide-windows');
/**
 * What task commits leave out (git info/exclude from svn ignores + build outputs SVN users leave unversioned).
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\ignores.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-ign-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const { Service } = require('../src/core/service');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);

// Visual Studio's Web Site project entry (TargetPath is relative to the .sln folder)
const site = (name, dir, target) => [
  `Project("{E24C65DC-7377-472B-9ABA-BC803B73C61A}") = "${name}", "${dir}\\", "{11111111-2222-3333-4444-555555555555}"`,
  '\tProjectSection(WebsiteProperties) = preProject',
  '\t\tTargetFrameworkMoniker = ".NETFramework,Version%3Dv4.8"',
  `\t\tDebug.AspNetCompiler.VirtualPath = "/localhost_600665"`,
  `\t\tDebug.AspNetCompiler.PhysicalPath = "${dir}\\"`,
  `\t\tDebug.AspNetCompiler.TargetPath = "${target}"`,
  `\t\tRelease.AspNetCompiler.TargetPath = "${target}"`,
  '\tEndProjectSection',
  'EndProject',
].join('\r\n');

async function main() {
  const t = await env.detect(true);
  const SVN = t.svn.path;
  const svn = (...a) => execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const trunk = path.join(wc, 'trunk');
  W(path.join(trunk, 'Web', 'Default.aspx'), '<%@ Page %>\r\n');
  W(path.join(trunk, 'Web', 'App_Code', 'Util.cs'), 'class Util {}\r\n');
  // default target, one changed to another folder, and targets that must not be excluded
  W(path.join(trunk, 'Site.sln'), '\uFEFF' + [
    site('Web', 'Web', 'PrecompiledWeb\\localhost_600665\\'),
    site('Web2', 'Web', 'Out\\Pre\\'),
    site('Web3', 'Web', '.\\'), // the .sln folder: everything
    site('Web4', 'Web', 'Web\\'), // a source folder
    site('Web5', 'Web', '..\\..\\Elsewhere\\'), // outside the scope
    site('Web6', 'Web', 'C:\\Sites\\Pre\\'),
  ].join('\r\n') + '\r\n');
  W(path.join(trunk, 'Sub', 'Inner.sln'), site('Inner', 'InnerWeb', 'Built[1]\\'));
  svn('add', trunk);
  svn('commit', '-m', 'init', wc);
  svn('update', wc);

  const s = new Service();
  const scope = (await s.initScope(trunk)).scope;
  const T = await s.createTask(scope.id, { title: 'precompiled outputs' });
  const wt = T.workPath;
  // what building Site.sln / Inner.sln in the worktree leaves behind
  W(path.join(wt, 'PrecompiledWeb', 'localhost_600665', 'bin', 'App_Web_x.dll'), 'MZ');
  W(path.join(wt, 'PrecompiledWeb', 'localhost_600665', 'Default.aspx'), 'compiled');
  W(path.join(wt, 'Out', 'Pre', 'Default.aspx'), 'compiled');
  W(path.join(wt, 'Sub', 'Built[1]', 'Default.aspx'), 'compiled');
  // real changes, also in folders an unsafe TargetPath points at
  W(path.join(wt, 'Web', 'New.aspx'), '<%@ Page %>\r\n');
  W(path.join(wt, 'Notes.txt'), 'note\r\n');
  W(path.join(wt, 'Sub', 'BuiltX', 'keep.txt'), 'not the [1] folder\r\n');

  const c = await s.commitTask(T.id, 'task change');
  assert(c.committed, JSON.stringify(c));
  const files = (await s.taskInfo(T.id)).files.map((f) => `${f.status}:${f.path}`).sort();
  assert.deepStrictEqual(files, ['A:Notes.txt', 'A:Sub/BuiltX/keep.txt', 'A:Web/New.aspx'], JSON.stringify(files));
  const exclude = fs.readFileSync(path.join(scope.gitDir, 'info', 'exclude'), 'utf8');
  assert(/^PrecompiledWeb\/$/m.test(exclude) && /^\/Out\/Pre\/$/m.test(exclude) && /^\/Sub\/Built\\\[1\\\]\/$/m.test(exclude), exclude);
  assert(!/^\/Web\/$|^\/\/?$|Elsewhere|Sites/m.test(exclude), exclude);
  ok('PrecompiledWeb/ and the .sln AspNetCompiler.TargetPath folders left out of task commits; unsafe targets skipped');

  console.log(`# all ${n} passed`);
  try { execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Remove-Item -LiteralPath $env:T -Recurse -Force'], { env: { ...process.env, T: ROOT }, stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

main().catch((e) => { console.error('FAILED:', e && e.stack); console.error('# root', ROOT); process.exit(1); });
