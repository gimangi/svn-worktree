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
 * - a line the task added (or a file it added) has no place in the working copy file: the worktree file is asked,
 *   which a server that has not loaded it resolves within that file at best. Then the name itself is looked up in what
 *   the server has loaded ("by name" below): the same name used the same way elsewhere in the working copy file, else
 *   the project's symbols of that name
 * - what the task adds is not in the working copy until 로컬 반영: such names are found in their own file only
 * - the scope keeps the real path of the working copy; a window that has it open under another one (subst drive,
 *   network drive, junction) gets the question with the path the window uses, the only one the server knows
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

  // ---------------------------------------------------------------- the spelling of a path
  // The scope has the real path of the working copy (src/core/service.js real()): a subst drive, a mapped network
  // drive or a junction is resolved in it. A language server knows a file by the path the window opened it with, and
  // takes the real path for a file outside its project: it then resolves names within that file only.
  let spelled = null;
  let spelledAt = 0;
  /** Workspace folders whose path is not the real one: [{ opened, real }]. */
  function spellings() {
    if (spelled && Date.now() - spelledAt < 10000) return spelled;
    spelled = [];
    for (const f of vscode.workspace.workspaceFolders || []) {
      try {
        if (f.uri.scheme !== 'file') continue;
        const opened = path.resolve(f.uri.fsPath);
        const real = fs.realpathSync.native(opened);
        if (real.toLowerCase() !== opened.toLowerCase()) spelled.push({ opened, real });
      } catch (_) { /* a folder that is gone */ }
    }
    spelledAt = Date.now();
    return spelled;
  }
  const below = (f, dir) => { const a = path.resolve(f).toLowerCase(); const d = dir.toLowerCase().replace(/[\\/]+$/, ''); return a === d || a.startsWith(d + path.sep); };
  /** A real path as the window has it open (what a language server is asked with). */
  const asOpened = (f) => { for (const s of spellings()) if (below(f, s.real)) return path.join(s.opened, path.relative(s.real, path.resolve(f))); return f; };
  /** A path the window or a server gave as the real path (what the scope and its tasks have). */
  const asReal = (f) => { for (const s of spellings()) if (below(f, s.opened)) return path.join(s.real, path.relative(s.opened, path.resolve(f))); return f; };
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
    fsPath = asReal(fsPath);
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
    const svn = asOpened(join(src.scope.svnPath, src.rel));
    if (exists(svn)) list.push({ kind: 'svn', file: svn, known: inWorkspace(svn) });
    if (!src.view) return list.filter((t) => t.known);
    const work = src.task ? asOpened(join(src.task.workPath, src.rel)) : null;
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
  /** The answers to `command` at a position of a file, as a list. */
  async function run(command, target, tdoc, position) {
    const key = target.file.toLowerCase();
    const mine = target.kind === 'work' && !passing.has(key);
    if (mine) passing.add(key);
    try {
      const res = await vscode.commands.executeCommand(command, tdoc.uri, position);
      return (Array.isArray(res) ? res : res ? [res] : []).filter(Boolean);
    } finally { if (mine) passing.delete(key); }
  }
  /**
   * Ask `command` at the place of (doc, pos) in the first file that has an answer.
   * → { doc, src, target, tdoc, map, cache, list } or null.
   * `state` is filled in: src (what the document is), svnAsked (the position has a place in the working copy file).
   */
  async function ask(doc, pos, command, token, state = {}) {
    if (!enabled()) return null;
    const src = sourceOf(doc);
    if (!src) return null;
    state.src = src;
    for (const target of targetsOf(src)) {
      if (token && token.isCancellationRequested) return null;
      let tdoc;
      try { tdoc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file)); } catch (_) { continue; }
      const map = mapOf(doc, tdoc);
      const p = lineMap.mapPos(map, pos.line, pos.character, 'a', lineOf(doc), lineOf(tdoc));
      const tried = { target, place: p ? `${p.line + 1}:${p.character + 1}` : null, answers: 0 };
      (state.tried || (state.tried = [])).push(tried);
      if (!p) continue;
      if (target.kind === 'svn') state.svnAsked = true;
      let list;
      try { list = await run(command, target, tdoc, new vscode.Position(p.line, p.character)); } catch (e) { tried.error = e.message; log(`코드 탐색 ${command}: ${e.message}`); continue; }
      tried.answers = list.length;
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
    if (q.tdoc && sameUri(uri, q.tdoc.uri)) {
      const r = rangeBack(q, range);
      return r ? { uri: q.doc.uri, range: r } : asIs;
    }
    const { scope, task } = q.src;
    if (uri.scheme !== 'file' || !task) return asIs;
    const f = asReal(uri.fsPath);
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
          originSelectionRange: (!q.byName && rangeBack(q, x.originSelectionRange, { exact: true })) || undefined, // by name: asked at another use
          targetUri: at.uri, targetRange: same ? x.targetRange : at.range, targetSelectionRange: same ? (x.targetSelectionRange || x.targetRange) : at.range,
        });
      } else if (x.uri) {
        const at = await back(q, x.uri, x.range);
        out.push(new vscode.Location(at.uri, at.range));
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- by name
  // A line the task added has no place in the working copy file, and a file it added is not there at all: the server
  // cannot be asked at that position, so a call of a method of the solution found nothing there. The name under the
  // cursor is looked up in what the server has loaded instead:
  // (a) the same name used the same way (same receiver text) elsewhere in the working copy file: asked there, the
  //     server's own answer for that use
  // (b) else the project's symbols of that name (workspace symbols): every one of them, as nothing tells which is meant
  const DEFINITION = 'vscode.executeDefinitionProvider';
  const DECLARATION = 'vscode.executeDeclarationProvider';
  const REFERENCES = 'vscode.executeReferenceProvider';
  const HOVER = 'vscode.executeHoverProvider';
  const CALL_KINDS = new Set([5, 11, 8]); // vscode.SymbolKind: Method, Function, Constructor
  const TYPE_KINDS = new Set([4, 22, 8]); // Class, Struct, Constructor
  const MAX_SYMBOLS = 30; // symbols of one name that are shown
  const MAX_ASKED = 8; // of them, asked in turn (references, implementations)
  const SYMBOLS_MS = 30000;
  const symbolCache = new Map(); // name -> { at, promise }: a hover asks again on every move

  /** The project's symbols called exactly `name`: [{ uri, range, kind }]. */
  function symbolsNamed(name) {
    const hit = symbolCache.get(name);
    if (hit && Date.now() - hit.at < SYMBOLS_MS) return hit.promise;
    const promise = (async () => {
      const res = await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', name);
      const out = [];
      const seen = new Set();
      for (const s of Array.isArray(res) ? res : []) {
        const loc = s && s.location;
        if (!loc || !loc.uri || loc.uri.scheme !== 'file' || !loc.range) continue;
        // "Compute(int x)", "Ns.Calc.Compute", "Calc::compute", "int Compute()": the name itself
        const head = String(s.name || '').split('(')[0].replace(/<[^<>]*>/g, '');
        const ids = head.match(/[\p{L}\p{N}_$@]+/gu) || [];
        const first = (head.trim().split(/\s+/)[0] || '').split(/\.|::/).pop();
        if (ids[ids.length - 1] !== name && first !== name) continue;
        const key = `${loc.uri.fsPath.toLowerCase()}\n${loc.range.start.line}:${loc.range.start.character}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ uri: loc.uri, range: loc.range, kind: s.kind });
      }
      return out;
    })().catch((e) => { symbolCache.delete(name); log(`코드 탐색 이름 찾기: ${e.message}`); return []; });
    symbolCache.set(name, { at: Date.now(), promise });
    if (symbolCache.size > 50) symbolCache.delete(symbolCache.keys().next().value);
    return promise;
  }

  /** The document of a symbol and where its name is in it (a server may give the whole declaration as the range). */
  async function nameAt(sym, name) {
    const d = await vscode.workspace.openTextDocument(sym.uri);
    const re = lineMap.wholeWord(name);
    const s = sym.range.start;
    const last = Math.min(sym.range.end.line, s.line + 20, d.lineCount - 1);
    for (let l = s.line; l <= last; l++) {
      const t = d.lineAt(l).text;
      re.lastIndex = l === s.line ? Math.min(s.character, t.length) : 0;
      const m = re.exec(t);
      if (m) return { doc: d, pos: new vscode.Position(l, m.index) };
    }
    return { doc: d, pos: new vscode.Position(s.line, s.character) };
  }

  /**
   * The answers to `command` for the name at (doc, pos), looked up by the name: { name, qs } with one
   * { doc, src, target, tdoc, map, cache, list, byName } per place asked, or null.
   * Only where the window has the working copy: a server that has the worktree itself answered already.
   */
  async function askByName(doc, pos, command, token, src) {
    const svn = asOpened(join(src.scope.svnPath, src.rel));
    if (!inWorkspace(svn)) return null;
    const text = lineOf(doc)(pos.line);
    const w = lineMap.wordAt(text, pos.character);
    if (!w || lineMap.inComment(text, w.start)) return null;
    const name = w.text;
    const use = lineMap.usageOf(text, w.start, name.length);
    const stopped = () => !!(token && token.isCancellationRequested);
    let tdoc = null;
    let map = null;
    if (exists(svn)) {
      try { tdoc = await vscode.workspace.openTextDocument(vscode.Uri.file(svn)); map = mapOf(doc, tdoc); } catch (_) { tdoc = null; }
    }
    const base = { doc, src, tdoc, map, cache: new Map(), byName: true };
    const here = { kind: 'svn', file: svn, known: true };

    if (tdoc && use.before !== '?') { // (a)
      const near = lineMap.gapOf(map, pos.line, 'a').toLo;
      const re = lineMap.wholeWord(name);
      const found = [];
      for (let l = 0; l < tdoc.lineCount; l++) {
        const t = tdoc.lineAt(l).text;
        if (!t.includes(name)) continue;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(t))) {
          if (lineMap.inComment(t, m.index)) continue;
          const u = lineMap.usageOf(t, m.index, name.length);
          if (u.before === use.before) found.push({ line: l, character: m.index, cost: (u.next === use.next ? 0 : 1e6) + Math.abs(l - near) });
        }
      }
      found.sort((x, y) => x.cost - y.cost);
      for (const f of found.slice(0, 3)) {
        if (stopped()) return null;
        try {
          const list = await run(command, here, tdoc, new vscode.Position(f.line, f.character));
          if (list.length) return { name, qs: [{ ...base, target: here, list }] };
        } catch (e) { log(`코드 탐색 ${command}: ${e.message}`); }
      }
    }

    if (stopped()) return null; // (b)
    let syms = await symbolsNamed(name);
    const prefer = use.before === 'new ' ? TYPE_KINDS : use.next === '(' ? CALL_KINDS : null;
    const preferred = prefer ? syms.filter((s) => prefer.has(s.kind)) : [];
    if (preferred.length) syms = preferred;
    if (!syms.length || (command === HOVER && syms.length > 1)) return null; // a hover of one of several would mislead
    const targetOf = (s) => ({ kind: src.task && isInside(asReal(s.uri.fsPath), src.task.workPath) ? 'work' : 'svn', file: s.uri.fsPath, known: true });
    if (command === DEFINITION || command === DECLARATION) {
      return { name, qs: syms.slice(0, MAX_SYMBOLS).map((s) => ({ ...base, target: targetOf(s), list: [new vscode.Location(s.uri, s.range)] })) };
    }
    const qs = [];
    for (const s of syms.slice(0, MAX_ASKED)) {
      if (stopped()) return null;
      try {
        const at = await nameAt(s, name);
        const target = targetOf(s);
        const list = await run(command, target, at.doc, at.pos);
        if (list.length) qs.push({ ...base, target, list });
      } catch (e) { log(`코드 탐색 ${command}: ${e.message}`); }
    }
    return qs.length ? { name, qs } : null;
  }

  /** The name's uses on the lines of the document that the working copy file does not have: the server knows none of them. */
  function ownUses(doc, map, name) {
    const out = [];
    const re = lineMap.wholeWord(name);
    for (let l = 0; l < doc.lineCount; l++) {
      if (map && lineMap.mapLine(map, l, 'a') >= 0) continue;
      const t = doc.lineAt(l).text;
      if (!t.includes(name)) continue;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(t))) if (!lineMap.inComment(t, m.index)) out.push(new vscode.Location(doc.uri, new vscode.Range(l, m.index, l, m.index + name.length)));
    }
    return out;
  }

  /** Places without the ones given twice (the worktree file's answer and the one by name share some). */
  function distinct(list) {
    const seen = new Set();
    return list.filter((x) => {
      const uri = x.targetUri || x.uri;
      const r = x.targetSelectionRange || x.targetRange || x.range;
      const key = `${uri && uri.scheme === 'file' ? uri.fsPath.toLowerCase() : uri}\n${r ? `${r.start.line}:${r.start.character}` : ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // ---------------------------------------------------------------- what an F12 did, in the log
  // "It finds nothing" on someone's PC has had causes that only that PC shows (which path the server was asked with,
  // whether it had an answer): one line per F12 / Shift+F12 in a diff document, not for hovers.
  let lastTrace = '';
  let lastTraceAt = 0;
  function trace(command, doc, pos, state, count, named) {
    if (doc.uri.scheme !== SCHEME || !state.src) return;
    const key = command === REFERENCES ? 'Shift+F12' : command === DEFINITION ? 'F12' : command.replace(/^vscode\.execute|Provider$/g, '');
    const tried = (state.tried || []).map((t) => `${t.target.kind === 'svn' ? 'working copy' : 'worktree'} ${t.target.file}${t.target.known ? '' : ' (workspace 밖)'}: ${t.place ? `${t.place} 답 ${t.answers}${t.error ? ` 오류 ${t.error}` : ''}` : '대응 줄 없음'}`);
    const line = `코드 탐색 ${key} ${state.src.rel}:${pos.line + 1}:${pos.character + 1} — ${tried.join(' · ') || '물을 파일 없음'} → ${count}곳${named ? ' (이름으로 찾음)' : ''}`;
    if (line === lastTrace && Date.now() - lastTraceAt < 3000) return; // Ctrl + mouse over a name asks again and again
    lastTrace = line;
    lastTraceAt = Date.now();
    log(line);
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
      const state = {};
      const q = await ask(doc, pos, command, token, state);
      // no place in the working copy file: by the name. References: together with what the worktree file gave
      const named = state.src && !state.svnAsked && (!q || command === REFERENCES) ? await askByName(doc, pos, command, token, state.src) : null;
      let out = q ? await locations(q) : [];
      if (named) {
        for (const n of named.qs) out.push(...await locations(n));
        if (!q && command === REFERENCES) out.push(...ownUses(doc, named.qs[0].map, named.name));
        out = distinct(out);
      }
      if (command === DEFINITION || command === REFERENCES) trace(command, doc, pos, state, out.length, !!named);
      return q || named ? out : null;
    } catch (e) { log(`코드 탐색 ${command}: ${e.message}`); return null; }
  };
  const definition = locationProvider(DEFINITION, true);
  const typeDefinition = locationProvider('vscode.executeTypeDefinitionProvider', true);
  const implementation = locationProvider('vscode.executeImplementationProvider', true);
  const declaration = locationProvider(DECLARATION, true);
  // references: a server that has not loaded the worktree still finds the ones in the same file. Both lists are
  // shown, VS Code leaves out the places they share
  const references = locationProvider(REFERENCES, false);

  async function hover(doc, pos, token) {
    const command = HOVER;
    try {
      if (!(await mayAnswer(command, doc, pos, true))) return null;
      const state = {};
      const q = await ask(doc, pos, command, token, state);
      const named = !q && state.src && !state.svnAsked ? await askByName(doc, pos, command, token, state.src) : null;
      if (!q && !named) return null;
      const contents = [];
      let range = null;
      for (const h of q ? q.list : named.qs[0].list) {
        for (const c of [].concat(h.contents || [])) if (c) contents.push(c);
        if (q && !range) range = rangeBack(q, h.range, { exact: true }); // by name: the range is of another use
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

  return { start, dispose, sourceOf, targetsOf, symbolsNamed, definition, typeDefinition, implementation, declaration, references, hover, highlights, tokensOf, prime, legends };
}

module.exports = { createCodeNav };
