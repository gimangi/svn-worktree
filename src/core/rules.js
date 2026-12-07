'use strict';
/**
 * Lasting rules the user gave an agent ("앞으로 항상 …"). Kept outside every worktree (so they never end up in an SVN
 * commit) in <app home>/rules.json; the extension turns them into a Copilot instructions file and shows them in the
 * sidebar.
 */
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

function file() { return path.join(store.appHome(), 'rules.json'); }

/** @returns {Array<{id:string, text:string, why?:string, scope?:string, task?:string, taskNo?:number, taskTitle?:string, by:string, at:string, updatedAt?:string}>} */
function list() {
  const d = store.readJson(file(), null);
  return d && Array.isArray(d.rules) ? d.rules : [];
}

function save(rules) {
  store.ensureDir(store.appHome());
  store.writeJson(file(), { version: 1, rules });
  store.touchEvents({ rules: rules.length });
}

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function add({ text, why, scope, task, taskNo, taskTitle, by }) {
  const t = norm(text);
  if (!t) throw new Error('규칙 내용이 비어 있습니다.');
  const rules = list();
  const same = rules.find((r) => norm(r.text).toLowerCase() === t.toLowerCase());
  if (same) return { rule: same, added: false, total: rules.length };
  const rule = { id: crypto.randomBytes(4).toString('hex'), text: t, by: by || 'agent', at: new Date().toISOString() };
  if (norm(why)) rule.why = norm(why);
  if (scope) rule.scope = scope;
  if (task) Object.assign(rule, { task, taskNo, taskTitle });
  rules.push(rule);
  save(rules);
  return { rule, added: true, total: rules.length };
}

function update(id, text) {
  const t = norm(text);
  if (!t) throw new Error('규칙 내용이 비어 있습니다.');
  const rules = list();
  const r = rules.find((x) => x.id === id);
  if (!r) throw new Error(`규칙을 찾을 수 없습니다: ${id}`);
  r.text = t;
  r.updatedAt = new Date().toISOString();
  save(rules);
  return r;
}

function remove(id) {
  const rules = list();
  const left = rules.filter((r) => r.id !== id);
  if (left.length === rules.length) throw new Error(`규칙을 찾을 수 없습니다: ${id}`);
  save(left);
  return { removed: id, total: left.length };
}

/** One markdown list item per rule. */
function lines(rules = list()) {
  return rules.map((r) => `- ${r.text}${r.why ? ` (이유: ${r.why})` : ''}`);
}

/** Copilot instructions file content (applies to every chat). */
function instructionsMarkdown(rules = list()) {
  return [
    '---',
    "applyTo: '**'",
    "description: 'svnwt: 사용자가 정한 작업 규칙'",
    '---',
    '<!-- SVN Worktree 확장이 자동으로 만드는 파일입니다. 직접 고치지 말고 사이드바의 "규칙" 에서 관리하세요. -->',
    '# 사용자가 정한 작업 규칙',
    '',
    '모든 작업에서 반드시 지킨다 (svnwt 작업 worktree 에서 고칠 때도 마찬가지). 프로젝트의 .github/instructions 규칙과 함께 지킨다.',
    '작업이나 리뷰에 받은 피드백 중 스펙(이 작업이 무엇을 해야 하는지: 기능, 화면, 항목, 문구, 값)이 아닌 것은 모두 — 구현 방향(FK 사용 여부, 트랜잭션, 로직 위치, 라이브러리), 코드 작성, 린팅·포맷, 컨벤션, 테스트, 작업 방식 — 어느 작업에서 나왔든 반영한 뒤 묻지 말고 `svnwt_rule_add` 로 이 목록에 바로 추가하고 사용자에게 알린다. 한 가지씩, "<언제> 는 <어떻게> 한다 (<이유>)" 한 문장으로.',
    '',
    ...(rules.length ? lines(rules) : ['(아직 없음)']),
    '',
  ].join('\n');
}

module.exports = { file, list, add, update, remove, lines, instructionsMarkdown };
