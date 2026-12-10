'use strict';
/**
 * What the MCP server adds when the client is Visual Studio (SVNWT_CLIENT=visualstudio in its .mcp.json entry, see
 * src/core/visualStudio.js): two tools that open things in Visual Studio, and the part of the workflow that differs
 * there. Visual Studio has no svnwt views: the user gives requests and review feedback in Copilot Chat, and looks at
 * a task's changes in Visual Studio's own comparison view.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vs = require('../core/visualStudio');

const CLIENT = 'visualstudio';
const str = (description) => ({ type: 'string', description });
const TASK = str('Task id (e.g. "7-fix-login" or just the number "7"), changelist name, or any path inside the task worktree.');

/** Appended to the workflow for a Visual Studio client (MCP `instructions`, and the `workflow` of svnwt_status / svnwt_task_info). */
const VS_WORKFLOW = `
## Visual Studio (the program you run in)
V1. Visual Studio's agent edits only files of the solution or folder that is open. A task worktree is another folder,
   so a task is worked on in the Visual Studio window that has its worktree open:
   - \`svnwt_status\` says the open solution is inside a task worktree (\`from: "worktree"\`): this is that task's
     window. Call \`svnwt_task_info\` and work here.
   - Otherwise (the SVN working copy's solution is open): create the task with the user's whole request in
     \`description\` (or pick the existing task), then call \`svnwt_task_open\`. It opens the worktree in a new Visual
     Studio window. Tell the user to continue in that window's Copilot Chat ("작업 #N 진행해줘" is enough, the task
     keeps the request). Never edit the working copy instead, and do not write worktree files through terminal
     commands to get around this.
V2. Reading works from any window: \`svnwt_task_diff\`, \`svnwt_task_review_get\`, \`svnwt_task_info\`. When the user
   wants to look at what a task changed (before giving feedback, after a review), call \`svnwt_task_show_changes\`: it
   opens the changed files in Visual Studio's comparison view. What they tell you afterwards is feedback (rule 11).
V3. There is no svnwt view in Visual Studio. The review screen, "로컬에 반영" and "커밋 준비" are in VS Code's
   "SVN Worktree" view on this PC, which shows the same tasks (nothing to export or sync). When a task is ready
   (\`svnwt_task_changelist\`), tell the user to commit it from there. A local test request (\`svnwt_test_request\`)
   is also answered in VS Code: tell the user when you are waiting for it.
`;

// ------------------------------------------------------------------ comparison files
const DIFF_ROOT = () => path.join(os.tmpdir(), 'svnwt-diff');

/** Read-only files do not delete on Windows: make them writable first. Only ever called inside DIFF_ROOT. */
function rmTree(dir) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) rmTree(p);
    else { try { fs.chmodSync(p, 0o666); fs.unlinkSync(p); } catch (_) { /* open in Visual Studio: next time */ } }
  }
  try { fs.rmdirSync(dir); } catch (_) { /* not empty */ }
}

/** Comparison files of earlier calls (older than two days). */
function sweepDiffFiles() {
  let ents = [];
  try { ents = fs.readdirSync(DIFF_ROOT(), { withFileTypes: true }); } catch (_) { return; }
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const p = path.join(DIFF_ROOT(), e.name);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 2 * 24 * 3600 * 1000) rmTree(p); } catch (_) { /* gone */ }
  }
}

/** `data` as a read-only file named like `rel` (the extension picks the syntax colouring), under dir/<hash of key>/. */
function sideFile(dir, key, rel, data) {
  const f = path.join(dir, crypto.createHash('md5').update(key).digest('hex').slice(0, 8), path.posix.basename(rel));
  try { if (fs.statSync(f).size === data.length) return f; } catch (_) { /* not there yet */ }
  fs.mkdirSync(path.dirname(f), { recursive: true });
  try { fs.chmodSync(f, 0o666); } catch (_) { /* new file */ }
  fs.writeFileSync(f, data);
  try { fs.chmodSync(f, 0o444); } catch (_) { /* stays writable */ }
  return f;
}

// How long a `devenv /Diff` may take to hand its comparison to the open instance, and how long a devenv that turned
// out to be the first instance gets before the next file is sent to it. Not measured on a real Visual Studio.
const WAIT_MS = Number(process.env.SVNWT_VS_WAIT_MS) || 4000;
const SETTLE_MS = process.env.SVNWT_VS_SETTLE_MS !== undefined ? Number(process.env.SVNWT_VS_SETTLE_MS) : 8000;

const lower = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase();

