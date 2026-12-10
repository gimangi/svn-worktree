'use strict';
/**
 * Go to definition, find references, hover and type colours in the documents of a task diff.
 *
 * A language server works on the files of the project it has loaded: the SVN working copy the window is open on. The
 * two sides of a task diff are svnwt-git: documents (a git blob, the worktree file read-only), and the worktree is a
 * second copy of the project in another folder: the server knows neither, so F12 / Shift+F12 found nothing there and
 * names had the plain grammar colours only (OmniSharp, tsserver and others give semantic colours to file: documents).
 *
 * Here the question is passed on to a file the server does know, the same file of the SVN working copy (or the
 * worktree file itself where that is the one in the workspace), and the answer is brought back:
 * - the position goes through the equal lines of the two texts (src/core/lineMap.js); on a changed line the same
 *   identifier is looked up in the lines facing the change
 * - an answer inside the scope's working copy becomes the same place in the task's worktree: its read-only view from a
 *   read-only document (so the next F12 from there works too), the file itself from a file in the edit mode
 * - what the task adds is not in the working copy until 로컬 반영: such names are answered by the worktree file alone,
 *   which a server that has not loaded it resolves poorly
 *
 * Worktree files opened as files (편집 모드) get definitions, references and hovers the same way, only where the server
 * itself has nothing. No git or svn process anywhere here: file reads and requests to the language server.
 */
const fs = require('fs');
const path = require('path');
const lineMap = require('../core/lineMap');
const { GitFs, SCHEME } = require('./gitfs');

const RETRY_MS = [3000, 10000, 30000, 90000]; // semantic colours: the language server may still be loading the project
const SETTLE_MS = 20000; // one more look after the first colours: a server answers with less while it loads

