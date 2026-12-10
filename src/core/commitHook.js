'use strict';
/**
 * The first commit of a task shows the rules, whatever makes the commit.
 *
 * An agent that never calls an svnwt tool (a Copilot session started in a worktree folder, another agent program, a
 * model that skips svnwt_task_info) edits the worktree and runs `git commit` itself: nothing svnwt returns reaches it.
 * The commit is the one step it cannot skip, so the scope's repository has a pre-commit hook: the first commit in a
 * task worktree stops once and prints the user's rules and the project instructions, the agent fixes the change and
 * commits again. Checked with a real Copilot session (2026-12): with no svnwt tool at all it kept every rule.
 *
 *  - svnwt's own git calls set SVNWT_GIT and pass (git.js); svnwt_task_commit holds the first commit the same way
 *    and shares the "shown" mark, so nothing is shown twice.
 *  - Once per task: the mark is a file in the worktree's own git folder.
 *  - Fails open: no message file, no rules, anything unexpected => the commit goes through.
 *  - `git commit --no-verify` skips it. It is a reminder at the right moment, not a lock.
 */
const fs = require('fs');
const path = require('path');

const MARK = '# svnwt:first-commit-rules';
const VERSION = 1;
const MESSAGE_FILE = 'svnwt-commit-rules.txt';
const SHOWN_FILE = 'svnwt-rules-shown';

// sh of Git for Windows runs it; only builtins, git, cat. LF line ends.
const HOOK = `#!/bin/sh
${MARK} v${VERSION}
# Written by the SVN Worktree (svnwt) extension, which rewrites it. The first commit in a task worktree stops once and
# prints what the task must follow (${MESSAGE_FILE} in this repository). svnwt's own commits pass.
[ -n "$SVNWT_GIT" ] && exit 0
common=$(git rev-parse --git-common-dir 2>/dev/null) || exit 0
dir=$(git rev-parse --git-dir 2>/dev/null) || exit 0
[ -n "$common" ] && [ -n "$dir" ] || exit 0
msg="$common/${MESSAGE_FILE}"
[ -s "$msg" ] || exit 0
[ -e "$dir/${SHOWN_FILE}" ] && exit 0
: > "$dir/${SHOWN_FILE}" 2>/dev/null || exit 0
cat "$msg" >&2
exit 1
`;

const hookFile = (gitDir) => path.join(gitDir, 'hooks', 'pre-commit');
const messageFile = (gitDir) => path.join(gitDir, MESSAGE_FILE);

/**
 * What the stopped commit prints. '' when there is nothing to follow (then no commit is stopped).
 * Fixed text in English: it is read by models, and a console in another code page breaks Korean (the rules are the
 * user's own text and stay as written; the last line names the UTF-8 file).
 */
function message({ rules = [], instructions = [], file = '' } = {}) {
  if (!rules.length && !instructions.length) return '';
  const out = [
    '[svnwt] Commit stopped once. Read what this task must follow, fix the change, then commit again.',
    '',
    'This folder is an svnwt task worktree: the change goes to SVN after the user reviews it.',
    '- Edit only inside this worktree. Never run svn commit / revert / update / switch.',
    '- Do not build, run tests or review the change on your own. Only when the user asked for it.',
  ];
  if (rules.length) out.push('', "The user's rules (follow every one):", ...rules.map((r) => `- ${String(r).replace(/\s*\r?\n\s*/g, ' ')}`));
  if (instructions.length) {
    out.push('', 'Project instructions (follow those that apply to the files you changed):');
    for (const i of instructions) {
      out.push('', `## ${i.file} (applies to: ${i.appliesTo}${i.appliesTo === 'all files' ? '' : `; paths relative to ${i.globsRelativeTo}`})`);
      out.push(i.text === null || i.text === undefined ? '(not included: open the file and read it)' : String(i.text).trim());
    }
  }
  out.push('', 'Compare your change and the commit message with all of the above and fix what breaks one, then commit again.',
    `Shown once per task.${file ? ` The same text as a UTF-8 file: ${file}` : ''}`);
  return out.join('\n') + '\n';
}

function writeIfChanged(file, text) {
  let cur = null;
  try { cur = fs.readFileSync(file, 'utf8'); } catch (_) { /* missing */ }
  if (cur === text) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return true;
}

/**
 * Put the hook and the current message into a scope's repository (no rules and no instructions: no message file, so
 * nothing stops). A pre-commit hook that is not svnwt's is left alone.
 * @returns {{hook: boolean, message: boolean, foreign?: boolean}} what was written
 */
function sync(gitDir, { rules = [], instructions = [] } = {}) {
  const out = { hook: false, message: false };
  if (!gitDir || !fs.existsSync(gitDir)) return out;
  const hf = hookFile(gitDir);
  let cur = null;
  try { cur = fs.readFileSync(hf, 'utf8'); } catch (_) { /* missing */ }
  if (cur !== null && !cur.includes(MARK)) out.foreign = true;
  else out.hook = writeIfChanged(hf, HOOK);
  const mf = messageFile(gitDir);
  const text = message({ rules, instructions, file: mf });
  if (text) out.message = writeIfChanged(mf, text);
  else if (fs.existsSync(mf)) { fs.rmSync(mf, { force: true }); out.message = true; }
  return out;
}

/** Were the rules shown for the task of this worktree git folder (<repo>/worktrees/<name>)? */
function shown(wtGitDir) {
  return !!wtGitDir && fs.existsSync(path.join(wtGitDir, SHOWN_FILE));
}

/** Note that they were: the hook and svnwt_task_commit then let the commit through. */
function mark(wtGitDir) {
  if (!wtGitDir) return false;
  try { fs.writeFileSync(path.join(wtGitDir, SHOWN_FILE), ''); return true; } catch (_) { return false; }
}

module.exports = { HOOK, MARK, MESSAGE_FILE, SHOWN_FILE, hookFile, messageFile, message, sync, shown, mark };
