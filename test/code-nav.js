'use strict';
require('./hide-windows');
/**
 * F12 / Shift+F12 / hover / semantic colours in the documents of a task diff (src/ext/codeNav.js, src/core/lineMap.js):
 * the question goes to the same file of the SVN working copy, where the language server has the project, and the
 * answer comes back to the worktree.
 *   Code.exe(node) test/code-nav.js
 *
 * The language server here knows the files under wc\ only, as OmniSharp knows the solution the window is open on.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const lineMap = require('../src/core/lineMap');

let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);

// ================================================================== lineMap
{
  const a = ['one', 'two', 'three', 'four', 'five'];
  const b = ['zero', 'one', 'two', 'THREE', 'four', 'five', 'six'];
  const m = lineMap.build(a, b);
  assert.deepStrictEqual(m.runs, [{ a: 0, b: 1, n: 2 }, { a: 3, b: 4, n: 2 }]);
  assert.deepStrictEqual([0, 1, 2, 3, 4].map((l) => lineMap.mapLine(m, l, 'a')), [1, 2, -1, 4, 5]);
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 6].map((l) => lineMap.mapLine(m, l, 'b')), [-1, 0, 1, -1, 3, 4, -1]);
  assert.strictEqual(lineMap.build('x\r\ny\r\n', 'x\ny\n').same, true);
  assert.strictEqual(lineMap.build('', '').same, true);
  assert.deepStrictEqual(lineMap.build(['a'], ['b']).runs, []);
  ok('lineMap: 같은 줄 구간을 찾고 양쪽으로 줄 번호를 바꿈 (CRLF / LF 는 같은 줄)');

  // random edits: every mapped pair is an equal line, order kept
  let seed = 7;
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
  for (let round = 0; round < 200; round++) {
    const x = Array.from({ length: rnd(60) }, () => 'L' + rnd(12));
    const y = x.slice();
    for (let e = rnd(8); e > 0; e--) {
      const at = rnd(y.length + 1);
      if (rnd(2)) y.splice(at, 0, 'N' + rnd(12)); else y.splice(at, 1);
    }
    const mm = lineMap.build(x, y);
    let pa = -1;
    let pb = -1;
    let matched = 0;
    for (const r of mm.runs) {
      assert.ok(r.a > pa && r.b > pb && r.n > 0);
      for (let i = 0; i < r.n; i++) assert.strictEqual(x[r.a + i], y[r.b + i]);
      pa = r.a + r.n - 1;
      pb = r.b + r.n - 1;
      matched += r.n;
    }
    // a longest common subsequence: at least what a plain dynamic programme finds
    const dp = Array.from({ length: x.length + 1 }, () => new Int32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    assert.strictEqual(matched, dp[0][0], `round ${round}`);
  }
  ok('lineMap: 임의로 고친 200쌍에서 같은 줄을 가장 많이 맞춤 (LCS 와 같은 수)');

  const far = lineMap.build(['head', ...Array.from({ length: 50 }, (_, i) => 'a' + i), 'tail'], ['head', ...Array.from({ length: 50 }, (_, i) => 'b' + i), 'tail'], 10);
  assert.deepStrictEqual(far.runs, [{ a: 0, b: 0, n: 1 }, { a: 51, b: 51, n: 1 }]);
  ok('lineMap: 너무 많이 다른 두 글은 앞뒤의 같은 부분만 맞춤');

  const src = ['int main() {', '  int total = add(2, 3) + mul(4, 5);', '  return total;', '}'];
  const dst = ['// header', 'int main() {', '  int x = add(2, 3);', '  int y = mul(4, 5);', '  return x + y;', '}'];
  const pm = lineMap.build(src, dst);
  const at = (l, c) => lineMap.mapPos(pm, l, c, 'a', (i) => src[i], (i) => dst[i]);
  assert.deepStrictEqual(at(0, 4), { line: 1, character: 4, exact: true });
  assert.deepStrictEqual(at(1, src[1].indexOf('mul') + 1), { line: 3, character: dst[3].indexOf('mul') + 1, exact: false });
  assert.deepStrictEqual(at(1, src[1].indexOf('add')), { line: 2, character: dst[2].indexOf('add'), exact: false });
  assert.strictEqual(at(1, src[1].indexOf('total')), null);
  assert.strictEqual(at(1, 0), null);
  assert.deepStrictEqual(lineMap.wordAt('  foo.Bar(x)', 9), { text: 'Bar', start: 6 });
  assert.strictEqual(lineMap.wordAt('  foo.Bar(x)', 1), null);
  ok('lineMap: 바뀐 줄에서는 같은 이름을 맞은편 바뀐 줄들에서 찾음, 없으면 null');

  const use = (text, name) => lineMap.usageOf(text, text.indexOf(name), name.length);
  assert.deepStrictEqual(use('  var r = svc.Compute(x);', 'Compute'), { before: 'svc.', next: '(' });
  assert.deepStrictEqual(use('  this . svc ?. Compute (x);', 'Compute'), { before: 'this.svc?.', next: '(' });
  assert.deepStrictEqual(use('  auto v = Util::Parse(s);', 'Parse'), { before: 'Util::', next: '(' });
  assert.deepStrictEqual(use('  var o = new Order(1);', 'Order'), { before: 'new ', next: '(' });
  assert.deepStrictEqual(use('  renew Order;', 'Order'), { before: '', next: ';' });
  assert.deepStrictEqual(use('  GetSvc().Compute(x);', 'Compute'), { before: '?', next: '(' });
  assert.deepStrictEqual(use('  GetSvc().inner.Compute(x);', 'Compute'), { before: '?', next: '(' });
  assert.deepStrictEqual(use('  list[0].Name', 'Name'), { before: '?', next: '' });
  assert.deepStrictEqual(use('  Compute(x);', 'Compute'), { before: '', next: '(' });
  assert.strictEqual(lineMap.inComment('  x = 1; // call Compute here', 20), true);
  assert.strictEqual(lineMap.inComment('   * Compute the total', 5), true);
  assert.strictEqual(lineMap.inComment('  Open("http://host/Compute");', 22), false);
  assert.strictEqual(lineMap.inComment('  x = Compute(1); // done', 6), false);
  ok('lineMap: 이름이 줄에서 어떻게 쓰였는지 (앞의 수신자, new, 뒤 글자), 주석 안인지');

  // tokens of b: line 1 (one), line 3 (THREE, not in a), line 4 (four) twice, line 6 (six, not in a)
  const data = [1, 0, 3, 5, 0, 2, 0, 5, 6, 1, 1, 0, 2, 7, 0, 0, 3, 2, 8, 2, 2, 0, 3, 9, 0];
  assert.deepStrictEqual([...lineMap.mapTokens(data, m, 'b')], [0, 0, 3, 5, 0, 3, 0, 2, 7, 0, 0, 3, 2, 8, 2]);
  assert.deepStrictEqual([...lineMap.mapTokens([], m, 'b')], []);
  ok('lineMap: semantic token 을 같은 줄로 옮기고 바뀐 줄의 것은 뺌');
}

// ================================================================== codeNav with a vscode of its own
class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range {
  constructor(a, b, c, d) { if (a instanceof Position) { this.start = a; this.end = b; } else { this.start = new Position(a, b); this.end = new Position(c, d); } }
}
class Uri {
  constructor(scheme, p, query) { this.scheme = scheme; this.path = p; this.query = query || ''; }
  static from(c) { return new Uri(c.scheme, c.path, c.query); }
  static file(f) { return new Uri('file', '/' + String(f).replace(/\\/g, '/').replace(/^\//, '')); }
  get fsPath() { return this.path.replace(/^\/([a-zA-Z]:)/, '$1').replace(/\//g, path.sep); }
  toString() { return `${this.scheme}:${this.path}${this.query ? '?' + this.query : ''}`; }
}
class Location { constructor(uri, range) { this.uri = uri; this.range = range; } }
class Hover { constructor(contents, range) { this.contents = contents; this.range = range; } }
class DocumentHighlight { constructor(range, kind) { this.range = range; this.kind = kind; } }
class SemanticTokens { constructor(data) { this.data = data; } }
class SemanticTokensLegend { constructor(t, m) { this.tokenTypes = t; this.tokenModifiers = m; } }
class TabInputTextDiff { constructor(original, modified) { this.original = original; this.modified = modified; } }
class EventEmitter { constructor() { this.l = []; this.fired = 0; this.event = (f) => { this.l.push(f); return { dispose: () => {} }; }; } fire(e) { this.fired++; for (const f of this.l) f(e); } dispose() {} }

const registered = { definition: [], references: [], hover: [], tokens: [], highlights: [] };
const calls = []; // [command, file, line, character]
let server = null; // (command, fsPath, position) => result
let symbols = null; // (query) => workspace symbols
let legendOf = null; // (fsPath) => legend
let tokensOfFile = null;
let workspaceDirs = [];
const docs = new Map(); // uri string -> document
const settings = {};
function makeDoc(uri, text, version = 1) {
  const lines = lineMap.splitLines(text);
  return { uri, version, isClosed: false, lineCount: lines.length, getText: () => text, lineAt: (i) => ({ text: lines[i] }) };
}
const vscode = {
  Uri, Position, Range, Location, Hover, DocumentHighlight, SemanticTokens, SemanticTokensLegend, TabInputTextDiff, EventEmitter,
  Disposable: class { constructor(f) { this.dispose = f; } },
  FileChangeType: { Changed: 1 }, FileType: { File: 1 }, FilePermission: { Readonly: 1 },
  FileSystemError: { FileNotFound: (u) => new Error('not found ' + u), NoPermissions: () => new Error('no') },
  window: { tabGroups: { all: [] } },
  workspace: {
    textDocuments: [],
    get workspaceFolders() { return workspaceDirs.map((d) => ({ uri: Uri.file(d) })); },
    onDidCloseTextDocument: () => ({ dispose: () => {} }),
    onDidOpenTextDocument: () => ({ dispose: () => {} }),
    getConfiguration: () => ({ get: (k) => settings[k] }),
    getWorkspaceFolder: (uri) => (workspaceDirs.some((d) => uri.fsPath.toLowerCase().startsWith(d.toLowerCase() + path.sep)) ? {} : undefined),
    openTextDocument: async (uri) => {
      const k = uri.toString();
      if (!docs.has(k)) docs.set(k, makeDoc(uri, fs.readFileSync(uri.fsPath, 'utf8')));
      return docs.get(k);
    },
  },
  languages: {
    registerDefinitionProvider: (sel, p) => { registered.definition.push({ sel, p }); return { dispose: () => {} }; },
    registerTypeDefinitionProvider: () => ({ dispose: () => {} }),
    registerImplementationProvider: () => ({ dispose: () => {} }),
    registerDeclarationProvider: () => ({ dispose: () => {} }),
    registerReferenceProvider: (sel, p) => { registered.references.push({ sel, p }); return { dispose: () => {} }; },
    registerHoverProvider: (sel, p) => { registered.hover.push({ sel, p }); return { dispose: () => {} }; },
    registerDocumentHighlightProvider: (sel, p) => { registered.highlights.push({ sel, p }); return { dispose: () => {} }; },
    registerDocumentSemanticTokensProvider: (sel, p, legend) => { registered.tokens.push({ sel, p, legend }); return { dispose: () => {} }; },
  },
  commands: {
    executeCommand: async (command, uri, pos) => {
      if (command === 'vscode.executeWorkspaceSymbolProvider') { calls.push([command, uri]); return symbols ? symbols(uri) : []; }
      calls.push([command, uri.fsPath, pos ? pos.line : null, pos ? pos.character : null]);
      if (command === 'vscode.provideDocumentSemanticTokensLegend') return legendOf ? legendOf(uri.fsPath) : undefined;
      if (command === 'vscode.provideDocumentSemanticTokens') return tokensOfFile ? tokensOfFile(uri.fsPath) : undefined;
      return server ? server(command, uri.fsPath, pos) : [];
    },
  },
};
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : load.call(this, request, ...rest); };
const { GitFs, SCHEME } = require('../src/ext/gitfs');
const { createCodeNav } = require('../src/ext/codeNav');
const { isInside } = require('../src/core/service');

(async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-codenav-'));
  const wc = path.join(root, 'wc', 'trunk');
  const wt = path.join(root, 'scopes', 'demo', 'wt', '3-calc');
  const put = (dir, rel, lines) => { const f = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, lines.join('\r\n') + '\r\n'); return f; };
  // the working copy (what the language server has loaded)
  const utilSvn = ['// math', 'int add(int a, int b) { return a + b; }', 'int mul(int a, int b) { return a * b; }'];
  const mainSvn = ['#include "util.h"', '', 'int main() {', '  int x = add(2, 3);', '  return x;', '}'];
  put(wc, 'src/util.cpp', utilSvn);
  put(wc, 'src/main.cpp', mainSvn);
  put(wc, 'src/same.cpp', ['int same() { return add(1, 1); }']);
  // the task's worktree: util.cpp got two lines on top and a new function, main.cpp a comment and another call
  const utilWork = ['// math', '// helpers', '', 'int add(int a, int b) { return a + b; }', 'int mul(int a, int b) { return a * b; }', 'int sub(int a, int b) { return a - b; }'];
  const mainWork = ['// entry', '#include "util.h"', '', 'int main() {', '  int x = add(2, 3);', '  int y = mul(x, 2) + sub(x, 1);', '  return y;', '}'];
  const utilWt = put(wt, 'src/util.cpp', utilWork);
  const mainWt = put(wt, 'src/main.cpp', mainWork);
  const sameWt = put(wt, 'src/same.cpp', ['int same() { return add(1, 1); }']);
  const addedWork = ['int added() { return sub(3, 1) + add(1, 2); }'];
  const addedWt = put(wt, 'src/added.cpp', addedWork);

  const scope = { id: 'demo', svnPath: wc };
  const task = { id: '3-calc', no: 3, scopeId: 'demo', status: 'active', workPath: wt };
  const service = {
    listTasks: () => [task],
    resolveScope: (id) => { if (id !== 'demo') throw new Error('no scope'); return scope; },
    resolveTask: (id) => { if (id !== '3-calc') throw new Error('no task'); return { scope, task }; },
  };
  workspaceDirs = [path.join(root, 'wc')];

  // the language server: definitions and references by name, over the files it was told about
  let serverWc = wc; // the path the server has its project under
  const known = () => ['src/util.cpp', 'src/main.cpp', 'src/same.cpp'].map((r) => path.join(serverWc, ...r.split('/')));
  const linesOf = (f) => lineMap.splitLines(fs.readFileSync(f, 'utf8'));
  const inServer = (f) => known().some((k) => k.toLowerCase() === f.toLowerCase());
  server = (command, f, pos) => {
    if (!inServer(f)) return [];
    const w = lineMap.wordAt(linesOf(f)[pos.line] || '', pos.character);
    if (!w) return [];
    const find = (re) => {
      const out = [];
      for (const k of known()) linesOf(k).forEach((text, line) => { let m; const r = new RegExp(re, 'g'); while ((m = r.exec(text))) out.push(new Location(Uri.file(k.toUpperCase().replace(/^([A-Z]):/, (x) => x)), new Range(line, m.index + m[0].indexOf(w.text), line, m.index + m[0].indexOf(w.text) + w.text.length))); });
      return out;
    };
    if (command === 'vscode.executeDefinitionProvider') return find(`int ${w.text}\\(int`);
    if (command === 'vscode.executeReferenceProvider') return find(`\\b${w.text}\\(`);
    if (command === 'vscode.executeHoverProvider') return find(`int ${w.text}\\(int`).length ? [new Hover([`int ${w.text}(int, int)`], new Range(pos.line, w.start, pos.line, w.start + w.text.length))] : [];
    if (command === 'vscode.executeDocumentHighlights') return find(`\\b${w.text}\\b`).filter((l) => l.uri.fsPath.toLowerCase() === f.toLowerCase()).map((l) => new DocumentHighlight(l.range, 0));
    return [];
  };

  // its symbol search: by a part of the name, the name with its parameters (as OmniSharp gives it)
  symbols = (query) => {
    const out = [];
    for (const k of known()) linesOf(k).forEach((text, line) => {
      const m = /int (\w+)\(int a, int b\)/.exec(text);
      if (m && m[1].includes(query)) out.push({ name: `${m[1]}(int a, int b)`, kind: 11, location: new Location(Uri.file(k), new Range(line, 4, line, 4 + m[1].length)) });
    });
    if (out.length) out.push({ name: `${query}Other(int a)`, kind: 11, location: new Location(Uri.file(known()[0]), new Range(0, 0, 0, 1)) }); // another name that has it
    return out;
  };

  const nav = createCodeNav({ vscode, service, isInside });
  nav.start(null);
  assert.deepStrictEqual(registered.definition.map((r) => r.sel.scheme), [SCHEME, 'file']);
  assert.deepStrictEqual(registered.highlights.map((r) => r.sel.scheme), [SCHEME]);

  const viewDoc = (rel, file) => makeDoc(GitFs.uriWork('demo', '3-calc', rel, file), fs.readFileSync(file, 'utf8'));
  const mainView = viewDoc('src/main.cpp', mainWt);
  const col = (lines, l, word) => lines[l].indexOf(word) + 1;

  // ---- definition from an unchanged line: asked in the working copy, answered in the worktree view
  calls.length = 0;
  let res = await nav.definition(mainView, new Position(4, col(mainWork, 4, 'add')));
  assert.deepStrictEqual(calls[0], ['vscode.executeDefinitionProvider', path.join(wc, 'src', 'main.cpp'), 3, col(mainSvn, 3, 'add')]);
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].uri.scheme, SCHEME);
  assert.deepStrictEqual(GitFs.parse(res[0].uri), { scopeId: 'demo', rev: null, work: '3-calc', rel: 'src/util.cpp' });
  assert.strictEqual(res[0].uri.fsPath.toLowerCase(), utilWt.toLowerCase());
  assert.deepStrictEqual([res[0].range.start.line, res[0].range.start.character, res[0].range.end.character], [3, 4, 7]); // line 1 of the working copy file
  ok('F12 (보기 전용 diff 오른쪽): 작업 복사본의 같은 줄에 묻고, 결과는 worktree 파일의 보기 전용 문서와 그 줄로 바뀜');

  // ---- a line the task added: no place in the working copy file. The worktree file is asked, then the name is looked up
  calls.length = 0;
  res = await nav.definition(mainView, new Position(5, col(mainWork, 5, 'mul')));
  assert.deepStrictEqual(calls.map((c) => (c[0] === 'vscode.executeWorkspaceSymbolProvider' ? `symbols ${c[1]}` : path.basename(path.dirname(path.dirname(c[1]))))), ['3-calc', 'symbols mul']);
  assert.strictEqual(res.length, 1); // mul only, not mulOther
  assert.deepStrictEqual([res[0].uri.scheme, GitFs.parse(res[0].uri).rel, res[0].range.start.line, res[0].range.start.character], [SCHEME, 'src/util.cpp', 4, 4]);
  ok('작업에서 새로 넣은 줄 (F12): 작업 복사본에 자리가 없으면 프로젝트에서 그 이름의 심벌을 찾아 worktree 쪽 문서로');

  res = await nav.references(mainView, new Position(5, col(mainWork, 5, 'mul')));
  assert.deepStrictEqual(res.map((l) => `${GitFs.parse(l.uri).rel}:${l.range.start.line}:${l.uri === mainView.uri ? 'doc' : l.uri.scheme}`).sort(), ['src/main.cpp:5:doc', 'src/util.cpp:4:svnwt-git']);
  let hv = await nav.hover(mainView, new Position(5, col(mainWork, 5, 'mul')));
  assert.deepStrictEqual([hv.contents, hv.range], [['int mul(int, int)'], undefined]);
  ok('새로 넣은 줄 (Shift+F12, hover): 찾은 심벌 자리에서 묻고, 문서에서 새로 넣은 줄의 같은 이름도 참조에 넣음');

  // a name the task itself adds is in no project yet
  calls.length = 0;
  assert.strictEqual(await nav.definition(mainView, new Position(5, col(mainWork, 5, 'sub'))), null);
  assert.strictEqual(await nav.references(mainView, new Position(5, col(mainWork, 5, 'sub'))), null);
  assert.strictEqual(calls.filter((c) => c[0] === 'vscode.executeWorkspaceSymbolProvider').length, 1, 'the symbols of a name are asked once in a while');
  ok('작업에서 새로 만든 이름: 프로젝트에 없어 결과 없음');

  // the same name used the same way elsewhere in the working copy file: asked there, no symbol search
  // (this text is not what the worktree file has on disk, so that file has no place for its new lines either)
  const more = mainWork.slice(0, 6).concat(['  int z = add(y, 1); // add again', '  util.add(1, 2);'], mainWork.slice(6));
  const moreDoc = makeDoc(GitFs.uriWork('demo', '3-calc', 'src/main.cpp', mainWt), more.join('\r\n'), 3);
  calls.length = 0;
  res = await nav.definition(moreDoc, new Position(6, col(more, 6, 'add')));
  assert.deepStrictEqual(calls.map((c) => [c[0], path.basename(path.dirname(path.dirname(c[1]))), c[2], c[3]]), [['vscode.executeDefinitionProvider', 'trunk', 3, mainSvn[3].indexOf('add')]]);
  assert.deepStrictEqual([GitFs.parse(res[0].uri).rel, res[0].range.start.line], ['src/util.cpp', 3]);
  // another receiver ("util.add"): not the same use, the symbols of the name
  calls.length = 0;
  res = await nav.definition(moreDoc, new Position(7, more[7].indexOf('add') + 1));
  assert.deepStrictEqual(calls.map((c) => c[0]), ['vscode.executeWorkspaceSymbolProvider']);
  assert.deepStrictEqual([GitFs.parse(res[0].uri).rel, res[0].range.start.line], ['src/util.cpp', 3]);
  // a word of a comment: nothing looked up
  calls.length = 0;
  assert.strictEqual(await nav.definition(moreDoc, new Position(6, more[6].lastIndexOf('add') + 1)), null);
  assert.deepStrictEqual(calls, []);
  ok('새로 넣은 줄: 작업 복사본 파일에 같은 방식으로 쓴 같은 이름이 있으면 그 자리에서 묻고, 주석의 단어는 찾지 않음');

  // a file the task added: not in the working copy at all
  const addedView = viewDoc('src/added.cpp', addedWt);
  res = await nav.definition(addedView, new Position(0, col(addedWork, 0, 'add(')));
  assert.deepStrictEqual([res.length, GitFs.parse(res[0].uri).rel, res[0].range.start.line], [1, 'src/util.cpp', 3]);
  res = await nav.references(addedView, new Position(0, col(addedWork, 0, 'add(')));
  assert.deepStrictEqual(res.map((l) => `${GitFs.parse(l.uri).rel}:${l.range.start.line}`).sort(), ['src/added.cpp:0', 'src/main.cpp:4', 'src/same.cpp:0', 'src/util.cpp:3']);
  ok('작업에서 새로 만든 파일: 그 안에서 쓴 프로젝트의 이름도 찾음');

  // the window has the worktree, not the working copy: nothing by name (that server answers by itself)
  workspaceDirs = [path.join(root, 'scopes')];
  calls.length = 0;
  assert.strictEqual(await nav.definition(mainView, new Position(5, col(mainWork, 5, 'mul'))), null);
  assert.ok(!calls.some((c) => c[0] === 'vscode.executeWorkspaceSymbolProvider'));
  workspaceDirs = [path.join(root, 'wc')];
  ok('worktree 를 연 창에서는 이름으로 찾지 않음');

  // a changed line that has a counterpart
  const changed = makeDoc(GitFs.uriWork('demo', '3-calc', 'src/main.cpp', mainWt), ['#include "util.h"', '', 'int main() {', '  int total = add(20, 30);', '  return total;', '}'].join('\r\n'), 2); // the same document after a change: its next version
  calls.length = 0;
  res = await nav.definition(changed, new Position(3, 15));
  assert.deepStrictEqual(calls[0].slice(2), [3, col(mainSvn, 3, 'add')]);
  assert.strictEqual(res.length, 1);
  ok('바뀐 줄: 맞은편 바뀐 줄에서 같은 이름을 찾아 그 자리에서 물음');

  // ---- references: every place, each in the worktree; unchanged file 1:1, changed file through its lines
  res = await nav.references(mainView, new Position(4, col(mainWork, 4, 'add')));
  const places = res.map((l) => `${GitFs.parse(l.uri).rel}:${l.range.start.line}:${l.uri === mainView.uri ? 'doc' : l.uri.scheme}`).sort();
  assert.deepStrictEqual(places, ['src/main.cpp:4:doc', 'src/same.cpp:0:svnwt-git', 'src/util.cpp:3:svnwt-git']);
  ok('Shift+F12: 참조가 모두 worktree 쪽 문서와 줄로 바뀜 (같은 파일은 지금 문서 그대로)');

  // ---- hover and highlights
  const h = await nav.hover(mainView, new Position(4, col(mainWork, 4, 'add')));
  assert.deepStrictEqual(h.contents, ['int add(int, int)']);
  assert.deepStrictEqual([h.range.start.line, h.range.start.character], [4, mainWork[4].indexOf('add')]);
  const hl = await nav.highlights(mainView, new Position(4, 6)); // x: lines 3 and 4 of the working copy file
  assert.deepStrictEqual(hl.map((x) => x.range.start.line), [4]); // "return x;" became "return y;": only the unchanged line
  ok('hover 와 같은 이름 강조: 결과 범위가 문서의 줄로 바뀌고, 문서에 없는 줄의 것은 빠짐');

  // ---- the left side: a blob of the base revision, its task from the diff tab
  const baseUri = GitFs.uri('demo', 'abc123', 'src/main.cpp');
  const baseDoc = makeDoc(baseUri, mainSvn.join('\r\n') + '\r\n');
  vscode.window.tabGroups.all = [{ tabs: [{ input: new TabInputTextDiff(baseUri, mainView.uri) }] }];
  res = await nav.definition(baseDoc, new Position(3, col(mainSvn, 3, 'add')));
  assert.strictEqual(res.length, 1);
  assert.deepStrictEqual([GitFs.parse(res[0].uri).work, res[0].range.start.line], ['3-calc', 3]);
  res = await nav.references(baseDoc, new Position(3, col(mainSvn, 3, 'add')));
  assert.ok(res.some((l) => l.uri === baseUri && l.range.start.line === 3), 'the reference in the blob itself');
  vscode.window.tabGroups.all = [];
  res = await nav.definition(baseDoc, new Position(3, col(mainSvn, 3, 'add')));
  assert.strictEqual(res[0].uri.scheme, 'file'); // no task known: the working copy file
  const besideUri = GitFs.uriBeside('demo', 'abc123', 'src/main.cpp', mainView.uri);
  res = await nav.definition(makeDoc(besideUri, mainSvn.join('\r\n') + '\r\n'), new Position(3, col(mainSvn, 3, 'add')));
  assert.strictEqual(GitFs.parse(res[0].uri).work, '3-calc');
  ok('diff 왼쪽(기준 리비전): 같은 방식으로 동작, 작업은 diff 탭의 오른쪽이나 여러 파일 diff 의 경로에서 알아냄');

  // ---- the window is open on the worktree, not on the working copy: the worktree file first
  workspaceDirs = [path.join(root, 'scopes')];
  const saved = server;
  server = (command, f, pos) => (f.toLowerCase() === mainWt.toLowerCase() && command === 'vscode.executeDefinitionProvider' ? [new Location(Uri.file(utilWt), new Range(3, 4, 3, 7))] : []);
  calls.length = 0;
  res = await nav.definition(mainView, new Position(4, col(mainWork, 4, 'add')));
  assert.strictEqual(calls[0][1].toLowerCase(), mainWt.toLowerCase());
  assert.deepStrictEqual([res[0].uri.scheme, GitFs.parse(res[0].uri).rel, res[0].range.start.line], [SCHEME, 'src/util.cpp', 3]);
  server = saved;
  workspaceDirs = [path.join(root, 'wc')];
  ok('worktree 를 연 창: worktree 파일에 먼저 묻고, 결과는 보기 전용 문서로');

  // ---- a worktree file opened as a file (편집 모드)
  const editDoc = makeDoc(Uri.file(mainWt), fs.readFileSync(mainWt, 'utf8'));
  calls.length = 0;
  res = await nav.definition(editDoc, new Position(4, col(mainWork, 4, 'add')));
  assert.strictEqual(calls[0][1].toLowerCase(), mainWt.toLowerCase()); // the other providers first
  assert.strictEqual(calls[1][1].toLowerCase(), path.join(wc, 'src', 'main.cpp').toLowerCase());
  assert.deepStrictEqual([res[0].uri.scheme, res[0].uri.fsPath.toLowerCase(), res[0].range.start.line], ['file', utilWt.toLowerCase(), 3]);
  res = await nav.references(editDoc, new Position(4, col(mainWork, 4, 'add')));
  assert.ok(res.every((l) => l.uri.scheme === 'file' && isInside(l.uri.fsPath, wt)));
  assert.ok(res.some((l) => l.uri === editDoc.uri && l.range.start.line === 4));
  // the server has the worktree file itself: ours adds nothing
  server = (command, f, pos) => (f.toLowerCase() === mainWt.toLowerCase() ? [new Location(Uri.file(utilWt), new Range(3, 4, 3, 7))] : saved(command, f, pos));
  assert.strictEqual(await nav.definition(editDoc, new Position(4, col(mainWork, 4, 'add'))), null);
  server = saved;
  // a file that is in no worktree: nothing asked
  calls.length = 0;
  assert.strictEqual(await nav.definition(makeDoc(Uri.file(path.join(wc, 'src', 'main.cpp')), mainSvn.join('\r\n')), new Position(3, 12)), null);
  assert.strictEqual(await nav.hover(makeDoc(Uri.file(path.join(root, 'other.cpp')), 'int add();'), new Position(0, 5)), null);
  assert.strictEqual(calls.length, 0);
  ok('편집 모드(worktree 파일 자체): 서버가 답이 없을 때만 작업 복사본에 묻고 결과는 worktree 파일로. 다른 파일에서는 아무 요청도 안 함');

  // ---- semantic colours
  const legend = { tokenTypes: ['function', 'variable'], tokenModifiers: ['declaration'] };
  legendOf = (f) => (inServer(f) ? legend : undefined);
  // working copy main.cpp: line 2 "main" (4..8), line 3 "x" (6) and "add" (10..13), line 4 "x" (9)
  tokensOfFile = (f) => (f.toLowerCase() === path.join(wc, 'src', 'main.cpp').toLowerCase() ? { data: Uint32Array.from([2, 4, 4, 0, 1, 1, 6, 1, 1, 1, 0, 4, 3, 0, 0, 1, 9, 1, 1, 0]) } : undefined);
  await nav.prime(mainView);
  assert.strictEqual(registered.tokens.length, 1);
  assert.deepStrictEqual([registered.tokens[0].sel.scheme, registered.tokens[0].legend.tokenTypes], [SCHEME, ['function', 'variable']]);
  const tok = await registered.tokens[0].p.provideDocumentSemanticTokens(mainView);
  // in the worktree text: main on line 3, x and add on line 4; "return x;" is gone
  assert.deepStrictEqual([...tok.data], [3, 4, 4, 0, 1, 1, 6, 1, 1, 1, 0, 4, 3, 0, 0]);
  await nav.prime(mainView);
  assert.strictEqual(registered.tokens.length, 1, 'one registration per legend');
  assert.strictEqual(await registered.tokens[0].p.provideDocumentSemanticTokens(addedView), null);
  ok('타입 색: 작업 복사본 파일의 semantic token 을 문서의 줄로 옮겨 줌, 범례마다 provider 하나');

  // ---- the window has the working copy open under another path than the real one (subst drive, junction): the
  // server knows its files by that path only, the scope has the real one
  const link = path.join(root, 'link');
  const made = require('child_process').spawnSync('cmd.exe', ['/c', 'mklink', '/J', link, path.join(root, 'wc')], { encoding: 'utf8' });
  assert.strictEqual(made.status, 0, made.stderr);
  workspaceDirs = [link];
  serverWc = path.join(link, 'trunk');
  const lines = [];
  const nav2 = createCodeNav({ vscode, service, isInside, log: (m) => lines.push(m) });
  calls.length = 0;
  res = await nav2.definition(mainView, new Position(4, col(mainWork, 4, 'add')));
  assert.strictEqual(calls[0][1].toLowerCase(), path.join(link, 'trunk', 'src', 'main.cpp').toLowerCase());
  assert.deepStrictEqual([res.length, res[0].uri.scheme, GitFs.parse(res[0].uri).rel, res[0].range.start.line], [1, SCHEME, 'src/util.cpp', 3]);
  res = await nav2.references(mainView, new Position(4, col(mainWork, 4, 'add')));
  assert.deepStrictEqual(res.map((l) => `${GitFs.parse(l.uri).rel}:${l.range.start.line}:${l.uri === mainView.uri ? 'doc' : l.uri.scheme}`).sort(), ['src/main.cpp:4:doc', 'src/same.cpp:0:svnwt-git', 'src/util.cpp:3:svnwt-git']);
  assert.ok(lines.some((m) => /^코드 탐색 F12 src\/main\.cpp:5:\d+ — working copy .*link.*main\.cpp: 4:\d+ 답 1 → 1곳$/.test(m)), lines.join('\n'));
  assert.ok(lines.some((m) => /^코드 탐색 Shift\+F12 .* → 3곳$/.test(m)), lines.join('\n'));
  nav2.dispose();
  fs.rmdirSync(link);
  workspaceDirs = [path.join(root, 'wc')];
  serverWc = wc;
  ok('working copy 를 실제 경로와 다른 경로로 연 창 (subst·연결 폴더): 창이 연 경로로 묻고 결과는 worktree 로. F12 결과를 로그에 남김');

  // ---- switched off
  settings.diffCodeNavigation = false;
  calls.length = 0;
  assert.strictEqual(await nav.definition(mainView, new Position(4, col(mainWork, 4, 'add'))), null);
  assert.strictEqual(await nav.hover(editDoc, new Position(4, col(mainWork, 4, 'add'))), null);
  assert.strictEqual(calls.length, 0);
  settings.diffCodeNavigation = true;
  ok('svnwt.diffCodeNavigation 을 끄면 아무것도 묻지 않음');

  nav.dispose();
  void sameWt;
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
