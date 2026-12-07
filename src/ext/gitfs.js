'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const SCHEME = 'svnwt-git';

/**
 * Read-only file system exposing git blobs: svnwt-git:/<scopeId>/<rev>/<rel path>
 * rev "empty" => empty file (added/deleted side of a diff).
 * Second form (uriBeside): the path of the file on the other side of a diff, the blob in the query. The multi-file
 * diff editor compares the two paths: different ones are shown as a rename ("R", both paths, the old one struck out).
 * Third form (uriWork): a task's worktree file as it is on disk, read-only. The right side of a task diff until
 * the user turns on the edit mode (then the diff is opened on the file itself). Read from disk on every request and
 * watched, so the diff follows what the agent writes.
 * Using a FileSystemProvider (bytes) lets VS Code apply its own encoding detection (CP949/UTF-8).
 */
class GitFs {
  constructor(service) {
    this.service = service;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeFile = this._emitter.event;
    this.cache = new Map();
    this.bytes = 0;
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

  /**
   * Blobs never change. A worktree file: its folder is watched (git and editors replace a file by renaming a new
   * one over it, which a watch on the file itself loses), one event per burst of writes.
   */
  watch(uri) {
    let file = null;
    try { file = this._workFile(uri); } catch (_) { /* task gone */ }
    if (!file) return new vscode.Disposable(() => {});
    const name = path.basename(file).toLowerCase();
    let timer = null;
    let w = null;
    try {
      w = fs.watch(path.dirname(file), { persistent: false }, (_ev, changed) => {
        if (changed && String(changed).toLowerCase() !== name) return;
        clearTimeout(timer);
        timer = setTimeout(() => this._emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]), 150);
      });
      w.on('error', () => {});
    } catch (_) { /* folder gone: nothing to watch */ }
    return new vscode.Disposable(() => { clearTimeout(timer); if (w) try { w.close(); } catch (_) { /* closed */ } });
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
    try { return new Uint8Array(await fs.promises.readFile(file)); } catch (_) { throw vscode.FileSystemError.FileNotFound(uri); }
  }
  createDirectory() { throw vscode.FileSystemError.NoPermissions(); }
  writeFile() { throw vscode.FileSystemError.NoPermissions(); }
  delete() { throw vscode.FileSystemError.NoPermissions(); }
  rename() { throw vscode.FileSystemError.NoPermissions(); }
}

module.exports = { GitFs, SCHEME };