const TOOLS = [
  {
    name: 'svnwt_task_open',
    clients: [CLIENT],
    description: 'Visual Studio: open a task\'s worktree in a new Visual Studio window (its solution, else the folder). Visual Studio\'s agent edits only files of the open solution, so a task is worked on in the window that has its worktree open. Call it after svnwt_task_create (or to continue an existing task) when the open solution is not that worktree, then tell the user to continue in the new window\'s Copilot Chat.',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK, solution: str('Solution to open when the worktree has several: a path from `candidates` of an earlier call (relative to the worktree) or an absolute path inside the worktree.') } },
    async handler(svc, a) {
      const { task } = svc.resolveTask(a.task);
      if (task.status === 'archived' || !fs.existsSync(task.workPath)) throw new Error(`작업 #${task.no} 의 worktree 가 없습니다 (보관된 작업).`);
      const root = task.worktree || task.workPath;
      let target;
      if (a.solution) {
        target = path.isAbsolute(a.solution) ? path.normalize(a.solution) : path.join(task.workPath, a.solution);
        const rel = path.relative(root, target);
        if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(target)) throw new Error(`worktree 안에 없는 파일입니다: ${a.solution}`);
      } else {
        let found = await vs.solutions(task.workPath, root);
        if (found.length > 1) {
          // several solutions: the ones whose folder holds the task's changed files
          let files = [];
          try { files = ((await svc.taskInfo(task.id, { checkSvn: false })).files || []).map((f) => path.join(task.workPath, ...f.path.split('/')).toLowerCase()); } catch (_) { /* no changes yet */ }
          const mine = found.filter((s) => files.some((f) => f.startsWith(path.dirname(s).toLowerCase() + path.sep)));
          if (mine.length) found = mine;
        }
        if (found.length > 1) {
          return {
            opened: false, task: task.id, workPath: task.workPath, candidates: found.map((s) => path.relative(task.workPath, s)),
            next: 'Several solutions: ask the user which one (or use the one that matches the solution open now), then call svnwt_task_open again with `solution`.',
          };
        }
        target = found[0] || task.workPath;
      }
      const r = await vs.open(target);
      return {
        opened: true, task: task.id, target, kind: fs.statSync(target).isDirectory() ? 'folder' : 'solution', devenv: r.devenv,
        next: `Tell the user: 작업 #${task.no} 의 worktree 를 새 Visual Studio 창으로 열었습니다. 그 창의 Copilot Chat 에서 "작업 #${task.no} 진행해줘" 처럼 이어서 요청하세요. Do not edit the task's files from this window.`,
      };
    },
  },
  {
    name: 'svnwt_task_show_changes',
    clients: [CLIENT],
    description: 'Visual Studio: show what a task changed in Visual Studio\'s comparison view, one tab per file (left = the SVN base, right = the task\'s file). For the user to look at the change and give feedback. Without `files` it opens the first changed files (`max`, default 8) and lists the rest in `more`; call again with `files` for those.',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK,
        files: { type: 'array', items: { type: 'string' }, description: 'Changed files to show (paths relative to the scope, as in svnwt_task_info `files`).' },
        max: { type: 'number', description: 'How many files to open at most (default 8, up to 30).' },
      },
    },
    async handler(svc, a) {
      const { scope, task } = svc.resolveTask(a.task);
      const info = await svc.taskInfo(task.id, { checkSvn: false });
      const all = info.files || [];
      if (!all.length || !info.base) return { task: task.id, opened: [], note: 'The task has no committed changes to show.' };
      let pick = all;
      let notFound = [];
      if (Array.isArray(a.files) && a.files.length) {
        const want = a.files.map(lower);
        pick = all.filter((f) => want.includes(lower(f.path)) || (f.from && want.includes(lower(f.from))));
        notFound = a.files.filter((w) => !all.some((f) => lower(f.path) === lower(w) || lower(f.from) === lower(w)));
        if (!pick.length) throw new Error(`이 작업이 바꾼 파일이 아닙니다: ${a.files.join(', ')}`);
      }
      const max = Math.max(1, Math.min(30, Number(a.max) || 8));
      const text = pick.filter((f) => !f.binary);
      const now = text.slice(0, max);
      await vs.devenv(); // no Visual Studio: say so before writing files
      sweepDiffFiles();
      const git = await svc.git(scope);
      const dir = path.join(DIFF_ROOT(), `${task.no}-${String(info.base).slice(0, 8)}`);
      const blob = async (rev, rel) => sideFile(dir, `${rev}:${rel}`, rel, (await git.blob(rev, rel)) || Buffer.alloc(0));
      const empty = (rel) => sideFile(dir, `empty:${rel}`, rel, Buffer.alloc(0));
      const opened = [];
      let wait = WAIT_MS;
      let settled = false;
      for (const f of now) {
        const work = path.join(task.workPath, ...f.path.split('/'));
        const left = f.status === 'A' ? empty(f.path) : await blob(info.base, f.from || f.path);
        // the task's file as it is on disk (uncommitted edits too); gone (deleted, archived task): the last commit
        const right = f.status === 'D' ? empty(f.path) : task.status !== 'archived' && fs.existsSync(work) ? work : await blob(info.tip, f.path);
        const r = await vs.diff(left, right, `r${info.scope.revision} ${f.from || f.path}`, `#${task.no} ${f.path}${f.status === 'D' ? ' (삭제)' : f.status === 'A' ? ' (추가)' : ''}`, { waitMs: wait });
        // still running: that devenv became the IDE itself (none was open). Give it time before the next file goes to it.
        if (!r.exited && !settled) { settled = true; await new Promise((res) => setTimeout(res, SETTLE_MS)); wait = Math.min(wait, 2000); }
        opened.push(f.path);
      }
      const more = text.slice(max).map((f) => f.path);
      const binary = pick.filter((f) => f.binary).map((f) => f.path);
      return {
        task: task.id, base: `r${info.scope.revision}`, opened,
        ...(more.length ? { more } : {}), ...(binary.length ? { binaryNotShown: binary } : {}), ...(notFound.length ? { notChangedByTask: notFound } : {}),
        next: 'Tell the user the comparison tabs are open in Visual Studio (left = SVN base, right = the task). Their remarks on the change are feedback: apply them in the task (rule 11), in the window that has the worktree open.',
      };
    },
  },
];

module.exports = { TOOLS, VS_WORKFLOW, CLIENT };
