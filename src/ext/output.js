'use strict';
/**
 * The "SVN Worktree" output channel, keeping only the last lines.
 * VS Code holds the whole text of an output channel in the window (renderer) memory, shown or not, and never
 * drops it. Build output of every 로컬 반영 goes there, so over a working day it piled up in the same process
 * that crashes with "window terminated unexpectedly (code -536870904)" when it runs out of memory.
 * The full build output stays in the build log files (svnwt home/builds).
 */
function createCappedOutput(vscode, name, { max = 20000, keep = 5000 } = {}) {
  const ch = vscode.window.createOutputChannel(name);
  let lines = []; // complete lines
  let cur = ''; // text after the last newline
  let dropped = 0;
  const add = (v) => {
    const parts = (cur + v).split('\n');
    cur = parts.pop();
    for (const l of parts) lines.push(l);
    if (lines.length <= max) return;
    dropped += lines.length - keep;
    lines = lines.slice(-keep);
    const head = `… 오래된 출력 ${dropped.toLocaleString()}줄은 VS Code 메모리를 아끼려고 지웠습니다 (빌드 전체 로그는 svnwt 홈의 builds 폴더).`;
    const text = `${head}\n${lines.join('\n')}\n${cur}`;
    if (typeof ch.replace === 'function') ch.replace(text);
    else { ch.clear(); ch.append(text); }
  };
  return {
    get name() { return ch.name; },
    appendLine(s) { const v = `${s}\n`; ch.append(v); add(v); },
    append(s) { const v = String(s); ch.append(v); add(v); },
    replace(s) { ch.replace(String(s)); lines = []; cur = ''; dropped = 0; add(String(s)); },
    clear() { ch.clear(); lines = []; cur = ''; dropped = 0; },
    show(...a) { ch.show(...a); },
    hide() { ch.hide(); },
    dispose() { ch.dispose(); lines = []; cur = ''; },
    get lineCount() { return lines.length; },
  };
}

module.exports = { createCappedOutput };