function createCodeNav({ vscode, service, isInside, log = () => {} }) {
  const enabled = () => { try { return vscode.workspace.getConfiguration('svnwt').get('diffCodeNavigation') !== false; } catch (_) { return true; } };
  const exists = (f) => { try { return fs.statSync(f).isFile(); } catch (_) { return false; } };
  const inWorkspace = (f) => { try { return !!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(f)); } catch (_) { return false; } };
  const sameFile = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  // a server spells a path its own way (drive letter, folder case): files are compared as Windows does
  const sameUri = (a, b) => (a.scheme === 'file' && b.scheme === 'file' ? sameFile(a.fsPath, b.fsPath) : a.toString() === b.toString());
  const relOf = (dir, f) => path.relative(dir, f).split(path.sep).join('/');
  const join = (dir, rel) => path.join(dir, ...String(rel).split('/'));
  /** `file` below `dir` as the disk spells it: a path that came from a server may differ in case, and a document is one per spelling. */
  const trueRel = (dir, file) => {
    try {
      const d = fs.realpathSync.native(dir);
      const f = fs.realpathSync.native(file);
      if (f.toLowerCase().startsWith(d.toLowerCase() + path.sep)) return relOf(d, f);
    } catch (_) { /* not there: as given */ }
    return relOf(dir, path.resolve(file));
  };
  const lineOf = (doc) => (i) => (i >= 0 && i < doc.lineCount ? doc.lineAt(i).text : '');
  const toRange = (r) => new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);

  // ---------------------------------------------------------------- which file a document is
  let roots = null;
  let rootsAt = 0;
  /** Worktree folders of the live tasks. Asked on every hover in any file: kept for a few seconds. */
  function worktrees() {
    if (roots && Date.now() - rootsAt < 5000) return roots;
    roots = [];
    try {
      for (const t of service.listTasks()) if (t.workPath) roots.push({ dir: path.resolve(t.workPath).toLowerCase() + path.sep, task: t });
    } catch (_) { /* no scope yet */ }
    rootsAt = Date.now();
    return roots;
  }
  function worktreeOf(fsPath) {
    const p = path.resolve(fsPath).toLowerCase();
    const hit = worktrees().find((r) => p.startsWith(r.dir));
    if (!hit) return null;
    try { return { task: hit.task, scope: service.resolveScope(hit.task.scopeId), rel: relOf(hit.task.workPath, path.resolve(fsPath)) }; } catch (_) { return null; }
  }
  /** The task whose diff shows a git blob (the left side): from the tab's other side, or from the path the blob borrowed. */
  function taskOfBlob(uri) {
    try {
      if (uri.query && /^\/[a-zA-Z]:\//.test(uri.path)) { // GitFs.uriBeside: the path of the worktree file it is compared with
        const w = worktreeOf(vscode.Uri.file(uri.path).fsPath);
        if (w) return w.task;
      }
      const key = uri.toString();
      for (const g of vscode.window.tabGroups.all) {
        for (const t of g.tabs) {
          const inp = t.input;
          if (!(inp instanceof vscode.TabInputTextDiff) || inp.original.toString() !== key) continue;
          const mod = inp.modified;
          if (mod.scheme === SCHEME) { const p = GitFs.parse(mod); if (p.work) return service.resolveTask(p.work).task; }
          if (mod.scheme === 'file') { const w = worktreeOf(mod.fsPath); if (w) return w.task; }
        }
      }
    } catch (_) { /* no task: answers stay in the working copy */ }
    return null;
  }
  /**
   * { view, scope, task, rel } of a document of ours, else null. view: an svnwt-git: document (read-only); otherwise a
   * worktree file. task: the live task it belongs to, null for a blob of no known task.
   */
  function sourceOf(doc) {
    const uri = doc.uri;
    try {
      if (uri.scheme === SCHEME) {
        const p = GitFs.parse(uri);
        if (!p.rel || p.rev === 'empty') return null;
        const scope = service.resolveScope(p.scopeId);
        const task = p.work ? service.resolveTask(p.work).task : taskOfBlob(uri);
        return { view: true, scope, task: task && task.status !== 'archived' && task.workPath ? task : null, rel: p.rel };
      }
      if (uri.scheme === 'file') {
        const w = worktreeOf(uri.fsPath);
        return w ? { view: false, scope: w.scope, task: w.task, rel: w.rel } : null;
      }
    } catch (_) { /* a scope or task that is gone */ }
    return null;
  }
  /**
   * The files to ask in turn. A read-only document: the SVN working copy file and the worktree file, the one inside
   * the workspace first (the working copy on a tie). A worktree file: the working copy file, when the workspace has it.
   */
  function targetsOf(src) {
    const list = [];
    const svn = join(src.scope.svnPath, src.rel);
    if (exists(svn)) list.push({ kind: 'svn', file: svn, known: inWorkspace(svn) });
    if (!src.view) return list.filter((t) => t.known);
    const work = src.task ? join(src.task.workPath, src.rel) : null;
    if (work && exists(work)) list.push({ kind: 'work', file: work, known: inWorkspace(work) });
    return list.sort((a, b) => Number(b.known) - Number(a.known));
  }

  // ---------------------------------------------------------------- positions
  const maps = new Map(); // (document, version) x (document, version) -> equal lines; most recently used last
  function mapOf(doc, tdoc) {
    const key = `${doc.uri.toString()}\n${doc.version}\n${tdoc.uri.toString()}\n${tdoc.version}`;
    let m = maps.get(key);
    if (m) { maps.delete(key); maps.set(key, m); return m; }
    m = lineMap.build(doc.getText(), tdoc.getText());
    maps.set(key, m);
    if (maps.size > 24) maps.delete(maps.keys().next().value);
    return m;
  }
  /** A range of the asked file in the document, null when its line is not in the document. */
  function rangeBack(q, range, { exact = false } = {}) {
    if (!range) return null;
    const r = lineMap.mapRange(q.map, range, 'b', lineOf(q.tdoc), lineOf(q.doc));
    return r && (r.exact || !exact) ? toRange(r) : null;
  }

  const passing = new Set(); // worktree files being asked for a read-only document: their own providers stay out
  /**
   * Ask `command` at the place of (doc, pos) in the first file that has an answer.
   * → { doc, src, target, tdoc, map, cache, list } or null.
   */
  async function ask(doc, pos, command, token, extra = []) {
    if (!enabled()) return null;
    const src = sourceOf(doc);
    if (!src) return null;
    for (const target of targetsOf(src)) {
      if (token && token.isCancellationRequested) return null;
      let tdoc;
      try { tdoc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file)); } catch (_) { continue; }
      const map = mapOf(doc, tdoc);
      const p = lineMap.mapPos(map, pos.line, pos.character, 'a', lineOf(doc), lineOf(tdoc));
      if (!p) continue;
      const key = target.file.toLowerCase();
      const mine = target.kind === 'work' && !passing.has(key);
      if (mine) passing.add(key);
      let res;
      try { res = await vscode.commands.executeCommand(command, tdoc.uri, new vscode.Position(p.line, p.character), ...extra); } catch (e) { log(`코드 탐색 ${command}: ${e.message}`); continue; } finally { if (mine) passing.delete(key); }
      const list = (Array.isArray(res) ? res : res ? [res] : []).filter(Boolean);
      if (list.length) return { doc, src, target, tdoc, map, cache: new Map(), list };
    }
    return null;
  }

  /**
   * Where a range of one file is in another version of it, by the files on disk. Their bytes are compared line by
   * line (whatever the encoding: equal lines are equal bytes), so no document is opened for a file of a long list of
   * references. On a changed line the column is that of the bytes, off by the non-ASCII characters before it.
   */
  async function between(q, from, to, range) {
    const key = `${from}\n${to}`.toLowerCase();
    let m = q.cache.get(key);
    if (m === undefined) {
      m = null;
      try {
        const [a, b] = await Promise.all([fs.promises.readFile(from), fs.promises.readFile(to)]);
        if (a.equals(b)) m = { same: true };
        else {
          const al = lineMap.splitLines(a.toString('latin1'));
          const bl = lineMap.splitLines(b.toString('latin1'));
          m = { same: false, map: lineMap.build(al, bl), al, bl };
        }
      } catch (_) { /* unreadable: the answer stays where it is */ }
      q.cache.set(key, m);
    }
    if (!m) return null;
    if (m.same) return range;
    const r = lineMap.mapRange(m.map, range, 'a', (i) => m.al[i] || '', (i) => m.bl[i] || '');
    return r ? toRange(r) : null;
  }

  /** A place the language server answered with, as the user of `q.doc` should see it: { uri, range }. */
  async function back(q, uri, range) {
    const asIs = { uri, range };
    if (!uri || !range) return asIs;
    if (sameUri(uri, q.tdoc.uri)) {
      const r = rangeBack(q, range);
      return r ? { uri: q.doc.uri, range: r } : asIs;
    }
    const { scope, task } = q.src;
    if (uri.scheme !== 'file' || !task) return asIs;
    const f = uri.fsPath;
    if (q.target.kind === 'work') { // the worktree answered: its files stay read-only from a read-only document
      if (!q.src.view || !isInside(f, task.workPath)) return asIs;
      const rel = trueRel(task.workPath, f);
      return { uri: GitFs.uriWork(scope.id, task.id, rel, join(task.workPath, rel)), range };
    }
    if (!isInside(f, scope.svnPath)) return asIs;
    const given = join(task.workPath, relOf(scope.svnPath, path.resolve(f)));
    if (sameFile(given, task.workPath) || !exists(given)) return asIs;
    const rel = trueRel(task.workPath, given);
    const work = join(task.workPath, rel);
    const r = await between(q, f, work, range);
    if (!r) return asIs;
    // the file the question came from: that document, not a second one on the same file
    if (!q.src.view && sameFile(work, q.doc.uri.fsPath)) return { uri: q.doc.uri, range: r };
    if (q.src.view && rel === q.src.rel && GitFs.parse(q.doc.uri).work) return { uri: q.doc.uri, range: r };
    return { uri: q.src.view ? GitFs.uriWork(scope.id, task.id, rel, work) : vscode.Uri.file(work), range: r };
  }

  async function locations(q) {
    const out = [];
    for (const x of q.list) {
      if (x.targetUri) { // LocationLink
        const at = await back(q, x.targetUri, x.targetSelectionRange || x.targetRange);
        const same = at.uri === x.targetUri;
        out.push({
          originSelectionRange: rangeBack(q, x.originSelectionRange, { exact: true }) || undefined,
          targetUri: at.uri, targetRange: same ? x.targetRange : at.range, targetSelectionRange: same ? (x.targetSelectionRange || x.targetRange) : at.range,
        });
      } else if (x.uri) {
        const at = await back(q, x.uri, x.range);
        out.push(new vscode.Location(at.uri, at.range));
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- providers
  const probing = new Set(); // (command, file, position) asked to the other providers: ours answers nothing meanwhile
  const probeKey = (command, doc, pos) => `${command}\n${doc.uri.toString()}\n${pos.line}:${pos.character}`;
  /** Do the other providers have an answer for a worktree file (the language server may have loaded it)? */
  async function othersHave(command, doc, pos) {
    const key = probeKey(command, doc, pos);
    probing.add(key);
    try {
      const res = await vscode.commands.executeCommand(command, doc.uri, pos);
      return Array.isArray(res) && res.some((x) => x && (x.uri || x.targetUri || (x.contents && [].concat(x.contents).length)));
    } catch (_) { return false; } finally { probing.delete(key); }
  }
  /**
   * May our provider answer for this document? A read-only document: always. A worktree file: not while it is being
   * asked on behalf of another document, and for `firstOthers` only when no other provider has an answer.
   */
  async function mayAnswer(command, doc, pos, firstOthers) {
    if (doc.uri.scheme === SCHEME) return true;
    if (probing.has(probeKey(command, doc, pos)) || passing.has(doc.uri.fsPath.toLowerCase())) return false;
    if (!worktreeOf(doc.uri.fsPath) || !enabled()) return false;
    return !firstOthers || !(await othersHave(command, doc, pos));
  }

  const locationProvider = (command, firstOthers) => async (doc, pos, token) => {
    try {
      if (!(await mayAnswer(command, doc, pos, firstOthers))) return null;
      const q = await ask(doc, pos, command, token);
      return q ? locations(q) : null;
    } catch (e) { log(`코드 탐색 ${command}: ${e.message}`); return null; }
  };
  const definition = locationProvider('vscode.executeDefinitionProvider', true);
  const typeDefinition = locationProvider('vscode.executeTypeDefinitionProvider', true);
  const implementation = locationProvider('vscode.executeImplementationProvider', true);
  const declaration = locationProvider('vscode.executeDeclarationProvider', true);
  // references: a server that has not loaded the worktree still finds the ones in the same file. Both lists are
  // shown, VS Code leaves out the places they share
  const references = locationProvider('vscode.executeReferenceProvider', false);

  async function hover(doc, pos, token) {
    const command = 'vscode.executeHoverProvider';
    try {
      if (!(await mayAnswer(command, doc, pos, true))) return null;
      const q = await ask(doc, pos, command, token);
      if (!q) return null;
      const contents = [];
      let range = null;
      for (const h of q.list) {
        for (const c of [].concat(h.contents || [])) if (c) contents.push(c);
        if (!range) range = rangeBack(q, h.range, { exact: true });
      }
      return contents.length ? new vscode.Hover(contents, range || undefined) : null;
    } catch (e) { log(`코드 탐색 hover: ${e.message}`); return null; }
  }

  async function highlights(doc, pos, token) {
    try {
      const q = await ask(doc, pos, 'vscode.executeDocumentHighlights', token);
      if (!q) return null;
      const out = [];
      for (const h of q.list) { const r = rangeBack(q, h.range, { exact: true }); if (r) out.push(new vscode.DocumentHighlight(r, h.kind)); }
      return out;
    } catch (e) { log(`코드 탐색 highlight: ${e.message}`); return null; }
  }

  // ---------------------------------------------------------------- semantic colours (read-only documents)
  // A provider is registered with the legend its tokens are encoded in, and each language server has its own: one
  // registration per legend seen, made when the first document of that language is opened.
  const legends = new Map(); // JSON of the legend -> { emitter, registration }
  const recent = new Map(); // document -> { version, at, promise }: one request serves every registration
  const subscriptions = [];
  const timers = new Set();
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); if (t.unref) t.unref(); timers.add(t); };

  /** The tokens of a read-only document from the first file that has some: { key, data } or null. */
  async function fetchTokens(doc) {
    if (!enabled() || doc.uri.scheme !== SCHEME) return null;
    const src = sourceOf(doc);
    if (!src) return null;
    for (const target of targetsOf(src)) {
      try {
        const tdoc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file));
        const legend = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokensLegend', tdoc.uri);
        if (!legend || !Array.isArray(legend.tokenTypes)) continue;
        const tokens = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', tdoc.uri);
        if (!tokens || !tokens.data || !tokens.data.length) continue;
        const data = lineMap.mapTokens(tokens.data, mapOf(doc, tdoc), 'b');
        return { key: provide(legend), data };
      } catch (e) { log(`코드 탐색 색: ${e.message}`); }
    }
    return null;
  }
  function tokensOf(doc, fresh) {
    const key = doc.uri.toString();
    const hit = recent.get(key);
    if (!fresh && hit && hit.version === doc.version && Date.now() - hit.at < 1000) return hit.promise;
    const entry = { version: doc.version, at: Date.now(), promise: fetchTokens(doc).catch(() => null) };
    recent.set(key, entry);
    if (recent.size > 50) recent.delete(recent.keys().next().value);
    return entry.promise;
  }
  /** The registration for a legend (made on first sight): its key. */
  function provide(legend) {
    const types = legend.tokenTypes.slice();
    const mods = (legend.tokenModifiers || []).slice();
    const key = JSON.stringify([types, mods]);
    if (legends.has(key)) return key;
    const emitter = new vscode.EventEmitter();
    const registration = vscode.languages.registerDocumentSemanticTokensProvider({ scheme: SCHEME }, {
      onDidChangeSemanticTokens: emitter.event,
      provideDocumentSemanticTokens: async (doc) => {
        const r = await tokensOf(doc);
        return r && r.key === key ? new vscode.SemanticTokens(r.data) : null;
      },
    }, new vscode.SemanticTokensLegend(types, mods));
    legends.set(key, { emitter, registration });
    return key;
  }
  const refresh = (key) => { const l = legends.get(key); if (l) l.emitter.fire(); };
  /**
   * A read-only document was opened: get its colours once, which registers the provider for its language. While the
   * server has nothing yet (still loading the project) try again a few times, then look once more.
   */
  async function prime(doc, attempt = 0) {
    if (doc.isClosed || doc.uri.scheme !== SCHEME || !enabled()) return;
    const r = await tokensOf(doc, attempt > 0);
    if (r) {
      if (attempt > 0) refresh(r.key);
      later(SETTLE_MS, () => { if (!doc.isClosed) { recent.delete(doc.uri.toString()); refresh(r.key); } });
      return;
    }
    if (attempt < RETRY_MS.length) later(RETRY_MS[attempt], () => { prime(doc, attempt + 1).catch(() => {}); });
  }

  function start(ctx) {
    const L = vscode.languages;
    const selectors = [{ scheme: SCHEME }, { scheme: 'file' }];
    for (const sel of selectors) {
      subscriptions.push(
        L.registerDefinitionProvider(sel, { provideDefinition: definition }),
        L.registerTypeDefinitionProvider(sel, { provideTypeDefinition: typeDefinition }),
        L.registerImplementationProvider(sel, { provideImplementation: implementation }),
        L.registerReferenceProvider(sel, { provideReferences: references }),
        L.registerHoverProvider(sel, { provideHover: hover }),
      );
      if (L.registerDeclarationProvider) subscriptions.push(L.registerDeclarationProvider(sel, { provideDeclaration: declaration }));
    }
    subscriptions.push(L.registerDocumentHighlightProvider({ scheme: SCHEME }, { provideDocumentHighlights: highlights }));
    subscriptions.push(vscode.workspace.onDidOpenTextDocument((doc) => { prime(doc).catch(() => {}); }));
    for (const doc of vscode.workspace.textDocuments) prime(doc).catch(() => {});
    const all = { dispose };
    if (ctx) ctx.subscriptions.push(all);
    return all;
  }
  function dispose() {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const s of subscriptions.splice(0)) { try { s.dispose(); } catch (_) { /* ignore */ } }
    for (const l of legends.values()) { try { l.registration.dispose(); l.emitter.dispose(); } catch (_) { /* ignore */ } }
    legends.clear();
  }

  return { start, dispose, sourceOf, targetsOf, definition, typeDefinition, implementation, declaration, references, hover, highlights, tokensOf, prime, legends };
}

module.exports = { createCodeNav };
