'use strict';
/**
 * 보관본: the working-copy content svnwt took away and kept (service.listSaved): changes a 로컬 반영 / 커밋 준비
 * could not put back, what a changelist overwrote, changes thrown away. Listed under the scope in the task tree;
 * a file opens as a diff against the working copy, and goes back with one click.
 */
const fs = require('fs');
const path = require('path');

const SCHEME = 'svnwt-saved';
const KIND = { test: '로컬 반영', commit: '커밋 준비', overwrite: 'changelist 만들기', discard: '변경 버리기', replaced: '보관본 꺼내기', live: '자동 반영' };
const KIND_TIP = {
  test: '로컬 반영을 되돌릴 때 원래 자리로 돌려놓지 못한 로컬 변경',
  commit: '커밋 준비를 끝낼 때 원래 자리로 돌려놓지 못한 로컬 변경',
  overwrite: 'changelist를 만들 때 작업 내용으로 덮어쓴 파일의 원래 내용',
  discard: '버린 로컬 변경',
  replaced: '보관본을 꺼낼 때 덮어쓴 working copy 내용',
  live: '자동 반영에서 뺄 때 working copy에서 고쳐져 있던 작업 파일',
};
const ITEM_ICON = { added: 'diff-added', unversioned: 'diff-added', deleted: 'diff-removed', missing: 'diff-removed' };

