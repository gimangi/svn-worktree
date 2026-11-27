'use strict';
const vscode = require('vscode');

const SCHEME = 'svnwt-git';

/**
 * Read-only file system exposing git blobs: svnwt-git:/<scopeId>/<rev>/<rel path>
 * rev "empty" => empty file (added/deleted side of a diff).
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

  _parse(uri) {
    const parts = uri.path.replace(/^\//, '').split('/');
    return { scopeId: parts[0], rev: parts[1], rel: parts.slice(2).join('/') };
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

  watch() { return new vscode.Disposable(() => {}); }

  async stat(uri) {
    const d = await this._read(uri);
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: d.length, permissions: vscode.FilePermission.Readonly };
  }

  readDirectory() { return []; }
  readFile(uri) { return this._read(uri); }
  createDirectory() { throw vscode.FileSystemError.NoPermissions(); }
  writeFile() { throw vscode.FileSystemError.NoPermissions(); }
  delete() { throw vscode.FileSystemError.NoPermissions(); }
  rename() { throw vscode.FileSystemError.NoPermissions(); }
}

module.exports = { GitFs, SCHEME };
