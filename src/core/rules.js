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
const key = (s) => norm(s).toLowerCase();

/** Character bigrams of the rule without its "(이유)" tail, spaces and punctuation: Korean particles and endings vary too much for words. */
function grams(s) {
  const c = String(s || '').replace(/\([^()]*\)\s*$/, '').toLowerCase().replace(/[^\p{L}\p{N}#]+/gu, '');
  const g = new Set();
  for (let i = 0; i < c.length - 1; i++) g.add(c.slice(i, i + 2));
  return g;
}

/** Dice coefficient of the bigrams, 0..1. */
function similarity(a, b) {
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return (2 * n) / (A.size + B.size);
}

/**
 * Existing rules that may say the same thing. Only a hint for the agent that decides: measured on real rule pairs,
 * the same point said in other words scores 0.39-0.78 and different points 0-0.53, so no threshold tells them apart.
 */
const SIMILAR = 0.34;
function similar(text, rules = list(), max = 3) {
  return rules.map((r) => ({ r, s: similarity(text, r.text) })).filter((x) => x.s >= SIMILAR)
    .sort((a, b) => b.s - a.s).slice(0, max).map((x) => x.r);
}

/** Rule by id or by its text (what an agent has from svnwt_status / svnwt_task_info). */
function find(rules, ref) {
  const k = key(ref);
  return rules.find((r) => r.id === ref) || rules.find((r) => key(r.text) === k) || null;
}

const snapshot = (r) => { const { prev, ...rest } = r; return rest; }; // eslint-disable-line no-unused-vars

/**
 * Add a rule, or fold it into the rules it `replaces` (ids or texts): the first one gets the new text, the others are
 * removed, and `prev` keeps them as they were for "수정 취소". An agent (by != 'user') that names neither `replaces` nor
 * `distinct` gets `similar` back instead of a new rule while an existing one looks close.
 */
function add({ text, why, scope, task, taskNo, taskTitle, by, replaces, distinct }) {
  const t = norm(text);
  if (!t) throw new Error('규칙 내용이 비어 있습니다.');
  const rules = list();
  const refs = (Array.isArray(replaces) ? replaces : [replaces]).filter((x) => norm(x));
  if (refs.length) {
    const targets = [];
    for (const ref of refs) {
      const r = find(rules, ref);
      if (!r) throw new Error(`규칙을 찾을 수 없습니다: ${ref}`);
      if (!targets.includes(r)) targets.push(r);
    }
    const [keep, ...drop] = targets;
    const same = rules.find((r) => !targets.includes(r) && key(r.text) === key(t));
    if (same) drop.push(keep); // the merged text is already another rule: that one stays
    const kept = same || keep;
    kept.prev = targets.map(snapshot).concat(same ? [snapshot(same)] : []);
    kept.text = t;
    if (norm(why)) kept.why = norm(why);
    kept.updatedAt = new Date().toISOString();
    kept.updatedBy = by || 'agent';
    const left = rules.filter((r) => !drop.includes(r));
    save(left);
    return { rule: kept, added: false, updated: true, merged: drop.map((r) => r.id), total: left.length };
  }
  const same = rules.find((r) => key(r.text) === key(t));
  if (same) return { rule: same, added: false, total: rules.length };
  if (!distinct && (by || 'agent') !== 'user') {
    const close = similar(t, rules);
    if (close.length) return { rule: null, added: false, similar: close.map((r) => ({ id: r.id, text: r.text })), total: rules.length };
  }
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
  r.updatedBy = 'user';
  delete r.prev;
  save(rules);
  return r;
}

/** Undo an agent's change to a rule: its old text back, and the rules it absorbed back in their old places. */
function undo(id) {
  const rules = list();
  const i = rules.findIndex((x) => x.id === id);
  if (i < 0) throw new Error(`규칙을 찾을 수 없습니다: ${id}`);
  const prev = rules[i].prev;
  if (!Array.isArray(prev) || !prev.length) throw new Error('되돌릴 이전 내용이 없습니다.');
  const own = prev.find((p) => p.id === id);
  const others = prev.filter((p) => p.id !== id && !rules.some((r) => r.id === p.id));
  const restored = own ? [own] : [];
  if (own) rules[i] = own; else rules.splice(i, 1);
  // the absorbed rules go back by their original time, the order the rule list was in
  for (const p of others) {
    p.restoredAt = new Date().toISOString(); // back, not new: windows raise no "새 규칙" toast for it
    const at = rules.findIndex((r) => String(r.at || '') > String(p.at || ''));
    rules.splice(at < 0 ? rules.length : at, 0, p);
    restored.push(p);
  }
  save(rules);
  return { restored, total: rules.length };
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
    '작업이나 리뷰에 받은 피드백 중 스펙(이 작업이 무엇을 해야 하는지: 기능, 화면, 항목, 문구, 값)이 아닌 것은 모두 — 구현 방향(FK 사용 여부, 트랜잭션, 로직 위치, 라이브러리), 코드 작성, 린팅·포맷, 컨벤션, 테스트, 작업 방식 — 어느 작업에서 나왔든 반영한 뒤 묻지 말고 `svnwt_rule_add` 로 이 목록에 바로 추가하고 사용자에게 알린다. 한 가지씩, "<언제> 는 <어떻게> 한다 (<이유>)" 한 문장으로. 같은 상황·대상을 다루는 규칙이 이미 있으면 새로 추가하지 말고 `replaces` 에 그 규칙을 넣어 한 문장으로 고친다.',
    '',
    ...(rules.length ? lines(rules) : ['(아직 없음)']),
    '',
  ].join('\n');
}

module.exports = { file, list, add, update, undo, remove, similar, similarity, lines, instructionsMarkdown };
