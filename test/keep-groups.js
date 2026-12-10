'use strict';
/**
 * 로컬 반영's "what can stay" groups (Service._keepGroups, _keepSet, the loop of localApplyPlan):
 * - the indexed version gives the same answers as the first one (every item compared with every other) on random
 *   working copies: deleted / added folders with files in them, moves, task files at any depth
 * - a working copy with thousands of changed items is answered in well under a second (the first version kept the
 *   extension host busy for good there)
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\keep-groups.js
 */
const path = require('path');
const assert = require('assert');
const { Service } = require('../src/core/service');

let step = 0;
const ok = (msg) => console.log(`  ok ${++step} - ${msg}`);
const WC = path.resolve('C:\\wc');
const key = (p) => path.resolve(p).toLowerCase();

/** The first version (0.5.13), kept here as the reference. */
function reference(st, taskAbs) {
  const CHANGED = ['modified', 'added', 'deleted', 'replaced', 'conflicted', 'missing', 'merged'];
  const UNIT = ['deleted', 'replaced', 'missing', 'conflicted'];
  const items = st.filter((e) => CHANGED.includes(e.item)).map((e) => ({ e, k: key(e.path), from: e.movedFrom ? key(e.movedFrom) : null, to: e.movedTo ? key(e.movedTo) : null }));
  const tasks = [...taskAbs];
  const below = (a, b) => a.k.startsWith(b.k + path.sep);
  const fixed = (x) => taskAbs.has(x.k) || tasks.some((t) => t.startsWith(x.k + path.sep));
  const tied = (x) => items.filter((y) => y !== x && (below(x, y) || (UNIT.includes(x.e.item) && below(y, x))
    || y.k === x.from || y.k === x.to || x.k === y.from || x.k === y.to));
  const group = (x) => {
    const seen = new Set([x]);
    const todo = [x];
    while (todo.length) for (const y of tied(todo.pop())) if (!seen.has(y)) { seen.add(y); todo.push(y); }
    return [...seen];
  };
  return { items, below, fixed, group, UNIT };
}

// a small random generator with a seed: failures can be replayed
let seed = 12345;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = (a) => a[Math.floor(rnd() * a.length)];

function randomWc(n) {
  const dirs = [WC];
  const st = [];
  const ITEMS = ['modified', 'added', 'deleted', 'replaced', 'conflicted', 'missing', 'merged', 'unversioned', 'normal'];
  for (let i = 0; i < n; i++) {
    const parent = pick(dirs);
    const isDir = rnd() < 0.3;
    const p = path.join(parent, `${isDir ? 'D' : 'f'}${i}${isDir ? '' : '.cs'}`);
    if (isDir) dirs.push(p);
    st.push({ path: p, item: pick(ITEMS), isDir });
  }
  // a few moves (both halves listed, as svn status shows them)
  for (let i = 0; i < n / 10; i++) {
    const a = pick(st);
    const b = pick(st);
    if (a === b) continue;
    a.movedTo = b.path; b.movedFrom = a.path;
  }
  const taskAbs = new Set();
  for (let i = 0; i < 1 + n / 15; i++) taskAbs.add(key(rnd() < 0.5 ? pick(st).path : path.join(pick(dirs), `task${i}.cs`)));
  return { st, taskAbs };
}

const svc = new Service();
const scope = { svnPath: WC };
const keysOf = (list) => list.map((x) => x.k).sort();

