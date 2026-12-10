'use strict';
/**
 * Where a line of one text is in another version of it (src/ext/codeNav.js: a position in a diff document is asked at
 * the same file of the SVN working copy, and the answer is brought back).
 *
 * A map is the list of equal line runs of the two texts, `a` being one side and `b` the other:
 *   [{ a: first line in a, b: first line in b, n: number of lines }]   ascending on both sides
 * Lines are compared as they are (no trimming): a position in an equal line has the same column on both sides.
 */

const MAX_D = 1500; // edits the search goes up to; beyond it only the common start and end of the texts are mapped

const splitLines = (text) => String(text).split(/\r\n|\r|\n/);

/** Myers' greedy diff on two arrays of numbers: matched index pairs [[x, y]…] ascending, null when more than maxD edits apart. */
function matches(A, B, maxD) {
  const N = A.length;
  const M = B.length;
  const max = Math.min(N + M, maxD);
  const off = max + 1;
  const V = new Int32Array(2 * max + 3);
  const trace = []; // trace[d]: V before round d, the slice for k = -d-1 … d+1
  let D = -1;
  for (let d = 0; d <= max && D < 0; d++) {
    trace.push(V.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) ? V[off + k + 1] : V[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      V[off + k] = x;
      if (x >= N && y >= M) { D = d; break; }
    }
  }
  if (D < 0) return null;
  const out = [];
  let x = N;
  let y = M;
  for (let d = D; d > 0; d--) {
    const v = trace[d];
    const at = (k) => v[k + d + 1];
    const k = x - y;
    const pk = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
    const px = at(pk);
    const py = px - pk;
    while (x > px && y > py) { x--; y--; out.push([x, y]); }
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) { x--; y--; out.push([x, y]); }
  return out.reverse();
}

/**
 * The equal runs of two texts (strings, or arrays of lines). Texts too far apart (MAX_D edits between their common
 * start and end): only that start and end.
 */
function build(aText, bText, maxD = MAX_D) {
  const a = Array.isArray(aText) ? aText : splitLines(aText);
  const b = Array.isArray(bText) ? bText : splitLines(bText);
  const runs = [];
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  if (s) runs.push({ a: 0, b: 0, n: s });
  if (ea > s && eb > s) {
    const ids = new Map();
    const id = (line) => { let i = ids.get(line); if (i === undefined) { i = ids.size; ids.set(line, i); } return i; };
    const A = new Int32Array(ea - s);
    const B = new Int32Array(eb - s);
    for (let i = s; i < ea; i++) A[i - s] = id(a[i]);
    for (let i = s; i < eb; i++) B[i - s] = id(b[i]);
    const pairs = matches(A, B, maxD) || [];
    let cur = null;
    for (const [x, y] of pairs) {
      if (cur && cur.a + cur.n === x + s && cur.b + cur.n === y + s) cur.n++;
      else { cur = { a: x + s, b: y + s, n: 1 }; runs.push(cur); }
    }
  }
  if (a.length > ea) runs.push({ a: ea, b: eb, n: a.length - ea });
  return { runs, a: a.length, b: b.length, same: runs.length === 1 && runs[0].n === a.length && a.length === b.length };
}

/** A map of two equal texts of `n` lines. */
const identity = (n) => ({ runs: n ? [{ a: 0, b: 0, n }] : [], a: n, b: n, same: true });

/** Index of the last run starting at or before `line` on the `from` side ('a' | 'b'), -1 when there is none. */
function runAt(runs, line, from) {
  let lo = 0;
  let hi = runs.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid][from] <= line) { hit = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return hit;
}

/** The line of the other side that `line` of side `from` equals, -1 for a line that is not in an equal run. */
function mapLine(map, line, from = 'a') {
  const to = from === 'a' ? 'b' : 'a';
  const i = runAt(map.runs, line, from);
  if (i < 0) return -1;
  const r = map.runs[i];
  return line < r[from] + r.n ? r[to] + (line - r[from]) : -1;
}

/** For a line outside the equal runs: the lines around it on its own side and the lines facing them, [lo, hi) each. */
function gapOf(map, line, from = 'a') {
  const to = from === 'a' ? 'b' : 'a';
  const i = runAt(map.runs, line, from);
  const prev = i >= 0 ? map.runs[i] : null;
  const next = map.runs[i + 1] || null;
  return {
    fromLo: prev ? prev[from] + prev.n : 0, fromHi: next ? next[from] : map[from],
    toLo: prev ? prev[to] + prev.n : 0, toHi: next ? next[to] : map[to],
  };
}

const WORD = /[\p{L}\p{N}_$@]+/gu;
/** The identifier at column `ch` of a line (also right behind it): { text, start }, else null. */
function wordAt(text, ch) {
  WORD.lastIndex = 0;
  let m;
  while ((m = WORD.exec(String(text)))) {
    if (m.index > ch) break;
    if (ch <= m.index + m[0].length) return { text: m[0], start: m.index };
  }
  return null;
}

const NAME_CHARS = '\\p{L}\\p{N}_$@';
/** A pattern for `name` as a whole identifier (global, unicode). */
const wholeWord = (name) => new RegExp(`(?<![${NAME_CHARS}])${String(name).replace(/[$]/g, '\\$&')}(?![${NAME_CHARS}])`, 'gu');

