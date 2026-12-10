'use strict';
require('./hide-windows');
/**
 * Visual Studio next to VS Code (src/core/visualStudio.js, src/mcp/vsTools.js, src/ext/visualStudio.js), without a
 * Visual Studio: devenv.exe is a recorder, %USERPROFILE%\.mcp.json a file in the test folder.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\visual-studio.js
 * Requires svn.exe + svnadmin.exe and git.exe (a real file:// repository, as test\e2e.js).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-vs-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
delete process.env.SVNWT_CLIENT;
delete process.env.SVNWT_MCP_JSON;
process.env.SVNWT_VS_SETTLE_MS = '0';
const DEVENV = path.join(ROOT, 'devenv.exe');
fs.writeFileSync(DEVENV, '');
process.env.SVNWT_DEVENV = DEVENV;

const vs = require('../src/core/visualStudio');
const { Service } = require('../src/core/service');
const env = require('../src/core/env');
const { createVisualStudio } = require('../src/ext/visualStudio');

// devenv.exe is never started: what would have been started is kept here
const launched = [];
let exits = true; // false: a devenv that stays (it became the IDE itself)
vs._impl.spawn = (exe, args, opts) => {
  launched.push({ exe, args, opts });
  const child = new EventEmitter();
  child.unref = () => {};
  if (exits) setImmediate(() => child.emit('exit', 0));
  return child;
};

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);
const W = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (p) => fs.readFileSync(p, 'utf8');
const J = (p) => JSON.parse(R(p));

async function coreTests() {
  // ---------------------------------------------------------------- .mcp.json
  assert.strictEqual(vs.mcpFile(), null, 'a test home keeps out of the real user profile');
  assert.deepStrictEqual(vs.registerMcp(vs.mcpEntry({ node: 'n', serverJs: 's' })), { file: null, changed: false, skipped: true });
  const file = path.join(ROOT, 'profile', '.mcp.json');
  process.env.SVNWT_MCP_JSON = file;
  const entry = vs.mcpEntry({ node: 'C:\\Code\\Code.exe', serverJs: 'C:\\svnwt\\server\\src\\mcp\\server.js', env: { SVNWT_SVN: 'C:\\svn.exe' } });
  assert.deepStrictEqual(entry, {
    type: 'stdio', command: 'C:\\Code\\Code.exe', args: ['C:\\svnwt\\server\\src\\mcp\\server.js'],
    env: { ELECTRON_RUN_AS_NODE: '1', SVNWT_CLIENT: 'visualstudio', SVNWT_SVN: 'C:\\svn.exe' },
  });
  assert.strictEqual(vs.mcpState(entry).state, 'none');
  assert.strictEqual(vs.registerMcp(entry).changed, true);
  assert.deepStrictEqual(J(file), { servers: { svnwt: entry } });
  assert.strictEqual(vs.mcpState(entry).state, 'same');
  assert.strictEqual(vs.registerMcp(entry).changed, false, 'nothing rewritten when it is the same');
  ok('.mcp.json: created with the svnwt entry (SVNWT_CLIENT=visualstudio), not rewritten when the same');

  // the user's other servers and settings stay; an entry of an older version (0.5.14: no SVNWT_CLIENT) is replaced
  const old = { type: 'stdio', command: 'C:\\Code\\Code.exe', args: ['C:\\svnwt\\server\\src\\mcp\\server.js'], env: { ELECTRON_RUN_AS_NODE: '1' } };
  W(file, '\uFEFF' + JSON.stringify({ inputs: [{ id: 'k', type: 'promptString' }], servers: { github: { type: 'http', url: 'https://example.invalid/mcp' }, svnwt: old } }));
  assert.strictEqual(vs.mcpState(entry).state, 'differs');
  assert.strictEqual(vs.registerMcp(entry).changed, true);
  assert.deepStrictEqual(J(file), { inputs: [{ id: 'k', type: 'promptString' }], servers: { github: { type: 'http', url: 'https://example.invalid/mcp' }, svnwt: entry } });
  ok('.mcp.json: other servers and inputs kept, an older svnwt entry replaced');

  // a file that is not JSON (comments, half written) is the user's: left as it is
  W(file, '{ // my servers\n  "servers": {}\n}');
  assert.strictEqual(vs.mcpState(entry).state, 'unreadable');
  const bad = vs.registerMcp(entry);
  assert(bad.error && !bad.changed, JSON.stringify(bad));
  assert.strictEqual(R(file), '{ // my servers\n  "servers": {}\n}');
  ok('.mcp.json: a file that does not parse is not overwritten');

  W(file, JSON.stringify({ servers: { svnwt: entry, other: { type: 'stdio', command: 'x' } } }));
  assert.strictEqual(vs.unregisterMcp().changed, true);
  assert.deepStrictEqual(J(file), { servers: { other: { type: 'stdio', command: 'x' } } });
  W(file, JSON.stringify({ servers: { svnwt: entry } }));
  vs.unregisterMcp();
  assert(!fs.existsSync(file), 'a file that held only svnwt is removed');
  ok('.mcp.json: unregister takes out only svnwt');

  // ---------------------------------------------------------------- solutions
  const d = path.join(ROOT, 'sln');
  W(path.join(d, 'top', 'scope', 'SiteA', 'SiteA.sln'), '');
  W(path.join(d, 'top', 'scope', 'SiteA', 'inner', 'Inner.sln'), '');
  W(path.join(d, 'top', 'scope', 'SiteB', 'src', 'SiteB.slnx'), '');
  W(path.join(d, 'top', 'scope', 'bin', 'Copy.sln'), '');
  W(path.join(d, 'top', 'Above.sln'), '');
  const rel = (list, base) => list.map((x) => path.relative(base, x).replace(/\\/g, '/')).sort();
  assert.deepStrictEqual(rel(await vs.solutions(path.join(d, 'top', 'scope')), path.join(d, 'top', 'scope')), ['SiteA/SiteA.sln', 'SiteB/src/SiteB.slnx']);
  W(path.join(d, 'top', 'lib', 'a.cs'), '');
  assert.deepStrictEqual(rel(await vs.solutions(path.join(d, 'top', 'lib'), path.join(d, 'top')), d), ['top/Above.sln'], 'none below: the folders above, up to the top');
  assert.deepStrictEqual(await vs.solutions(path.join(d, 'top', 'lib'), path.join(d, 'top', 'lib')), [], 'not above the top');
  ok('solutions: shallowest per branch (.sln / .slnx), build folders skipped, else the folders above');
}

async function extTests() {
  const file = path.join(ROOT, 'profile2', '.mcp.json');
  process.env.SVNWT_MCP_JSON = file;
  const asked = [];
  const logs = [];
  const shown = [];
  const ctxKeys = {};
  const ask = (message, ...buttons) => new Promise((resolve) => { asked.push({ message, buttons, answer: resolve }); });
  const vscode = {
    Uri: { file: (p) => ({ fsPath: p }) },
    window: { showInformationMessage: ask, showErrorMessage: ask, showTextDocument: (u) => { shown.push(u.fsPath); }, setStatusBarMessage: () => {}, showQuickPick: async (items) => items[1] },
    commands: { executeCommand: (c, k, v) => { if (c === 'setContext') ctxKeys[k] = v; } },
  };
  let scopes = [];
  let entry = vs.mcpEntry({ node: 'C:\\Code\\Code.exe', serverJs: 'C:\\svnwt\\server\\src\\mcp\\server.js' });
  const make = () => createVisualStudio({ vscode, log: (m) => logs.push(m), entry: () => entry, service: { listScopes: () => scopes }, pickTask: async () => { throw new Error('unused'); } });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  let v = make();
  assert.strictEqual(await v.offer(), null);
  assert.strictEqual(asked.length, 0, 'no scope yet: not asked');
  scopes = [{ id: 'app' }];
  const p = v.offer();
  await settle();
  assert.strictEqual(asked.length, 1);
  assert(/Visual Studio/.test(asked[0].message) && /\.mcp\.json/.test(asked[0].message), asked[0].message);
  assert.deepStrictEqual(asked[0].buttons, ['등록', '다시 묻지 않음']);
  assert(!fs.existsSync(file), 'nothing written before the answer');
  // a second window (its own instance) at the same moment does not ask again
  assert.strictEqual(await make().offer(), null);
  assert.strictEqual(asked.length, 1, 'one window asks');
  asked[0].answer('등록');
  await settle();
  assert.deepStrictEqual(J(file).servers.svnwt, entry);
  assert.strictEqual(asked.length, 2);
  assert(/다시 시작/.test(asked[1].message) && /도구 목록/.test(asked[1].message), asked[1].message);
  asked[1].answer('설정 파일 열기');
  await p;
  assert.deepStrictEqual(shown, [file]);
  ok('offer: asked once when Visual Studio is there and a scope exists, 등록 writes the entry and says what to do next');

  // registered: never asked again; a changed entry (new version's path, svn path setting) is rewritten silently
  asked.length = 0;
  assert.strictEqual(await v.offer(), null);
  entry = vs.mcpEntry({ node: 'C:\\Code\\Code.exe', serverJs: 'C:\\svnwt\\server\\src\\mcp\\server.js', env: { SVNWT_GIT: 'D:\\git.exe' } });
  const subs = [];
  v.start({ subscriptions: subs }, { delayMs: 5 });
  assert.deepStrictEqual(J(file).servers.svnwt, entry, 'rewritten at start');
  assert.strictEqual(ctxKeys['svnwt.visualStudio'], true);
  await settle();
  await settle();
  assert.strictEqual(asked.length, 0, 'silently');
  assert(logs.some((m) => /갱신/.test(m)), logs.join('\n'));
  subs.forEach((s) => s.dispose());
  ok('start: an existing entry follows the current paths without a question');

  // not registered and declined: left alone for good; refresh never adds an entry by itself
  fs.unlinkSync(file);
  fs.rmSync(path.join(process.env.SVNWT_HOME, 'visualstudio.json'), { force: true });
  v = make();
  assert.strictEqual(v.refresh().state, 'none');
  assert(!fs.existsSync(file), 'refresh does not register');
  const q = v.offer();
  await settle();
  asked[0].answer('다시 묻지 않음');
  assert.strictEqual(await q, null);
  asked.length = 0;
  assert.strictEqual(await make().offer(), null);
  assert.strictEqual(asked.length, 0);
  assert(!fs.existsSync(file));
  ok('offer: 다시 묻지 않음 is kept (shared by all windows), nothing is written');

  // unanswered: asked again after a week, not before
  fs.writeFileSync(path.join(process.env.SVNWT_HOME, 'visualstudio.json'), JSON.stringify({ offeredAt: Date.now() - 6 * 24 * 3600 * 1000 }));
  assert.strictEqual(await make().offer(), null);
  assert.strictEqual(asked.length, 0);
  fs.writeFileSync(path.join(process.env.SVNWT_HOME, 'visualstudio.json'), JSON.stringify({ offeredAt: Date.now() - 8 * 24 * 3600 * 1000 }));
  const again = make().offer();
  await settle();
  assert.strictEqual(asked.length, 1);
  asked[0].answer(undefined);
  assert.strictEqual(await again, null);
  ok('offer: left unanswered, it comes back after a week');

  // no Visual Studio: no question
  fs.rmSync(path.join(process.env.SVNWT_HOME, 'visualstudio.json'), { force: true });
  process.env.SVNWT_DEVENV = path.join(ROOT, 'nowhere', 'devenv.exe');
  asked.length = 0;
  assert.strictEqual(make().available(), false);
  assert.strictEqual(await make().offer(), null);
  assert.strictEqual(asked.length, 0);
  process.env.SVNWT_DEVENV = DEVENV;
  ok('offer: nothing asked on a PC without Visual Studio');
}

async function mcpTests() {
  const t = await env.detect(true);
  assert(t.git && t.svn, 'git/svn required');
  const SVN = t.svn.path;
  const svn = (...a) => execFileSync(SVN, ['--non-interactive', ...a], { encoding: 'utf8', windowsHide: true });
  const crlf = (s) => s.replace(/\r?\n/g, '\r\n');
  const repo = path.join(ROOT, 'repo');
  execFileSync(path.join(path.dirname(SVN), 'svnadmin.exe'), ['create', repo]);
  const wc = path.join(ROOT, 'wc');
  svn('checkout', 'file:///' + repo.replace(/\\/g, '/'), wc);
  const app = path.join(wc, 'trunk', 'app');
  W(path.join(app, 'App.sln'), crlf('Microsoft Visual Studio Solution File, Format Version 12.00\n'));
  W(path.join(app, 'Web', 'Default.aspx.cs'), crlf('class Default {\n  int a = 1;\n}\n'));
  W(path.join(app, 'Web', 'Old.cs'), crlf('class Old {}\n'));
  W(path.join(app, 'Web', 'Gone.cs'), crlf('class Gone {}\n'));
  W(path.join(app, 'Web', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  svn('add', path.join(wc, 'trunk'));
  svn('commit', '-m', 'initial', wc);
  svn('update', wc);
  const s = new Service();
  const scope = (await s.initScope(app)).scope;

  process.env.SVNWT_MCP_JSON = path.join(ROOT, 'profile3', '.mcp.json');
  const server = require('../src/mcp/server');
  let id = 0;
  const rpc = (method, params) => server.handle({ jsonrpc: '2.0', id: ++id, method, params });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    if (r.isError) throw new Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const names = async () => (await rpc('tools/list')).tools.map((x) => x.name);

  // ---------------------------------------------------------------- VS Code client: nothing changes
  let init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Visual Studio Code', version: '1.148.0' } });
  assert(!/Visual Studio \(the program you run in\)/.test(init.instructions));
  assert(!(await names()).some((n) => n === 'svnwt_task_open' || n === 'svnwt_task_show_changes'), 'Visual Studio tools are not listed for VS Code');
  let st = await call('svnwt_status', { path: app });
  assert(/Edit files ONLY inside the task's workPath/.test(st.workflow) && !/svnwt_task_open|Visual Studio \(the program/.test(st.workflow), 'the short workflow, without the Visual Studio part');
  const C = await call('svnwt_task_create', { scope: scope.id, title: 'from code', description: 'made in VS Code' });
  assert.strictEqual(s.resolveTask(C.id).task.client, 'vscode');
  assert(!/svnwt_task_open/.test(C.next), C.next);
  ok('MCP, VS Code client: same tools, the short workflow in the results, the task is marked client=vscode');

  // ---------------------------------------------------------------- Visual Studio client
  init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Visual Studio', version: '18.1' } });
  assert(/Visual Studio \(the program you run in\)/.test(init.instructions), 'the Visual Studio part of the workflow');
  const listed = await names();
  assert(listed.includes('svnwt_task_open') && listed.includes('svnwt_task_show_changes'), listed.join(','));
  st = await call('svnwt_status', { path: app });
  assert(/svnwt_task_open/.test(st.workflow) && /Edit files ONLY inside the task's `workPath`/.test(st.workflow), 'status carries the whole workflow');
  const A = await call('svnwt_task_create', { scope: scope.id, title: 'Fix default page', description: 'a = 2 in Default.aspx.cs, drop Gone, rename Old' });
  assert.strictEqual(s.resolveTask(A.id).task.client, 'visualstudio');
  assert(/svnwt_task_open/.test(A.next) && /V1/.test(A.workflow), A.next);
  const info0 = await call('svnwt_task_info', { task: A.id });
  assert(/V1\./.test(info0.workflow) && !/START|svnwt_scope_init/.test(info0.workflow), 'task info carries the Visual Studio part only');
  ok('MCP, Visual Studio client: workflow in instructions and tool results, two more tools, the task is marked client=visualstudio');

  // SVNWT_CLIENT of the .mcp.json entry wins over the name the client gives itself
  process.env.SVNWT_CLIENT = 'visualstudio';
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'GitHub Copilot', version: '1' } });
  assert((await names()).includes('svnwt_task_open'));
  delete process.env.SVNWT_CLIENT;
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Visual Studio', version: '18.1' } });
  ok('MCP: SVNWT_CLIENT of the registered entry decides, whatever the client calls itself');

  // ---------------------------------------------------------------- open the worktree in Visual Studio
  launched.length = 0;
  let o = await call('svnwt_task_open', { task: A.id });
  assert.strictEqual(o.opened, true);
  assert.strictEqual(o.kind, 'solution');
  assert.strictEqual(launched.length, 1);
  assert.strictEqual(launched[0].exe, DEVENV);
  assert.deepStrictEqual(launched[0].args, [path.join(A.workPath, 'App.sln')]);
  assert.strictEqual(launched[0].opts.detached, true);
  assert(new RegExp(`작업 #${A.no}`).test(o.next), o.next);
  ok('svnwt_task_open: the worktree\'s solution, in a devenv of its own');

  // several solutions: the agent gets the list and asks; with `solution` it opens that one. Outside the worktree: refused
  W(path.join(A.workPath, 'Tools', 'Tools.sln'), '');
  W(path.join(A.workPath, 'Web', 'Web.sln'), '');
  fs.unlinkSync(path.join(A.workPath, 'App.sln'));
  launched.length = 0;
  o = await call('svnwt_task_open', { task: A.id });
  assert.strictEqual(o.opened, false);
  assert.deepStrictEqual(o.candidates.slice().sort(), ['Tools\\Tools.sln', 'Web\\Web.sln']);
  assert.strictEqual(launched.length, 0);
  o = await call('svnwt_task_open', { task: A.id, solution: 'Tools\\Tools.sln' });
  assert.deepStrictEqual(launched[0].args, [path.join(A.workPath, 'Tools', 'Tools.sln')]);
  await assert.rejects(call('svnwt_task_open', { task: A.id, solution: path.join(app, 'App.sln') }), /worktree 안에 없는/);
  fs.unlinkSync(path.join(A.workPath, 'Tools', 'Tools.sln'));
  fs.unlinkSync(path.join(A.workPath, 'Web', 'Web.sln'));
  await s.git(scope).then((g) => g.raw(['checkout', '--', 'App.sln'], { cwd: A.workPath }));
  assert(fs.existsSync(path.join(A.workPath, 'App.sln')));
  ok('svnwt_task_open: several solutions are listed, not guessed; `solution` picks one inside the worktree only');

  // ---------------------------------------------------------------- the task's changes in the comparison view
  launched.length = 0;
  let sc = await call('svnwt_task_show_changes', { task: A.id });
  assert.deepStrictEqual(sc.opened, []);
  assert.strictEqual(launched.length, 0, 'no changes: nothing opened');

  const cs = path.join(A.workPath, 'Web', 'Default.aspx.cs');
  fs.writeFileSync(cs, R(cs).replace('int a = 1;', 'int a = 2;'));
  W(path.join(A.workPath, 'Web', 'New.cs'), crlf('class New {}\n'));
  fs.unlinkSync(path.join(A.workPath, 'Web', 'Gone.cs'));
  fs.renameSync(path.join(A.workPath, 'Web', 'Old.cs'), path.join(A.workPath, 'Web', 'Renamed.cs'));
  fs.writeFileSync(path.join(A.workPath, 'Web', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9, 9]));
  await call('svnwt_task_commit', { task: A.id, message: 'a = 2, New, no Gone, Old -> Renamed, logo' });
  fs.writeFileSync(cs, R(cs).replace('int a = 2;', 'int a = 3; // not committed yet'));

  sc = await call('svnwt_task_show_changes', { task: A.id });
  assert.deepStrictEqual(sc.opened.slice().sort(), ['Web/Default.aspx.cs', 'Web/Gone.cs', 'Web/New.cs', 'Web/Renamed.cs']);
  assert.deepStrictEqual(sc.binaryNotShown, ['Web/logo.png']);
  assert.strictEqual(launched.length, 4);
  const by = (name) => launched.find((l) => l.args[4].includes(name));
  for (const l of launched) { assert.strictEqual(l.exe, DEVENV); assert.strictEqual(l.args[0], '/Diff'); assert.strictEqual(l.args.length, 5); }
  const rev = scope.revision;
  // modified: the SVN base as a read-only file named like the original, the worktree file itself on the right
  const m = by('Default.aspx.cs');
  assert.strictEqual(path.basename(m.args[1]), 'Default.aspx.cs');
  assert.strictEqual(R(m.args[1]), crlf('class Default {\n  int a = 1;\n}\n'), 'left = base, bytes kept (CRLF)');
  assert.strictEqual(m.args[2], cs, 'right = the worktree file (uncommitted edits too)');
  assert.strictEqual(m.args[3], `r${rev} Web/Default.aspx.cs`);
  assert.strictEqual(m.args[4], `#${A.no} Web/Default.aspx.cs`);
  assert.throws(() => fs.writeFileSync(m.args[1], 'x'), /EPERM|EACCES/, 'the base side is read-only');
  assert(!m.args[1].toLowerCase().startsWith(A.workPath.toLowerCase()) && !m.args[1].toLowerCase().startsWith(wc.toLowerCase()), 'base copies are outside the worktree and the working copy');
  // added: empty on the left. deleted: empty on the right. renamed: the old name's content on the left
  const add = by('New.cs');
  assert.strictEqual(fs.statSync(add.args[1]).size, 0);
  assert.strictEqual(add.args[2], path.join(A.workPath, 'Web', 'New.cs'));
  assert(/\(추가\)$/.test(add.args[4]));
  const del = by('Gone.cs');
  assert.strictEqual(R(del.args[1]), crlf('class Gone {}\n'));
  assert.strictEqual(fs.statSync(del.args[2]).size, 0);
  assert(/\(삭제\)$/.test(del.args[4]));
  const ren = by('Renamed.cs');
  assert.strictEqual(R(ren.args[1]), crlf('class Old {}\n'));
  assert.strictEqual(ren.args[3], `r${rev} Web/Old.cs`);
  assert.strictEqual(ren.args[2], path.join(A.workPath, 'Web', 'Renamed.cs'));
  assert(!svn('status', wc).trim(), 'the SVN working copy is untouched');
  ok('svnwt_task_show_changes: devenv /Diff per changed file (base read-only ↔ worktree file), added / deleted / renamed, binary left out');

  // some files only; the rest is listed; a file the task did not change is refused
  launched.length = 0;
  sc = await call('svnwt_task_show_changes', { task: A.id, max: 1 });
  assert.strictEqual(sc.opened.length, 1);
  assert.strictEqual(sc.more.length, 3);
  assert.strictEqual(launched.length, 1);
  launched.length = 0;
  sc = await call('svnwt_task_show_changes', { task: String(A.no), files: ['web\\new.cs', 'Web/Nope.cs'] });
  assert.deepStrictEqual(sc.opened, ['Web/New.cs']);
  assert.deepStrictEqual(sc.notChangedByTask, ['Web/Nope.cs']);
  await assert.rejects(call('svnwt_task_show_changes', { task: A.id, files: ['App.sln'] }), /바꾼 파일이 아닙니다/);
  ok('svnwt_task_show_changes: `max` and `files` (any slash / case), unchanged files named');

  // a devenv that does not end (no Visual Studio was open: it is the IDE now) does not hang the tool
  exits = false;
  process.env.SVNWT_VS_WAIT_MS = '30';
  delete require.cache[require.resolve('../src/mcp/vsTools')];
  const fresh = require('../src/mcp/vsTools').TOOLS.find((x) => x.name === 'svnwt_task_show_changes');
  launched.length = 0;
  const t0 = Date.now();
  const r2 = await fresh.handler(s, { task: A.id });
  assert.strictEqual(r2.opened.length, 4);
  assert(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
  exits = true;
  ok('svnwt_task_show_changes: goes on when devenv stays running');

  // no Visual Studio on this PC: an error that says so, nothing written
  process.env.SVNWT_DEVENV = path.join(ROOT, 'nowhere', 'devenv.exe');
  await assert.rejects(call('svnwt_task_open', { task: A.id }), /Visual Studio를 찾지 못했습니다/);
  await assert.rejects(call('svnwt_task_show_changes', { task: A.id }), /Visual Studio를 찾지 못했습니다/);
  process.env.SVNWT_DEVENV = DEVENV;
  ok('no Visual Studio: both tools say so');

  // the comparison files this test wrote (%TEMP%\svnwt-diff\<no>-<base>)
  const mine = path.dirname(path.dirname(m.args[1]));
  assert.strictEqual(path.basename(path.dirname(mine)), 'svnwt-diff');
  for (const dir of fs.readdirSync(mine)) for (const f of fs.readdirSync(path.join(mine, dir))) { fs.chmodSync(path.join(mine, dir, f), 0o666); }
  fs.rmSync(mine, { recursive: true, force: true });
}

(async () => {
  console.log(`# root ${ROOT}`);
  await coreTests();
  await extTests();
  await mcpTests();
  console.log(`\nALL ${step} CHECKS PASSED`);
})().catch((e) => { console.error('\nFAILED:', e && e.stack ? e.stack : e); process.exitCode = 1; });
