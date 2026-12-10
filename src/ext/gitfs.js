'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const SCHEME = 'svnwt-git';

function within(p, dir) {
  const a = path.resolve(p).toLowerCase();
  const b = path.resolve(dir).toLowerCase().replace(/[\\/]+$/, '');
  return a === b || a.startsWith(b + path.sep);
}

/**
 * Read-only file system exposing git blobs: svnwt-git:/<scopeId>/<rev>/<rel path>
 * rev "empty" => empty file (added/deleted side of a diff).
 * Second form (uriBeside): the path of the file on the other side of a diff, the blob in the query. The multi-file
 * diff editor compares the two paths: different ones are shown as a rename ("R", both paths, the old one struck out).
 * Third form (uriWork): a task's worktree file as it is on disk, read-only. The right side of a task diff until
 * the user turns on the edit mode (then the diff is opened on the file itself). Read from disk on every request and
 * watched from the first read on (see _follow), so the diff follows what the agent writes.
 * Using a FileSystemProvider (bytes) lets VS Code apply its own encoding detection (CP949/UTF-8).
 */
class GitFs {
  constructor(service) {
    this.service = service;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeFile = this._emitter.event;
    this.cache = new Map();
    this.bytes = 0;
    this.following = new Map(); // worktree file (see _key) -> { uri, watcher, timer, refs }
    const closed = vscode.workspace && vscode.workspace.onDidCloseTextDocument;
    this._closeSub = closed ? closed.call(vscode.workspace, (doc) => { if (this.following.size && doc.uri.scheme === SCHEME) this._settle(this._key(doc.uri)); }) : null;
  }

  static uri(scopeId, rev, rel) {
    return vscode.Uri.from({ scheme: SCHEME, path: `/${scopeId}/${rev}/${rel}` });
  }

  /** The blob (scope, rev, rel) with the path of `other`, the URI it is compared with. */
  static uriBeside(scopeId, rev, rel, other) {
    return vscode.Uri.from({ scheme: SCHEME, path: other.path, query: JSON.stringify({ s: scopeId, r: rev, p: rel }) });
  }

  /** The blob under its own path ("/app/src/main.cpp"): a multi-file diff of git history shows that folder next to the name, not "/<scope>/<sha>/…". */
  static uriNamed(scopeId, rev, rel) {
    return vscode.Uri.from({ scheme: SCHEME, path: '/' + rel, query: JSON.stringify({ s: scopeId, r: rev, p: rel }) });
  }

  /** The worktree file `rel` of a task (absolute path `fsPath`), read-only. */
  static uriWork(scopeId, taskId, rel, fsPath) {
    return vscode.Uri.from({ scheme: SCHEME, path: vscode.Uri.file(fsPath).path, query: JSON.stringify({ s: scopeId, w: taskId, p: rel }) });
  }

  /** { scopeId, rev, rel } of a blob URI (either form), { scopeId, work: <task id>, rel } of a worktree file. */
  static parse(uri) {
    if (uri.query) {
      try {
        const q = JSON.parse(uri.query);
        if (q && q.s && q.w) return { scopeId: q.s, rev: null, work: q.w, rel: q.p || '' };
        if (q && q.s && q.r) return { scopeId: q.s, rev: q.r, rel: q.p || '' };
      } catch (_) { /* first form */ }
    }
    const parts = uri.path.replace(/^\//, '').split('/');
    return { scopeId: parts[0], rev: parts[1], rel: parts.slice(2).join('/') };
  }

  _parse(uri) { return GitFs.parse(uri); }

  /** Absolute path of a worktree file URI (from the task, not from the URI's own path), else null. */
  _workFile(uri) {
    const p = this._parse(uri);
    if (!p.work) return null;
    try { return path.join(this.service.resolveTask(p.work).task.workPath, ...p.rel.split('/')); } catch (_) { throw vscode.FileSystemError.FileNotFound(uri); }
  }

  async _read(uri) {
    const k = uri.toString();
    const hit = this.cache.get(k);
    if (hit) { this.cache.delete(k); this.cache.set(k, hit); return hit; } // most recently used last
    const { scopeId, rev, rel } = this._parse(uri);
    let data = new Uint8Array(0);
    if (rev !== 'empty') {
      const scope = this.service.resolveScope(scopeId);
      const git = await this.service.git(scope);
      const b = await git.blob(rev, rel);
      // large blobs: a view, no second copy (small Buffers may sit in Node's shared pool: copy those)
      if (b) data = b.length < 8192 ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.length);
    }
    // bounded by bytes, not count: 200 large .NET files (designer, resx, edmx) were hundreds of MB
    if (data.length <= 4 * 1024 * 1024) {
      if (this.cache.has(k)) this.bytes -= this.cache.get(k).length; // two reads of the same file at once
      this.cache.set(k, data);
      this.bytes = (this.bytes || 0) + data.length;
      for (const [ok, ov] of this.cache) {
        if (this.bytes <= 64 * 1024 * 1024) break;
        this.cache.delete(ok);
        this.bytes -= ov.length;
      }
    }
    return data;
  }

  /** One worktree file, however its URI is spelled. */
  _key(uri) {
    const p = this._parse(uri);
    return p.work ? `${p.scopeId}\n${p.work}\n${p.rel}`.toLowerCase() : null;
  }

