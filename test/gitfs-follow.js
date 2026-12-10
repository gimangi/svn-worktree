'use strict';
/**
 * A task's worktree file in a read-only diff (src/ext/gitfs.js, the "w" form of svnwt-git:) follows the file on disk:
 * watched from the first read (the multi-file diff never asks for a watch), the change reported under both spellings
 * of the drive letter, and the watch ends with the last document.
 *   Code.exe(node) test/gitfs-follow.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

let n = 0;
const ok = (m) => console.log(`  ok ${++n} - ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- a vscode just large enough for gitfs.js
class Uri {
  constructor(scheme, p, query) { this.scheme = scheme; this.path = p; this.query = query || ''; }
  static from(c) { return new Uri(c.scheme, c.path, c.query); }
  static file(f) { return new Uri('file', '/' + f.replace(/\\/g, '/').replace(/^\//, '')); }
  with(c) { return new Uri(this.scheme, c.path !== undefined ? c.path : this.path, c.query !== undefined ? c.query : this.query); }
  toString() { return `${this.scheme}:${this.path}?${this.query}`; }
}
const closeListeners = [];
const vscode = {
  Uri,
  EventEmitter: class { constructor() { this.l = []; this.event = (f) => { this.l.push(f); return { dispose: () => {} }; }; } fire(e) { for (const f of this.l) f(e); } },
  Disposable: class { constructor(f) { this.dispose = f; } },
  FileChangeType: { Changed: 1 },
  FileType: { File: 1 },
  FilePermission: { Readonly: 1 },
  FileSystemError: { FileNotFound: (u) => new Error('not found ' + u), NoPermissions: () => new Error('no') },
  workspace: { textDocuments: [], onDidCloseTextDocument(f) { closeListeners.push(f); return { dispose: () => {} }; } },
};
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : load.call(this, request, ...rest); };
const { GitFs, driveCases } = require('../src/ext/gitfs');

(async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-gitfs-'));
  const file = path.join(dir, 'README.md');
  fs.writeFileSync(file, 'one\n');
  const service = { resolveTask: (id) => { if (id !== '2-readme') throw new Error('no task'); return { task: { workPath: dir } }; } };
  const gitFs = new GitFs(service);
  const events = [];
  gitFs.onDidChangeFile((e) => events.push(e));
  const uri = GitFs.uriWork('app', '2-readme', 'README.md', file);
  const drive = /^\/([a-zA-Z]):/.exec(uri.path);

  // ---- both spellings of the drive letter
  if (drive) {
    const both = driveCases(uri).map((u) => u.path.slice(0, 3));
    assert.deepStrictEqual(both.slice().sort(), ['/' + drive[1].toLowerCase() + ':', '/' + drive[1].toUpperCase() + ':'].sort());
    assert.strictEqual(driveCases(uri)[1].query, uri.query);
  }
  assert.strictEqual(driveCases(GitFs.uri('app', 'abc123', 'src/a.c')).length, 1);
  ok('변경 이벤트는 드라이브 문자 대문자·소문자 경로 둘 다로 냄 (blob URI 는 그대로 하나)');

  // ---- read without watch(): the multi-file diff
  const doc = { uri, isClosed: false };
  vscode.workspace.textDocuments.push(doc);
  assert.strictEqual(Buffer.from(await gitFs.readFile(uri)).toString(), 'one\n');
  assert.strictEqual(gitFs.following.size, 1);
  fs.writeFileSync(file, 'one\ntwo\n');
  for (let i = 0; i < 40 && !events.length; i++) await sleep(50);
  assert.ok(events.length, 'no change event after a write');
  assert.deepStrictEqual(events[0].map((c) => c.type), drive ? [1, 1] : [1]);
  assert.deepStrictEqual(events[0].map((c) => c.uri.path.toLowerCase()), (drive ? [uri, uri] : [uri]).map((u) => u.path.toLowerCase()));
  assert.strictEqual(Buffer.from(await gitFs.readFile(uri)).toString(), 'one\ntwo\n');
  ok('watch 요청 없이 읽기만 한 파일(여러 파일 diff)도 디스크에서 바뀌면 변경 이벤트가 나감');

  // ---- another file of the folder: no event
  events.length = 0;
  fs.writeFileSync(path.join(dir, 'other.txt'), 'x');
  await sleep(500);
  assert.strictEqual(events.length, 0);
  ok('같은 폴더의 다른 파일이 바뀌면 이벤트 없음');

  // ---- VS Code's own watch shares the watcher and keeps it after the document is closed
  const w = gitFs.watch(driveCases(uri)[driveCases(uri).length - 1]);
  assert.strictEqual(gitFs.following.size, 1);
  doc.isClosed = true;
  vscode.workspace.textDocuments.length = 0;
  for (const f of closeListeners) f(doc);
  assert.strictEqual(gitFs.following.size, 1, 'the watch VS Code asked for must stay');
  w.dispose();
  assert.strictEqual(gitFs.following.size, 0);
  ok('문서를 닫고 VS Code 의 watch 도 끝나면 폴더 감시를 끝냄');

  // ---- the document closed with no watch() at all
  vscode.workspace.textDocuments.push({ uri, isClosed: false });
  await gitFs.readFile(uri);
  assert.strictEqual(gitFs.following.size, 1);
  vscode.workspace.textDocuments.length = 0;
  for (const f of closeListeners) f({ uri, isClosed: true });
  assert.strictEqual(gitFs.following.size, 0);
  events.length = 0;
  fs.writeFileSync(file, 'three\n');
  await sleep(500);
  assert.strictEqual(events.length, 0);
  ok('여러 파일 diff 를 닫으면 감시를 끝내고 그 뒤 변경은 알리지 않음');

  // ---- a task that is gone
  assert.throws(() => gitFs._workFile(GitFs.uriWork('app', '9-gone', 'a.txt', path.join(dir, 'a.txt'))));
  const none = gitFs.watch(GitFs.uriWork('app', '9-gone', 'a.txt', path.join(dir, 'a.txt')));
  none.dispose();
  assert.strictEqual(gitFs.following.size, 0);
  ok('없어진 작업의 파일은 감시하지 않음');

  // ---- the scope folder is about to be renamed (relocateScope): the folder watch must not stop it
  const home = path.join(dir, 'scope');
  const wt = path.join(home, 'wt', '3-a');
  fs.mkdirSync(wt, { recursive: true });
  const f3 = path.join(wt, 'a.txt');
  fs.writeFileSync(f3, 'a\n');
  service.resolveTask = (id) => ({ task: { workPath: id === '3-a' ? wt : dir } });
  const u3 = GitFs.uriWork('app', '3-a', 'a.txt', f3);
  vscode.workspace.textDocuments.push({ uri: u3, isClosed: false });
  const w3 = gitFs.watch(u3);
  await gitFs.readFile(u3);
  assert.strictEqual(gitFs.following.size, 1);
  let blocked = null;
  try { fs.renameSync(home, home + '-x'); fs.renameSync(home + '-x', home); } catch (e) { blocked = e.code; }
  gitFs.release(home);
  assert.strictEqual(gitFs.following.size, 0);
  await gitFs.readFile(u3);
  assert.strictEqual(gitFs.following.size, 0, 'no new watch there while it is being moved');
  fs.renameSync(home, home + '-moved');
  w3.dispose();
  ok(`release: 폴더 감시를 끝내 이름을 바꿀 수 있음 (감시 중에는 ${blocked || '막히지 않음'})`);

  gitFs.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