/**
 * How the name at column `start` is used on its line: { before, next }.
 * before: the receiver chain right in front of it, without spaces ("svc.", "this.svc.", "Util::"); "new " after that
 * keyword; "?" for a receiver that is not a chain of plain names (the result of a call or an index); "" for none.
 * next: the first character behind it that is not a space ("(" for a call).
 */
function usageOf(text, start, length) {
  const head = String(text).slice(0, start).replace(/\s+$/, '');
  const next = (/\S/.exec(String(text).slice(start + length)) || [''])[0];
  const ACCESS = /(\?\.|\.|->|::)$/;
  let before = '';
  const chain = new RegExp(`((?:[${NAME_CHARS}]+\\s*(?:\\?\\.|\\.|->|::)\\s*)+)$`, 'u').exec(head);
  if (chain) {
    const rest = head.slice(0, chain.index).replace(/\s+$/, '');
    before = ACCESS.test(rest) || /[)\]]$/.test(rest) ? '?' : chain[1].replace(/\s+/g, '');
  } else if (ACCESS.test(head)) before = '?';
  else if (new RegExp(`(^|[^${NAME_CHARS}])new$`, 'u').test(head)) before = 'new ';
  return { before, next };
}

/** Is column `ch` of a line inside a comment, as far as the line alone tells (a line comment, a line of a block comment)? */
function inComment(text, ch) {
  const t = String(text);
  if (/^\s*(\*|\/\*)/.test(t)) return true;
  const cut = t.indexOf('//');
  return cut >= 0 && cut < ch && !/:$/.test(t.slice(0, cut)); // "http://…" in a string is not one
}

/**
 * A position of side `from` on the other side: { line, character, exact }.
 * A line of an equal run: the same column (exact). A changed line: the same identifier in the lines facing that
 * change, the occurrence nearest to where the line is within the change and to the column (not exact); null when the
 * position is not on an identifier or the other side does not have it there.
 * `fromLine(i)` / `toLine(i)`: the text of a line of either side.
 */
function mapPos(map, line, ch, from, fromLine, toLine) {
  const hit = mapLine(map, line, from);
  if (hit >= 0) return { line: hit, character: ch, exact: true };
  if (!fromLine || !toLine) return null;
  const w = wordAt(fromLine(line), ch);
  if (!w) return null;
  const g = gapOf(map, line, from);
  if (g.toHi <= g.toLo) return null;
  const want = g.toLo + Math.min(line - g.fromLo, g.toHi - g.toLo - 1);
  const re = wholeWord(w.text);
  let best = null;
  for (let l = g.toLo; l < g.toHi; l++) {
    const text = String(toLine(l));
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const cost = Math.abs(l - want) * 1000 + Math.abs(m.index - w.start);
      if (!best || cost < best.cost) best = { cost, line: l, character: m.index + Math.min(ch - w.start, w.text.length) };
    }
  }
  return best ? { line: best.line, character: best.character, exact: false } : null;
}

/**
 * A range ({ start, end } of { line, character }) on the other side, null when its start cannot be placed. A range
 * placed by its identifier (a changed line) keeps its length on that one line.
 */
function mapRange(map, range, from, fromLine, toLine) {
  const s = mapPos(map, range.start.line, range.start.character, from, fromLine, toLine);
  if (!s) return null;
  const oneLine = range.start.line === range.end.line;
  const len = oneLine ? range.end.character - range.start.character : 0;
  if (oneLine || !s.exact) return { start: { line: s.line, character: s.character }, end: { line: s.line, character: s.character + len }, exact: s.exact };
  const e = mapLine(map, range.end.line, from);
  return { start: { line: s.line, character: s.character }, end: e >= s.line ? { line: e, character: range.end.character } : { line: s.line, character: s.character }, exact: true };
}

/**
 * Semantic tokens of side `from` (LSP encoding: deltaLine, deltaStart, length, type, modifiers per token) on the other
 * side. Tokens of lines outside the equal runs are left out.
 */
function mapTokens(data, map, from = 'b') {
  const to = from === 'a' ? 'b' : 'a';
  const out = [];
  let line = 0;
  let ch = 0;
  let i = 0; // runs are ascending on both sides and so are the tokens
  let lastLine = 0;
  let lastCh = 0;
  for (let p = 0; p + 4 < data.length; p += 5) {
    const dl = data[p];
    line += dl;
    ch = dl ? data[p + 1] : ch + data[p + 1];
    while (i < map.runs.length && map.runs[i][from] + map.runs[i].n <= line) i++;
    const r = map.runs[i];
    if (!r || r[from] > line) continue;
    const l = r[to] + (line - r[from]);
    out.push(l - lastLine, l === lastLine ? ch - lastCh : ch, data[p + 2], data[p + 3], data[p + 4]);
    lastLine = l;
    lastCh = ch;
  }
  return Uint32Array.from(out);
}

module.exports = { build, identity, splitLines, mapLine, mapPos, mapRange, mapTokens, wordAt, wholeWord, usageOf, inComment, gapOf, MAX_D };
