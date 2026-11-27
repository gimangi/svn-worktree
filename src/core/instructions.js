'use strict';
/**
 * The project's own Copilot instruction files: .github/copilot-instructions.md, .github/instructions/**\/*.md and
 * AGENTS.md in the scope folder and every folder above it up to the SVN working copy root. Copilot loads them by
 * itself only for files of the open workspace (and only *.instructions.md), while agents edit a task worktree that
 * lives elsewhere, so svnwt reads them and hands them to the agents (MCP results, the built-in agent's prompt).
 */
const fs = require('fs');
const path = require('path');

const MAX_FILE = 200 * 1024;

const posix = (p) => p.split(path.sep).join('/');

/** `---\nkey: value\n---` front matter (values may be quoted; applyTo may list several globs with commas). */
function parse(text) {
  const t = String(text).replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(t);
  if (!m) return { meta: {}, body: t.trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^\s*([A-Za-z][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].replace(/^(['"])([\s\S]*)\1$/, '$2');
  }
  return { meta, body: t.slice(m[0].length).trim() };
}

/** Glob (`**`, `*`, `?`, `{a,b}`, `[...]`) to a case-insensitive RegExp over '/'-separated relative paths. */
function globRe(glob) {
  let g = String(glob).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '');
  if (!g) return null;
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end < 0) { re += '\\{'; continue; }
      re += '(?:' + g.slice(i + 1, end).split(',').map((x) => x.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')';
      i = end;
    } else if (c === '[') {
      const end = g.indexOf(']', i);
      if (end < 0) { re += '\\['; continue; }
      re += g.slice(i, end + 1);
      i = end;
    } else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', 'i');
}

function listMd(dir, depth = 0) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, e.name);
    if (e.isFile() && /\.md$/i.test(e.name)) out.push(p);
    else if (e.isDirectory() && depth < 3) out.push(...listMd(p, depth + 1));
  }
  return out;
}

const SKIP = /^(\.svn|\.git|\.vs|\.idea|\.vscode|bin|obj|node_modules|packages|bower_components|TestResults|dist|build|out)$/i;

/**
 * Every `.github/instructions` folder under `root` (root itself included), shallowest first, then by name: the first
 * one is what svnwt uses unless the user picks another.
 */
function findDirs(root, { maxDepth = 8, maxDirs = 20000 } = {}) {
  const hits = [];
  let level = [path.resolve(root)];
  let seen = 0;
  for (let depth = 0; level.length && depth <= maxDepth && seen < maxDirs; depth++) {
    const next = [];
    for (const dir of level) {
      if (++seen > maxDirs) break;
      const cand = path.join(dir, '.github', 'instructions');
      try { if (fs.statSync(cand).isDirectory()) hits.push(cand); } catch (_) { /* none here */ }
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
      for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.isDirectory() && !SKIP.test(e.name) && !e.name.startsWith('.')) next.push(path.join(dir, e.name));
      }
    }
    level = next;
  }
  return hits;
}

/** Text compared to find copies: line endings, trailing spaces and blank lines do not count. */
const sameText = (body) => body.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).filter(Boolean).join('\n');

/**
 * Instruction files for a folder of an SVN working copy (`svnPath`): .github/copilot-instructions.md and AGENTS.md
 * from the working copy root (`wcRoot`) down to it, and the *.md of ONE `.github/instructions` folder (`dir`, found
 * anywhere under the working copy; null = none) with that project's copilot-instructions.md / AGENTS.md.
 * A file whose text is the same as one already found is not listed again; its path goes to that one's `duplicates`.
 * @returns {Array<{file, base, kind, applyTo: string[]|null, description, text, duplicates: string[]}>} applyTo null = every file
 */
