'use strict';
/**
 * Lasting rules (src/core/rules.js): an agent's rule that looks like an existing one is not saved next to it; the agent
 * rewrites the existing one with `replaces` (several merged into one), and "수정 취소" brings the old rules back.
 * Also the MCP tool svnwt_rule_add and the built-in agent's `rule` tool on top of it.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\rules.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'svnwt-rules-'));
process.env.SVNWT_HOME = path.join(ROOT, 'home');
const rules = require('../src/core/rules');

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);
const texts = () => rules.list().map((r) => r.text);

main().then(() => { console.log(`\n${step} passed`); cleanup(); }, (e) => { console.error(e); cleanup(); process.exit(1); });

async function main() {
  // same point in other words is close, unrelated points are not
  assert(rules.similarity('주석은 한국어로 쓴다', '주석은 한국어로, 짧게 쓴다') > 0.6);
  assert(rules.similarity('테스트 코드는 test 폴더에 둔다', '커밋 메시지는 한국어로 쓴다') < 0.34);
  assert.strictEqual(rules.similarity('SQL 은 대문자로 쓴다 (팀 규칙)', 'SQL 은 대문자로 쓴다 (다른 이유)'), 1, 'the reason does not count');
  ok('similarity: bigrams without the reason');

  const a = rules.add({ text: '주석은 한국어로 쓴다', by: 'copilot' });
  const b = rules.add({ text: 'printf 디버그 코드는 남기지 않는다', by: 'copilot' });
  assert(a.added && b.added);
  const c = rules.add({ text: '주석은 한국어로, 짧게 쓴다', by: 'copilot' });
  assert(!c.added && !c.rule && c.similar.length === 1 && c.similar[0].id === a.rule.id, JSON.stringify(c));
  assert.deepStrictEqual(texts(), ['주석은 한국어로 쓴다', 'printf 디버그 코드는 남기지 않는다'], 'nothing saved');
  ok('agent: a close rule is not saved, the close one comes back');

  const d = rules.add({ text: '주석은 한국어로 짧게 쓴다', by: 'copilot', replaces: ['주석은 한국어로 쓴다'], why: '리뷰' });
  assert(d.updated && d.rule.id === a.rule.id && d.rule.updatedBy === 'copilot' && d.rule.why === '리뷰', JSON.stringify(d));
  assert.deepStrictEqual(texts(), ['주석은 한국어로 짧게 쓴다', 'printf 디버그 코드는 남기지 않는다'], 'rewritten in place');
  ok('replaces by text: the rule is rewritten in place, same id');

  const e = rules.add({ text: '주석은 영어로 쓰지 않는다', by: 'copilot', distinct: true });
  assert(e.added && rules.list().length === 3);
  ok('distinct: saved as a new rule');

  // several rules on one point become one, 수정 취소 brings all of them back in their places
  const f = rules.add({ text: '주석은 한국어로 짧게 쓰고 영어는 쓰지 않는다', by: 'copilot', replaces: [a.rule.id, '주석은 영어로 쓰지 않는다'] });
  assert(f.updated && f.rule.id === a.rule.id && f.merged.length === 1 && f.merged[0] === e.rule.id && f.rule.prev.length === 2, JSON.stringify(f));
  assert.deepStrictEqual(texts(), ['주석은 한국어로 짧게 쓰고 영어는 쓰지 않는다', 'printf 디버그 코드는 남기지 않는다']);
  const u = rules.undo(a.rule.id);
  assert.deepStrictEqual(texts(), ['주석은 한국어로 짧게 쓴다', 'printf 디버그 코드는 남기지 않는다', '주석은 영어로 쓰지 않는다']);
  assert(u.restored.length === 2 && rules.list().every((r) => !r.prev), JSON.stringify(rules.list()));
  assert(rules.list().find((r) => r.id === e.rule.id).restoredAt, 'marked as back, not new');
  assert.throws(() => rules.undo(a.rule.id), /되돌릴 이전 내용이 없습니다/);
  ok('replaces several: merged into one; undo restores both');

  // merged text equal to another rule: that rule stays, the replaced ones go
  const g = rules.add({ text: 'printf 디버그 코드는 남기지 않는다', by: 'copilot', replaces: ['주석은 영어로 쓰지 않는다'] });
  assert(g.updated && g.rule.id === b.rule.id && rules.list().length === 2, JSON.stringify(rules.list()));
  rules.undo(b.rule.id);
  assert.strictEqual(rules.list().length, 3);
  ok('replaces into text another rule has: no duplicate, undo works');

  assert.throws(() => rules.add({ text: 'x 는 y 한다', by: 'copilot', replaces: ['없는 규칙'] }), /규칙을 찾을 수 없습니다: 없는 규칙/);
  assert(rules.add({ text: '주석은 한국어로 쓴다 (사용자)', by: 'user' }).added, 'the user decides in the extension, no gate here');
  rules.update(a.rule.id, '주석은 한국어로 쓴다');
  assert(!rules.list().find((r) => r.id === a.rule.id).prev && rules.list().find((r) => r.id === a.rule.id).updatedBy === 'user');
  ok('unknown replaces → error; user rule not gated; user edit drops prev');

  // MCP tool
  const { Service } = require('../src/core/service');
  const svc = new Service();
  const tool = require('../src/mcp/tools').TOOLS.find((t) => t.name === 'svnwt_rule_add');
  assert(tool && tool.inputSchema.properties.replaces && tool.inputSchema.properties.distinct, 'schema');
  const m1 = tool.handler(svc, { text: 'printf 디버그 코드는 커밋 전에 지운다' });
  assert(m1.saved === false && /replaces/.test(m1.next) && m1.similar.some((x) => x.id === b.rule.id), JSON.stringify(m1));
  const m2 = tool.handler(svc, { text: 'printf 디버그 코드는 커밋 전에 지운다', replaces: ['printf 디버그 코드는 남기지 않는다'] });
  assert(m2.updated && m2.rule.by === 'copilot' && m2.rule.updatedBy === 'copilot', JSON.stringify(m2));
  ok('svnwt_rule_add: similar → next; replaces → rewritten');

  // built-in agent tool
  const at = require('../src/agent/tools').TOOLS.find((t) => t.name === 'rule');
  const ctx = { service: svc, task: { id: 'none' } };
  const s1 = await at.run(ctx, { text: '주석은 한국어로 길지 않게 쓴다' });
  assert(/저장하지 않았습니다/.test(s1) && /주석은 한국어로 쓴다/.test(s1), s1);
  const s2 = await at.run(ctx, { text: '주석은 한국어로 길지 않게 쓴다', replaces: ['주석은 한국어로 쓴다'] });
  assert(/규칙을 고쳤습니다/.test(s2) && texts().includes('주석은 한국어로 길지 않게 쓴다'), s2);
  ok('built-in agent rule tool: similar → not saved; replaces → rewritten');
}

function cleanup() { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) { /* ignore */ } }
