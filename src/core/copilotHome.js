'use strict';
/**
 * The svnwt workflow (its short core) and the user's lasting rules inside <Copilot home>/copilot-instructions.md. The
 * Copilot CLI runtime puts that file into every conversation, and a VS Code "Copilot" chat session runs on that
 * runtime: it gets neither the user-level *.instructions.md files of VS Code nor the MCP server `instructions`, so
 * without this block the workflow reaches it only through tool descriptions and results (see WORKFLOW_CORE).
 * svnwt owns only the block between its two markers; the rest is the user's.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const rules = require('./rules');
const { WORKFLOW_CORE, WORKFLOW_START } = require('../mcp/instructions');

const FILE = 'copilot-instructions.md';
const START = '<!-- svnwt:rules:start (SVN Worktree 확장이 관리하는 구간입니다. 직접 고치지 말고 VS Code 사이드바의 "규칙" 에서 관리하세요.) -->';
const END = '<!-- svnwt:rules:end -->';
const BLOCK = /[ \t]*<!-- svnwt:rules:start[^\n]*-->[\s\S]*?<!-- svnwt:rules:end -->[ \t]*(\r?\n)?/g;

/**
 * COPILOT_HOME as the runtime reads it, else ~/.copilot. An svnwt home moved with SVNWT_HOME (tests, the demo) keeps
 * out of the real Copilot home unless COPILOT_HOME says where to write.
 */
function home() {
  if (process.env.COPILOT_HOME) return process.env.COPILOT_HOME;
  if (process.env.SVNWT_HOME) return null;
  return path.join(os.homedir(), '.copilot');
}

function file() {
  const h = home();
  return h ? path.join(h, FILE) : null;
}

function block(list, eol = '\n') {
  return [
    START,
    '# SVN Worktree (svnwt) 작업 방식',
    '',
    ...WORKFLOW_START.split('\n'),
    '',
    ...WORKFLOW_CORE.split('\n'),
    ...(list.length ? [
      '',
      '# 사용자가 정한 작업 규칙',
      '',
      '모든 작업에서 반드시 지킨다. 프로젝트의 지침 파일(.github/copilot-instructions.md, .github/instructions, AGENTS.md)과 함께 지킨다.',
      '',
      ...rules.lines(list),
    ] : []),
    END,
    '',
  ].join(eol);
}

/** The file with svnwt's block as it is now: the workflow, and the rules when there are any. `on` false: without the block. */
function merge(existing, list, on = true) {
  if (!on && existing.search(BLOCK) < 0) return existing;
  const eol = /\r\n/.test(existing) ? '\r\n' : '\n';
  const rest = existing.replace(BLOCK, '').replace(/\s+$/, '');
  if (!on) return rest.replace(/^﻿/, '') ? rest + eol : '';
  return (rest.replace(/^﻿/, '') ? rest + eol + eol : rest) + block(list, eol);
}

/** Write the block (enabled) or take it out. Never touches text outside the block. */
function sync({ list = rules.list(), enabled = true } = {}) {
  const f = file();
  if (!f) return { file: null, changed: false, skipped: true };
  try {
    let existing = null;
    try { existing = fs.readFileSync(f, 'utf8'); } catch (_) { /* no file yet */ }
    const next = merge(existing || '', list, enabled);
    if (next === (existing || '')) return { file: f, changed: false };
    if (!next) {
      fs.unlinkSync(f); // the block was all there was
      return { file: f, changed: true, removed: true };
    }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, next, 'utf8');
    return { file: f, changed: true };
  } catch (e) {
    return { file: f, changed: false, error: e.message };
  }
}

/** Is there anything in the file besides svnwt's block (the user's own Copilot instructions)? */
function hasOwnText() {
  const f = file();
  if (!f) return false;
  try { return !!fs.readFileSync(f, 'utf8').replace(BLOCK, '').replace(/^﻿/, '').trim(); } catch (_) { return false; }
}

module.exports = { home, file, block, merge, sync, hasOwnText };