  /**
   * Watches the worktree file behind `uri` and reports its changes. Started by the first read, not only by watch():
   * VS Code asks for a watch only for a file that has an editor of its own, so the files inside the multi-file diff
   * were never watched and that diff kept showing the file as it was when opened.
   * The folder is watched (git and editors replace a file by renaming a new one over it, which a watch on the file
   * itself loses), one event per burst of writes. The watch ends with the last document of the file (_settle).
   */
  _follow(uri, file) {
    const key = this._key(uri);
    let f = this.following.get(key);
    if (f) { f.uri = uri; return f; }
    const dir = path.dirname(file);
    f = { uri, dir, watcher: null, timer: null, refs: 0 };
    if (this._paused && Date.now() < this._paused.until && within(dir, this._paused.dir)) return f; // being moved: see release
    const name = path.basename(file).toLowerCase();
    try {
      f.watcher = fs.watch(dir, { persistent: false }, (_ev, changed) => {
        if (changed && String(changed).toLowerCase() !== name) return;
        clearTimeout(f.timer);
        f.timer = setTimeout(() => {
          if (this._settle(key)) this._emitter.fire(driveCases(f.uri).map((u) => ({ type: vscode.FileChangeType.Changed, uri: u })));
        }, 150);
      });
      f.watcher.on('error', () => {});
    } catch (_) { return f; } // folder gone: nothing to watch, tried again on the next read
    this.following.set(key, f);
    // a read that opens no document (or one that fails) must not leave the folder watched
    const t = setTimeout(() => this._settle(key), 10000);
    if (t.unref) t.unref();
    return f;
  }

  /** Stops watching a file that neither VS Code (watch) nor an open document needs. True while it is still watched. */
  _settle(key) {
    const f = this.following.get(key);
    if (!f) return false;
    const docs = (vscode.workspace && vscode.workspace.textDocuments) || [];
    if (f.refs > 0 || docs.some((d) => !d.isClosed && d.uri.scheme === SCHEME && this._key(d.uri) === key)) return true;
    this.following.delete(key);
    clearTimeout(f.timer);
    if (f.watcher) try { f.watcher.close(); } catch (_) { /* closed */ }
    return false;
  }

  /**
   * A scope folder is about to be renamed (relocateScope): a folder watch inside it keeps Windows from renaming it.
   * Stop those watches and start none there for a minute; the next read after the move watches the new path.
   */
  release(dir) {
    this._paused = { dir, until: Date.now() + 60 * 1000 };
    for (const [k, f] of this.following) {
      if (!f.dir || !within(f.dir, dir)) continue;
      clearTimeout(f.timer);
      if (f.watcher) try { f.watcher.close(); } catch (_) { /* closed */ }
      this.following.delete(k);
    }
  }

  /** Blobs never change. A worktree file: see _follow. */
  watch(uri) {
    let file = null;
    try { file = this._workFile(uri); } catch (_) { /* task gone */ }
    if (!file) return new vscode.Disposable(() => {});
    const key = this._key(uri);
    const f = this._follow(uri, file);
    f.refs++;
    return new vscode.Disposable(() => { f.refs--; this._settle(key); });
  }

  dispose() {
    for (const f of this.following.values()) { clearTimeout(f.timer); if (f.watcher) try { f.watcher.close(); } catch (_) { /* closed */ } }
    this.following.clear();
    if (this._closeSub) this._closeSub.dispose();
  }


  async stat(uri) {
    const file = this._workFile(uri);
    if (file) {
      let s;
      try { s = await fs.promises.stat(file); } catch (_) { throw vscode.FileSystemError.FileNotFound(uri); }
      return { type: vscode.FileType.File, ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size, permissions: vscode.FilePermission.Readonly };
    }
    const d = await this._read(uri);
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: d.length, permissions: vscode.FilePermission.Readonly };
  }

  readDirectory() { return []; }
  async readFile(uri) {
    const file = this._workFile(uri);
    if (!file) return this._read(uri);
    this._follow(uri, file);
    try { return new Uint8Array(await fs.promises.readFile(file)); } catch (_) { throw vscode.FileSystemError.FileNotFound(uri); }
  }
  createDirectory() { throw vscode.FileSystemError.NoPermissions(); }
  writeFile() { throw vscode.FileSystemError.NoPermissions(); }
  delete() { throw vscode.FileSystemError.NoPermissions(); }
  rename() { throw vscode.FileSystemError.NoPermissions(); }
}

/**
 * `uri` with the drive letter in both cases. VS Code passes a Windows path to the provider in either case ("/C:/…"
 * when it asks for a watch, "/c:/…" for the open document) and, the provider being case sensitive, a change event
 * reaches the document only when its path is spelled exactly the same.
 */
function driveCases(uri) {
  const m = /^\/([a-zA-Z]):/.exec(uri.path);
  if (!m) return [uri];
  const other = m[1] === m[1].toLowerCase() ? m[1].toUpperCase() : m[1].toLowerCase();
  return [uri, uri.with({ path: '/' + other + uri.path.slice(2) })];
}

module.exports = { GitFs, SCHEME, driveCases };