// ---- same answers as the reference
for (let round = 0; round < 300; round++) {
  const { st, taskAbs } = randomWc(5 + Math.floor(rnd() * 60));
  const a = reference(st, taskAbs);
  const b = svc._keepGroups(st, taskAbs);
  assert.strictEqual(b.items.length, a.items.length);
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i];
    const y = b.items[i];
    const where = `round ${round}, ${x.e.path} (${x.e.item})`;
    assert.strictEqual(b.fixed(y), a.fixed(x), `fixed: ${where}`);
    assert.strictEqual(b.stuck(y), a.group(x).some(a.fixed), `stuck: ${where}`);
    assert.deepStrictEqual(keysOf(b.group(y)), keysOf(a.group(x)), `group: ${where}`);
    assert.strictEqual(b.above(y).some((z) => b.UNIT.includes(z.e.item)), a.items.some((z) => a.below(x, z) && a.UNIT.includes(z.e.item)), `in a deleted folder: ${where}`);
    assert.strictEqual(b.countInside(y), a.items.filter((z) => a.below(z, x)).length, `inside: ${where}`);
  }
  // _keepSet: what stays for a random choice
  const keep = st.filter(() => rnd() < 0.3).map((e) => path.relative(WC, e.path).split(path.sep).join('/'));
  const want = new Set(keep.map((p) => key(path.join(WC, ...p.split('/')))));
  const expect = new Map();
  for (const x of a.items) {
    if (!want.has(x.k) || expect.has(x.k)) continue;
    const gr = a.group(x);
    if (gr.some(a.fixed)) continue;
    for (const z of gr) expect.set(z.k, z.e);
  }
  assert.deepStrictEqual([...svc._keepSet(scope, st, taskAbs, keep).keys()].sort(), [...expect.keys()].sort(), `_keepSet: round ${round}`);
}
ok('300 random working copies: groups, stuck, folders, _keepSet as the first version');

// ---- a big working copy: a deleted folder with 4000 items in it, an svn-added tree of 3000 files, 3000 modified files
{
  const st = [];
  const del = path.join(WC, 'Old');
  st.push({ path: del, item: 'deleted', isDir: true });
  for (let i = 0; i < 40; i++) {
    st.push({ path: path.join(del, `d${i}`), item: 'deleted', isDir: true });
    for (let j = 0; j < 100; j++) st.push({ path: path.join(del, `d${i}`, `f${j}.cs`), item: 'deleted' });
  }
  const add = path.join(WC, 'New');
  st.push({ path: add, item: 'added', isDir: true });
  for (let i = 0; i < 30; i++) {
    st.push({ path: path.join(add, `d${i}`), item: 'added', isDir: true });
    for (let j = 0; j < 100; j++) st.push({ path: path.join(add, `d${i}`, `f${j}.cs`), item: 'added' });
  }
  for (let i = 0; i < 3000; i++) st.push({ path: path.join(WC, 'Src', `m${i % 50}`, `f${i}.cs`), item: 'modified' });
  const taskAbs = new Set([key(path.join(del, 'd3', 'f7.cs')), key(path.join(WC, 'Src', 'm1', 'f1.cs')), key(path.join(WC, 'Web', 'x.cs'))]);
  const t0 = Date.now();
  const g = svc._keepGroups(st, taskAbs);
  // the loop of localApplyPlan
  let always = 0;
  let choices = 0;
  for (const x of g.items) {
    if (g.stuck(x)) { always++; continue; }
    if (g.above(x).some((y) => g.UNIT.includes(y.e.item))) continue;
    if (x.e.item === 'added' && g.countInside(x)) continue;
    choices++;
  }
  const kept = svc._keepSet(scope, st, taskAbs, ['New/d1/f1.cs', 'Src/m2/f2.cs', 'Old']);
  const ms = Date.now() - t0;
  assert.strictEqual(always, 4041 + 1, 'the deleted folder with everything in it (a task file is inside), and the task\'s own modified file');
  assert.strictEqual(choices, 3000 + 2999, 'every file of the added tree, every other modified file');
  assert.strictEqual(kept.size, 3 + 1, 'a file in the added tree stays with its added folders; the deleted folder cannot stay');
  assert(ms < 3000, `${g.items.length} items took ${ms} ms`);
  ok(`${g.items.length} changed items: plan and kept set in ${ms} ms`);
}

console.log(`# ${step} ok`);
