'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const store = require('../core/store');
const { isInside } = require('../core/service');

/**
 * Worktree files with unsaved edits in this window.
 * - published to store (unsaved/<pid>.json) so that svnwt (also the MCP server, another process) does not rebase
 *   the worktree under them (Service._assertNoUnsaved)
 * - the file's size/mtime when the edits started is kept: if the file changes on disk meanwhile (rebase by an older
 *   svnwt, git in a terminal, another program), the editor and the task diff show the old content plus the edits,
 *   so the SVN side's new lines look deleted and saving fails ("content of the file is newer"). That is reported.
 */
let service = null;
let log = () => {};
const open = new Map(); // uri -> { doc, fsPath, taskId, mtimeMs, size, warned }
const notOurs = new Set(); // uri strings of dirty documents outside every worktree

const stat = (p) => { try { const s = fs.statSync(p); return { mtimeMs: s.mtimeMs, size: s.size }; } catch (_) { return { mtimeMs: 0, size: -1 }; } };
const publish = () => store.writeUnsaved([...open.values()].map((v) => v.fsPath));

/** { taskId } for a task worktree file, { taskId: null, scopeId } for a file of a scope's SVN working copy. */
function ownerOf(uri) {
  if (uri.scheme !== 'file') return null;
  try {
    const f = service.findByPath(uri.fsPath);
    if (f && f.location === 'worktree') return { taskId: f.task.id };
    if (f && f.location === 'svn') return { taskId: null, scopeId: f.scope.id };
    // outside every scope folder but in the same working copy (로컬 반영 / 커밋 준비 act on the whole working copy)
    for (const s of service.listScopes()) {
      const sc = service.resolveScope(s.id);
      if (isInside(uri.fsPath, sc.wcRoot || sc.svnPath)) return { taskId: null, scopeId: sc.id };
    }
  } catch (_) { /* not ours */ }
  return null;
}

function update(doc) {
  const k = doc.uri.toString();
  if (doc.isDirty && !doc.isClosed) {
    if (open.has(k) || notOurs.has(k)) return;
    const o = ownerOf(doc.uri);
    if (!o) { notOurs.add(k); return; }
    open.set(k, { doc, fsPath: doc.uri.fsPath, taskId: o.taskId, scopeId: o.scopeId || null, ...stat(doc.uri.fsPath), warned: null });
    publish();
  } else {
    notOurs.delete(k);
    if (open.delete(k)) publish();
  }
}

function track(ctx, svc, logger) {
  service = svc;
  if (logger) log = logger;
  for (const d of vscode.workspace.textDocuments) update(d);
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => update(e.document)),
    vscode.workspace.onDidSaveTextDocument((d) => update(d)),
    vscode.workspace.onDidCloseTextDocument((d) => { const k = d.uri.toString(); notOurs.delete(k); if (open.delete(k)) publish(); }),
    { dispose: () => store.writeUnsaved([]) },
  );
}

/** This window's documents with unsaved edits in the task's worktree. */
function docsOf(taskId) {
  return [...open.values()].filter((v) => v.taskId === taskId && !v.doc.isClosed && v.doc.isDirty).map((v) => v.doc);
}

/** This window's unsaved documents among absolute paths (an UNSAVED error's `paths`). */
function docsAt(paths) {
  const want = new Set((paths || []).map((p) => path.resolve(p).toLowerCase()));
  return [...open.values()].filter((v) => want.has(path.resolve(v.fsPath).toLowerCase()) && !v.doc.isClosed && v.doc.isDirty).map((v) => v.doc);
}

/** Unsaved documents whose file changed on disk after the edits started (optionally: of one task / one file). */
function stale({ taskId, uri } = {}) {
  const out = [];
  for (const [k, v] of open) {
    if ((taskId && v.taskId !== taskId) || (uri && k !== uri.toString())) continue;
    const s = stat(v.fsPath);
    if (s.mtimeMs !== v.mtimeMs || s.size !== v.size) out.push(Object.assign(v, { now: s }));
  }
  return out;
}

/** Tell the user about stale unsaved documents (once per change on disk). `force`: also those already reported. */
async function warnStale(filter = {}, { force = false } = {}) {
  const list = stale(filter).filter((v) => force || v.warned !== `${v.now.mtimeMs}:${v.now.size}`);
  for (const v of list) {
    v.warned = `${v.now.mtimeMs}:${v.now.size}`;
    let label = ' (SVN working copy)';
    if (v.taskId) { try { const t = service.resolveTask(v.taskId).task; label = ` (#${t.no})`; } catch (_) { label = ''; } }
    const name = path.basename(v.fsPath);
    log(`저장하지 않은 편집 중 디스크 파일이 바뀜: ${v.fsPath}`);
    vscode.window.showWarningMessage(
      `${name}${label}: 저장하지 않은 편집이 있는 동안 디스크의 파일이 바뀌었습니다 (rebase·로컬 반영·svn update 등). 편집기와 diff 는 바뀌기 전 내용에 편집을 더한 것이라 새로 들어온 줄이 지워진 것처럼 보이고, 덮어써 저장하면 실제로 지워집니다.`,
      '저장된 파일과 비교', '편집 버리고 다시 읽기',
    ).then(async (a) => {
      if (!a || v.doc.isClosed) return;
      // both commands work on the active editor: show the file in a tab of its own (the diff side does not count).
      // workbench.action.files.revert would prefer whatever is selected in a list (the svnwt tree …) over it.
      const k = v.doc.uri.toString();
      const hadTab = vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputText && t.input.uri.toString() === k));
      await vscode.window.showTextDocument(v.doc, { preview: false });
      if (a === '저장된 파일과 비교') { await vscode.commands.executeCommand('workbench.files.action.compareWithSaved'); return; }
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor'); // the diff shows the file again
      if (hadTab) await vscode.window.showTextDocument(v.doc, { preview: false });
    });
  }
  return list.length;
}

module.exports = { track, docsOf, docsAt, stale, warnStale };