function collect(svnPath, wcRoot, dir = null) {
  const dirs = [];
  const top = wcRoot && path.relative(wcRoot, svnPath).split(path.sep)[0] !== '..' ? path.resolve(wcRoot) : path.resolve(svnPath);
  for (let d = path.resolve(svnPath); ; d = path.dirname(d)) {
    dirs.unshift(d);
    if (d.toLowerCase() === top.toLowerCase() || path.dirname(d) === d) break;
  }
  const out = [];
  const seen = new Set();
  const read = (file) => {
    try { const st = fs.statSync(file); if (!st.isFile() || st.size > MAX_FILE) return null; return fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  };
  const chosenBase = dir ? path.dirname(path.dirname(path.resolve(dir))) : null; // the folder holding .github
  const groups = dirs.map((base) => [base, [
    [path.join(base, '.github', 'copilot-instructions.md'), 'copilot-instructions'],
    [path.join(base, 'AGENTS.md'), 'agents'],
  ]]);
  if (dir) {
    groups.push([chosenBase, [
      [path.join(chosenBase, '.github', 'copilot-instructions.md'), 'copilot-instructions'],
      ...listMd(path.resolve(dir)).map((f) => [f, 'instructions']),
      [path.join(chosenBase, 'AGENTS.md'), 'agents'],
    ]]);
  }
  const byText = new Map(); // the same text in several files (a copy per project, root and sub-project): sent once
  for (const [base, cands] of groups) {
    for (const [file, kind] of cands) {
      const k = file.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      const text = read(file);
      if (text === null) continue;
      const { meta, body } = parse(text);
      if (!body) continue;
      const exclude = String(meta.excludeAgent || '').toLowerCase();
      if (/coding-agent/.test(exclude)) continue; // meant for code review only
      let applyTo = kind === 'instructions' && meta.applyTo ? meta.applyTo.split(',').map((s) => s.trim()).filter(Boolean) : null;
      if (applyTo && applyTo.some((g) => /^\*\*(\/\*)?$/.test(g))) applyTo = null;
      const key = sameText(body);
      const prev = byText.get(key);
      if (prev) {
        // keep the first file; it applies wherever either one does (null = every file; globs of one folder are merged)
        if (!applyTo || !prev.applyTo) prev.applyTo = null;
        else if (prev.base.toLowerCase() === base.toLowerCase()) prev.applyTo = [...new Set([...prev.applyTo, ...applyTo])];
        else { out.push({ file, base, kind, applyTo, description: meta.description || '', text: body, duplicates: [] }); continue; }
        prev.duplicates.push(file);
        continue;
      }
      const entry = { file, base, kind, applyTo, description: meta.description || '', text: body, duplicates: [] };
      byText.set(key, entry);
      out.push(entry);
    }
  }
  return out;
}

/** Whether an instruction applies to one of `files` (paths relative to `svnPath`); no files known = it may. */
function applies(entry, svnPath, files) {
  if (!entry.applyTo) return true;
  if (!files || !files.length) return true;
  const globs = entry.applyTo.map((g) => ({ re: globRe(g), anyFolder: !g.includes('/') })).filter((x) => x.re);
  return files.some((f) => {
    const abs = path.join(svnPath, String(f).replace(/\//g, path.sep));
    let rel = posix(path.relative(entry.base, abs));
    if (rel.startsWith('../')) rel = posix(path.relative(svnPath, abs)); // the chosen folder is that of a sub-project: its globs count from the scope
    // "*.cs" (no folder part) is taken as any .cs file, like "**/*.cs"
    return globs.some(({ re, anyFolder }) => re.test(rel) || (anyFolder && re.test(path.posix.basename(rel))));
  });
}

/**
 * What an agent gets: each file with where it applies, its text while `budget` characters last (the rest by path,
 * to read with a file tool). `files` (relative to svnPath) keeps only the instructions that apply to them.
 */
function forAgent(svnPath, wcRoot, { files = null, budget = 40000, dir = null } = {}) {
  let left = budget;
  const list = collect(svnPath, wcRoot, dir).filter((e) => applies(e, svnPath, files));
  return list.map((e) => {
    const where = posix(path.relative(svnPath, e.base)) || '.';
    const item = {
      file: e.file,
      appliesTo: e.applyTo ? e.applyTo.join(', ') : 'all files',
      globsRelativeTo: where === '.' ? 'the scope folder (= the worktree root)'
        : where.startsWith('..') ? `${where} (relative to the scope folder / worktree root)`
          : `${where} in the worktree (files outside it: the worktree root)`,
      description: e.description || undefined,
      sameTextAlsoIn: e.duplicates.length ? e.duplicates : undefined,
    };
    if (e.text.length <= left) { item.text = e.text; left -= e.text.length; } else item.text = null;
    return item;
  });
}

/** The same as markdown, for a system prompt. */
function markdown(list) {
  if (!list.length) return '';
  return list.map((i) => `### ${i.file}\n(applies to: ${i.appliesTo}${i.appliesTo === 'all files' ? '' : `; paths relative to ${i.globsRelativeTo}`})\n\n${i.text === null ? '(too long to include: read the file)' : i.text}`).join('\n\n');
}

module.exports = { parse, globRe, findDirs, collect, applies, forAgent, markdown };