const pad = (n) => String(n).padStart(2, '0');
function shortTime(s) {
  const d = s ? new Date(s) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const setLabel = (s) => `${s.task && s.task.no ? `#${s.task.no} ` : ''}${KIND[s.kind] || s.kind}`;

function createSaved({ vscode, service, refreshAll, log, saveUnsavedFor }) {
  /** Read-only view of a saved copy: svnwt-saved:/<path in the working copy>?<copy>. The path gives the language. */
  class SavedFs {
    constructor() { this._e = new vscode.EventEmitter(); this.onDidChangeFile = this._e.event; }
    _file(uri) { return decodeURIComponent(uri.query); }
    watch() { return new vscode.Disposable(() => {}); }
    stat(uri) {
      try { const s = fs.statSync(this._file(uri)); return { type: vscode.FileType.File, ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size }; } catch (_) { throw vscode.FileSystemError.FileNotFound(uri); }
    }
    readDirectory() { return []; }
    readFile(uri) { try { return new Uint8Array(fs.readFileSync(this._file(uri))); } catch (_) { throw vscode.FileSystemError.FileNotFound(uri); } }
    createDirectory() { throw vscode.FileSystemError.NoPermissions(); }
    writeFile() { throw vscode.FileSystemError.NoPermissions(); }
    delete() { throw vscode.FileSystemError.NoPermissions(); }
    rename() { throw vscode.FileSystemError.NoPermissions(); }
  }
  const savedUri = (f) => vscode.Uri.from({ scheme: SCHEME, path: '/' + f.path, query: encodeURIComponent(f.copy) });

  // ---------------------------------------------------------------- tree
  /** The "보관본" row under a scope, only when there is one (no file read: a readdir per folder). */
  function scopeNode(scope) {
    let n = 0;
    try { n = service.savedCount(scope.id); } catch (_) { return null; }
    if (!n) return null;
    const it = new vscode.TreeItem('보관본', vscode.TreeItemCollapsibleState.Collapsed);
    it.description = `${n}개`;
    it.tooltip = 'svnwt가 working copy에서 치우면서 보관한 로컬 변경. 파일을 열어 지금 working copy와 비교';
    it.iconPath = new vscode.ThemeIcon('inbox');
    it.contextValue = 'savedRoot';
    it.id = 'saved:' + scope.id;
    return { kind: 'saved', scope, item: it };
  }

  function children(el) {
    if (el.kind === 'saved') {
      return service.listSaved(el.scope.id).map((s) => {
        const it = new vscode.TreeItem(setLabel(s), vscode.TreeItemCollapsibleState.Collapsed);
        it.description = [shortTime(s.at), s.files.length ? `파일 ${s.files.length}개` : ''].filter(Boolean).join(' · ');
        it.tooltip = new vscode.MarkdownString([
          `**${setLabel(s)}**${s.task && s.task.title ? ` ${s.task.title}` : ''}`, '',
          KIND_TIP[s.kind] || '', '', `- 시각: ${s.at ? new Date(s.at).toLocaleString() : '-'}`, `- 폴더: \`${s.dir}\``,
        ].join('\n'));
        it.iconPath = new vscode.ThemeIcon('archive');
        it.contextValue = s.files.length ? 'savedSet' : 'savedSet.legacy';
        it.id = `saved:${el.scope.id}:${s.id}`;
        return { kind: 'savedSet', scope: el.scope, set: s, item: it };
      });
    }
    if (el.kind === 'savedSet') {
      const s = el.set;
      const out = s.files.map((f) => {
        const it = new vscode.TreeItem(path.posix.basename(f.path));
        const dir = path.posix.dirname(f.path);
        it.description = [dir === '.' ? '' : dir, f.edited ? '반영 중 수정' : '', f.copy ? '' : '삭제'].filter(Boolean).join(' · ');
        it.tooltip = `${f.path}\n\n보관본과 지금 working copy 비교`;
        it.iconPath = new vscode.ThemeIcon(ITEM_ICON[f.item] || 'diff-modified');
        it.contextValue = 'savedFile';
        const node = { kind: 'savedFile', scope: el.scope, set: s, file: f, item: it };
        it.command = { command: 'svnwt.saved.diff', title: '비교', arguments: [node] };
        return node;
      });
      if (s.legacy) {
        // kept by an older version: the copies have no file names, only the folder can show them
        const it = new vscode.TreeItem('보관 폴더 열기');
        it.description = '이전 버전이 저장한 파일 포함';
        it.iconPath = new vscode.ThemeIcon('folder-opened');
        it.command = { command: 'revealFileInOS', title: '폴더 열기', arguments: [vscode.Uri.file(s.dir)] };
        out.push({ kind: 'hint', item: it });
        if (s.diff) {
          const d = new vscode.TreeItem('working-copy.diff');
          d.description = '빼 두기 전 전체 diff';
          d.iconPath = new vscode.ThemeIcon('diff');
          d.command = { command: 'vscode.open', title: '열기', arguments: [vscode.Uri.file(s.diff), { preview: true }] };
          out.push({ kind: 'hint', item: d });
        }
      }
      return out;
    }
    return null;
  }

  // ---------------------------------------------------------------- actions
  async function openDiff(scopeId, f) {
    const scope = service.resolveScope(scopeId);
    const wc = path.join(scope.svnPath, ...f.path.split('/'));
    const name = path.posix.basename(f.path);
    if (!f.copy) return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(wc), { preview: true });
    if (!fs.existsSync(wc)) return vscode.commands.executeCommand('vscode.open', savedUri(f), { preview: true });
    return vscode.commands.executeCommand('vscode.diff', savedUri(f), vscode.Uri.file(wc), `${name}: 보관본 ↔ working copy`, { preview: true });
  }

  /** Restore files of a set (all: paths null). Conflicts: ask once, overwrite keeps the current content as a 보관본. */
  async function restore(scopeId, set, paths = null) {
    let r = await service.restoreSaved(scopeId, set.id, paths);
    refreshAll();
    if (r.conflicts.length) {
      const a = await vscode.window.showWarningMessage(`파일 ${r.conflicts.length}개는 지금 working copy 내용과 겹쳐 꺼내지 않았습니다.`, {
        modal: true,
        detail: `${r.conflicts.join('\n')}\n\n덮어쓰면 지금 내용은 새 보관본으로 남깁니다.`,
      }, '덮어쓰기', '비교');
      if (a === '비교') {
        const f = set.files.find((x) => x.path === r.conflicts[0]);
        if (f) await openDiff(scopeId, f);
      } else if (a === '덮어쓰기') {
        const again = await service.restoreSaved(scopeId, set.id, r.conflicts, { force: true });
        refreshAll();
        r = { ...again, restored: [...r.restored, ...again.restored], same: [...r.same, ...again.same], errors: [...r.errors, ...again.errors] };
      }
    }
    if (r.errors.length) vscode.window.showWarningMessage(`보관본을 꺼내다가 실패한 것이 있습니다: ${r.errors.join(' / ')}`);
    const n = r.restored.length;
    if (n) vscode.window.setStatusBarMessage(`$(check) 보관본 파일 ${n}개를 working copy에 꺼냈습니다${r.same.length ? ` (이미 같은 파일 ${r.same.length}개)` : ''}`, 6000);
    else if (r.same.length && !r.conflicts.length) vscode.window.setStatusBarMessage(`$(check) working copy에 이미 같은 내용이 있습니다 (파일 ${r.same.length}개)`, 6000);
    return r;
  }

  async function remove(scopeId, set) {
    const a = await vscode.window.showWarningMessage('보관본을 지울까요?', {
      modal: true, detail: `${setLabel(set)} · ${shortTime(set.at)}${set.files.length ? ` · 파일 ${set.files.length}개` : ''}\n지우면 되살릴 수 없습니다.`,
    }, '지우기');
    if (a !== '지우기') return;
    service.deleteSaved(scopeId, set.id);
    refreshAll();
  }

  /** Quick pick: the sets of every scope (or the one named), then the files of one; accept = 다시 꺼내기. */
  async function show(scopeId, setId) {
    const scopes = service.listScopes().filter((s) => !scopeId || s.id === scopeId);
    let pick = null;
    const all = scopes.flatMap((sc) => service.listSaved(sc.id).map((s) => ({ sc, s })));
    if (setId) pick = all.find((x) => x.s.id === setId) || null;
    if (!pick) {
      if (!all.length) { vscode.window.showInformationMessage('보관본이 없습니다.'); return; }
      pick = await vscode.window.showQuickPick(all.map((x) => ({
        label: `$(archive) ${setLabel(x.s)}`,
        description: [shortTime(x.s.at), x.s.files.length ? `파일 ${x.s.files.length}개` : '', scopes.length > 1 ? x.sc.id : ''].filter(Boolean).join(' · '),
        detail: x.s.files.slice(0, 4).map((f) => f.path).join(', ') + (x.s.files.length > 4 ? ` 외 ${x.s.files.length - 4}개` : ''),
        x,
      })), { title: '보관본', placeHolder: '꺼낼 보관본 선택' });
      if (!pick) return;
      pick = pick.x;
    }
    const { sc, s } = pick;
    if (!s.files.length) { vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(s.dir)); return; }
    const qp = vscode.window.createQuickPick();
    const diffBtn = { iconPath: new vscode.ThemeIcon('diff'), tooltip: 'working copy와 비교' };
    const trashBtn = { iconPath: new vscode.ThemeIcon('trash'), tooltip: '보관본 지우기' };
    const folderBtn = { iconPath: new vscode.ThemeIcon('folder-opened'), tooltip: '폴더 열기' };
    qp.title = `보관본: ${setLabel(s)} · ${shortTime(s.at)}`;
    qp.placeholder = '다시 꺼낼 파일 선택 (Enter)';
    qp.canSelectMany = true;
    qp.ignoreFocusOut = true;
    qp.buttons = [folderBtn, trashBtn];
    qp.items = s.files.map((f) => ({ label: path.posix.basename(f.path), description: [path.posix.dirname(f.path) === '.' ? '' : path.posix.dirname(f.path), f.edited ? '반영 중 수정' : '', f.copy ? '' : '삭제'].filter(Boolean).join(' · '), buttons: [diffBtn], f }));
    qp.selectedItems = qp.items;
    const done = new Promise((resolve) => {
      qp.onDidTriggerItemButton((e) => { openDiff(sc.id, e.item.f).catch((err) => log(`보관본 비교: ${err.message}`)); });
      qp.onDidTriggerButton((b) => {
        if (b === folderBtn) { vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(s.dir)); return; }
        qp.hide();
        resolve({ remove: true });
      });
      qp.onDidAccept(() => { const sel = qp.selectedItems.map((i) => i.f.path); qp.hide(); resolve({ paths: sel }); });
      qp.onDidHide(() => resolve(null));
    });
    qp.show();
    const r = await done;
    qp.dispose();
    if (!r) return;
    if (r.remove) { await remove(sc.id, s); return; }
    if (r.paths.length) await restore(sc.id, s, r.paths.length === s.files.length ? null : r.paths);
  }

  // ---------------------------------------------------------------- commands
  function start(ctx) {
    ctx.subscriptions.push(vscode.workspace.registerFileSystemProvider(SCHEME, new SavedFs(), { isReadonly: true, isCaseSensitive: true }));
    const reg = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
      for (let round = 0; ; round++) {
        try { return await fn(...args); } catch (e) {
          if (e && e.code === 'UNSAVED' && round === 0 && saveUnsavedFor) {
            const s = await saveUnsavedFor(e);
            if (s === 'saved') continue;
            if (s === 'cancelled') return undefined;
          }
          vscode.window.showErrorMessage(e.message);
          return undefined;
        }
      }
    }));
    reg('svnwt.saved.show', (a, b) => show(typeof a === 'string' ? a : (a && a.scope ? a.scope.id : undefined), typeof b === 'string' ? b : undefined));
    reg('svnwt.saved.diff', (node) => openDiff(node.scope.id, node.file));
    reg('svnwt.saved.restore', (node) => (node.kind === 'savedFile' ? restore(node.scope.id, node.set, [node.file.path]) : restore(node.scope.id, node.set)));
    reg('svnwt.saved.delete', (node) => remove(node.scope.id, node.set));
  }

  /** "보관본 보기" after a restore left something: the set of that folder. */
  function showFolder(scopeId, dir) {
    if (!dir) return show(scopeId);
    const parts = path.resolve(dir).split(path.sep);
    return show(scopeId, `${parts[parts.length - 2]}/${parts[parts.length - 1]}`);
  }

  return { start, scopeNode, children, show, showFolder, restore };
}

module.exports = { createSaved, SCHEME, KIND };
