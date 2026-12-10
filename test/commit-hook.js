'use strict';
require('./hide-windows');
/**
 * The rules reach an agent that never asks for them: the first commit of a task shows them.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\commit-hook.js
 *
 *  - a plain `git commit` in a task worktree (an agent without any svnwt tool) stops once and prints the rules and
 *    the project instructions; the second one goes through
 *  - svnwt's own commits are never stopped
 *  - svnwt_task_commit holds the first commit the same way, with the same mark; a task whose rules a tool result
 *    already carried (svnwt_task_create, svnwt_task_info) is not held
 *  - nothing to follow: nothing stops; a rule added later is in what the next first commit prints
 *  - a scope made by an older version gets the hook without a step by hand; a hook of someone else is left alone
 *  - the tool results and the Copilot home block carry the short workflow (the MCP server instructions do not reach a
 *    Copilot session)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-hook-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
delete process.env.SVNWT_GIT;
const { Service } = require('../src/core/service');
const commitHook = require('../src/core/commitHook');
const env = require('../src/core/env');

const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);

async function main() {
  const t = await env.detect(true);
  assert(t.git && t.svn, 'git/svn required');
  const SVN = t.svn.path;
  const svn = (...a) => execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  // what an agent's shell does: git as it is, none of svnwt's environment
  const agentGit = (cwd, ...a) => {
    const r = spawnSync(t.git.path, ['-c', 'user.name=agent', '-c', 'user.email=agent@example.invalid', ...a], { cwd, encoding: 'utf8', windowsHide: true });
    return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  };
  const count = (wt) => Number(agentGit(wt, 'rev-list', '--count', 'HEAD').out.trim());

  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const app = path.join(wc, 'trunk', 'app');
  W(path.join(app, 'main.cpp'), 'int main() { return 0; }\r\n');
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'init', wc);
  svn('update', wc);

  const s = new Service();
  const scope = (await s.initScope(app)).scope;
  const hook = commitHook.hookFile(scope.gitDir);
  const msg = commitHook.messageFile(scope.gitDir);
  const { TOOLS } = require('../src/mcp/tools');
  const tool = (name, a) => TOOLS.find((x) => x.name === name).handler(s, a, { workspaceFolders: [wc], client: 'vscode' });
  const edit = (task, text) => fs.appendFileSync(path.join(task.workPath, 'main.cpp'), `// ${text}\r\n`);

  // ---------------------------------------------------------------- nothing to follow: nothing stops
  const A = await s.createTask(scope.id, { title: 'no rules yet' });
  assert(fs.readFileSync(hook, 'utf8').includes(commitHook.MARK) && !/\r/.test(fs.readFileSync(hook, 'utf8')), 'the hook is there with the first task, LF only');
  assert(!fs.existsSync(msg), 'no rules, no instructions: no message');
  edit(A, 'a1');
  let r = agentGit(A.workPath, 'commit', '-am', 'a1');
  assert.strictEqual(r.code, 0, r.out);
  edit(A, 'a2');
  const a2 = await tool('svnwt_task_commit', { task: A.id, message: 'a2' });
  assert(a2.committed && !a2.needs, JSON.stringify(a2));
  assert(!s.rulesShown(A.id), 'nothing was shown, so a rule added later still is');
  ok('no rules and no project instructions: a first commit is not stopped (git, svnwt_task_commit)');

  // ---------------------------------------------------------------- a plain git commit stops once
  const rule = s.addRule('주석은 한국어로 쓴다', { by: 'user' }).rule;
  W(path.join(app, 'AGENTS.md'), 'Use const int for value parameters.\n');
  const B = await s.createTask(scope.id, { title: 'agent without svnwt tools' });
  let text = fs.readFileSync(msg, 'utf8');
  assert(text.includes(`- ${rule.text}`) && text.includes('Use const int for value parameters.') && /AGENTS\.md/.test(text) && text.includes(msg), text);
  assert(/Never run svn commit/.test(text) && /Do not build, run tests/.test(text), 'the worktree part of the workflow');
  edit(B, 'b1');
  const before = count(B.workPath);
  r = agentGit(B.workPath, 'commit', '-am', 'b1');
  assert(r.code !== 0 && r.out.includes('[svnwt] Commit stopped once') && r.out.includes(rule.text) && r.out.includes('Use const int'), r.out);
  assert.strictEqual(count(B.workPath), before, 'no commit was made');
  assert(s.rulesShown(B.id));
  r = agentGit(B.workPath, 'commit', '-am', 'b1');
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(count(B.workPath), before + 1);
  edit(B, 'b2');
  r = agentGit(B.workPath, 'commit', '-am', 'b2');
  assert.strictEqual(r.code, 0, 'once per task: ' + r.out);
  // the task that had nothing to follow when it started: its next commit shows the rule added since
  edit(A, 'a3');
  r = agentGit(A.workPath, 'commit', '-am', 'a3');
  assert(r.code !== 0 && r.out.includes(rule.text), r.out);
  assert.strictEqual(agentGit(A.workPath, 'commit', '-am', 'a3').code, 0);
  ok('git commit in a task worktree: stopped once with the rules and project instructions, then it goes through');

  // ---------------------------------------------------------------- svnwt's own commits pass
  const C = await s.createTask(scope.id, { title: 'committed by svnwt' });
  edit(C, 'c1');
  const c1 = await s.commitTask(C.id, 'c1');
  assert(c1.committed && !s.rulesShown(C.id), JSON.stringify(c1));
  ok('a commit svnwt makes itself (review edits, 빌드 산출물 제외 …) is not stopped and shows nothing');

  // ---------------------------------------------------------------- svnwt_task_commit holds the first commit
  edit(C, 'c2');
  const head = count(C.workPath);
  const held = await tool('svnwt_task_commit', { task: C.id, message: 'c2' });
  assert(held.committed === false && held.needs === 'rules' && held.rules.includes(rule.text) && /NOT committed/.test(held.message), JSON.stringify(held).slice(0, 500));
  assert(held.projectInstructions.some((i) => /AGENTS\.md$/.test(i.file) && /const int/.test(i.text)) && /ALL/.test(held.mustFollow) && /NEVER run svn commit/.test(held.workflow), JSON.stringify(held).slice(0, 900));
  assert.strictEqual(count(C.workPath), head, 'held: no commit');
  const c2 = await tool('svnwt_task_commit', { task: C.id, message: 'c2' });
  assert(c2.committed && c2.check.rules.includes(rule.text), JSON.stringify(c2));
  edit(C, 'c3');
  assert.strictEqual(agentGit(C.workPath, 'commit', '-am', 'c3').code, 0, 'the same mark: git is not stopped after the tool showed the rules');
  ok('svnwt_task_commit on a task whose agent was never given the rules: first call returns them, second commits');

  // ---------------------------------------------------------------- rules already given by a tool result: no hold
  const st = await tool('svnwt_status', { path: app });
  assert(/Edit files ONLY inside the task's workPath/.test(st.workflow) && /Do NOT build, run tests/.test(st.workflow) && st.workflow.length < 1500, String(st.workflow));
  const D = await tool('svnwt_task_create', { scope: scope.id, title: 'made by the agent' });
  assert(D.rules.includes(rule.text) && /NEVER run svn commit/.test(D.workflow), JSON.stringify(D).slice(0, 400));
  edit(D, 'd1');
  const d1 = await tool('svnwt_task_commit', { task: D.id, message: 'd1' });
  assert(d1.committed && d1.check, JSON.stringify(d1));
  edit(D, 'd2');
  assert.strictEqual(agentGit(D.workPath, 'commit', '-am', 'd2').code, 0);
  const E = await s.createTask(scope.id, { title: 'continued with task_info' });
  const info = await tool('svnwt_task_info', { task: E.id });
  assert(info.rules.includes(rule.text) && /svnwt_task_changelist/.test(info.workflow));
  edit(E, 'e1');
  assert((await tool('svnwt_task_commit', { task: E.id, message: 'e1' })).committed);
  // svnwt_status asked from inside a worktree is that task's agent; asked for the scope folder it marks no task
  const G = await s.createTask(scope.id, { title: 'status from the worktree' });
  await tool('svnwt_status', { path: app });
  assert(!s.rulesShown(G.id));
  const stG = await tool('svnwt_status', { path: path.join(G.workPath, 'main.cpp') });
  assert(stG.rules.includes(rule.text) && s.rulesShown(G.id));
  edit(G, 'g1');
  assert((await tool('svnwt_task_commit', { task: G.id, message: 'g1' })).committed);
  ok('svnwt_status / svnwt_task_create / svnwt_task_info carry the short workflow; a task they gave the rules for is not held');

  // ---------------------------------------------------------------- what is printed follows the rules
  const r2 = s.addRule('SQL 은 대문자로 쓴다', { by: 'copilot' }).rule;
  assert(fs.readFileSync(msg, 'utf8').includes(`- ${r2.text}`));
  s.updateRule(r2.id, 'SQL 키워드는 대문자로 쓴다');
  assert(fs.readFileSync(msg, 'utf8').includes('- SQL 키워드는 대문자로 쓴다') && !fs.readFileSync(msg, 'utf8').includes(`- ${r2.text}\n`));
  s.removeRule(r2.id);
  assert(!fs.readFileSync(msg, 'utf8').includes('SQL'));
  ok('adding, rewriting and removing a rule rewrites what the stopped commit prints');

  // ---------------------------------------------------------------- a scope of an older version
  fs.rmSync(hook);
  fs.rmSync(msg);
  const F = await s.createTask(scope.id, { title: 'made before the upgrade' });
  fs.rmSync(hook); // as an older version left it: a task, no hook, no message
  fs.rmSync(msg);
  const s2 = new Service();
  const tool2 = (name, a) => TOOLS.find((x) => x.name === name).handler(s2, a, { workspaceFolders: [wc], client: 'vscode' });
  assert.deepStrictEqual(s2.syncCommitRules().map((x) => [x.scope, x.hook, x.message]), [[scope.id, true, true]], 'what the extension runs a moment after activation');
  assert(!s2.syncCommitRules()[0].hook && !s2.syncCommitRules()[0].message, 'unchanged: nothing written');
  fs.rmSync(hook);
  fs.rmSync(msg);
  await tool2('svnwt_status', { path: app }); // no extension (Visual Studio): the tool an agent starts with
  assert(fs.existsSync(hook) && fs.existsSync(msg));
  edit(F, 'f1');
  r = agentGit(F.workPath, 'commit', '-am', 'f1');
  assert(r.code !== 0 && r.out.includes(rule.text), r.out);
  // a pre-commit hook that is not svnwt's stays
  fs.writeFileSync(hook, '#!/bin/sh\nexit 0\n');
  const kept = new Service().syncCommitRules()[0];
  assert(kept.foreign && !kept.hook && fs.readFileSync(hook, 'utf8') === '#!/bin/sh\nexit 0\n', JSON.stringify(kept));
  fs.rmSync(hook);
  ok('a scope made by an older version gets the hook from a fresh Service (no step by hand); another pre-commit hook is left alone');

  // ---------------------------------------------------------------- Copilot home block: workflow, also with no rules
  {
    const ch = require('../src/core/copilotHome');
    process.env.COPILOT_HOME = path.join(ROOT, 'copilot-home');
    try {
      const f = ch.file();
      // what 0.5.13 – 0.5.16 wrote: the rules only
      const old = ['내 지침', '', '<!-- svnwt:rules:start (SVN Worktree 확장이 관리하는 구간입니다. 직접 고치지 말고 VS Code 사이드바의 "규칙" 에서 관리하세요.) -->',
        '# 사용자가 정한 작업 규칙', '', '- 주석은 한국어로 쓴다', '<!-- svnwt:rules:end -->', ''].join('\n');
      W(f, old);
      assert(ch.sync().changed);
      let txt = fs.readFileSync(f, 'utf8');
      assert(txt.startsWith('내 지침\n') && txt.match(/svnwt:rules:start/g).length === 1 && txt.includes(`- ${rule.text}`), txt);
      assert(/svnwt_status/.test(txt) && /NEVER run svn commit/.test(txt) && /Do NOT build, run tests/.test(txt), txt);
      assert(txt.indexOf('NEVER run svn commit') < txt.indexOf(`- ${rule.text}`) && !ch.sync().changed);
      assert(ch.sync({ list: [] }).changed);
      txt = fs.readFileSync(f, 'utf8');
      assert(/NEVER run svn commit/.test(txt) && !txt.includes('사용자가 정한 작업 규칙') && txt.match(/svnwt:rules:start/g).length === 1, txt);
      assert(ch.sync({ enabled: false }).changed);
      assert.strictEqual(fs.readFileSync(f, 'utf8'), '내 지침\n');
    } finally { delete process.env.COPILOT_HOME; }
    ok('Copilot home block: the short workflow with or without rules, an older block is rewritten in place, off removes it');
  }

  console.log(`\n${n} checks passed`);
}

main().then(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) { /* in use */ } }, (e) => { console.error(e); console.error('left for inspection: ' + ROOT); process.exit(1); });
