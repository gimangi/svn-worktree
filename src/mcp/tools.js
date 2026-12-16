'use strict';
const path = require('path');
const { summarizeDirty } = require('../core/service');
const { REVIEW_STEPS, AGENT_INSTRUCTIONS, WORKFLOW_CORE } = require('./instructions');
const vsTools = require('./vsTools');
const examples = require('../core/examples');
const viewed = require('../core/viewed');
const { createLive } = require('../core/live');
const localTest = require('../core/localTest');

/**
 * What the user marked while reading the diff in the review panel (src/core/viewed.js): files set aside for another
 * look with their notes and the lines of the blocks held, files that changed after the user had checked them.
 * {} when the user marked nothing.
 */
async function userMarks(svc, task, files) {
  try {
    const data = viewed.read(svc, task);
    if (!viewed.used(data)) return {};
    const sum = viewed.summary(files, data);
    const heldFiles = files.filter((f) => sum.by[f.path].state === 'hold');
    const at = await viewed.heldLines(svc, task, heldFiles);
    const held = heldFiles.map((f) => ({ file: f.path, ...(at[f.path] ? { lines: at[f.path] } : {}), ...(sum.by[f.path].note ? { note: sum.by[f.path].note } : {}) }));
    const changed = files.filter((f) => sum.by[f.path].state === 'changed').map((f) => f.path);
    return { userReview: { checked: sum.n.ok, of: sum.n.total, ...(held.length ? { heldForAnotherLook: held } : {}), ...(changed.length ? { changedAfterUserChecked: changed } : {}) } };
  } catch (_) { return {}; }
}

/**
 * The workflow inside the tool result: a tool result every agent reads, the MCP server `instructions` not (a Copilot
 * chat session never shows them to the model, see WORKFLOW_CORE; for Visual Studio's Copilot it is not documented).
 * Visual Studio client, which has no svnwt instruction file either: `full` = the whole workflow (svnwt_status, where
 * every request starts), else its own part. Every other client: the short core.
 */
function workflowField(ctx, full) {
  if (!ctx || ctx.client !== vsTools.CLIENT) return { workflow: WORKFLOW_CORE };
  return { workflow: full ? AGENT_INSTRUCTIONS + vsTools.VS_WORKFLOW : `${WORKFLOW_CORE}\n${vsTools.VS_WORKFLOW.trim()}` };
}

/** The agent of this task has the rules now (a result carried them): its first commit is not held, by svnwt_task_commit or the hook. */
function rulesGiven(svc, task) {
  try { svc.syncCommitRules(task.scopeId); svc.markRulesShown(task.id); } catch (_) { /* never fails the tool */ }
}

/**
 * svnwt_task_commit for a task whose agent was never given the rules (it was sent to an existing worktree and went
 * straight to editing): the commit is not made, the answer is the rules. Once per task, the same mark as the
 * pre-commit hook (core/commitHook.js). null: commit.
 */
function rulesBeforeFirstCommit(svc, ref, ctx) {
  try {
    const { scope, task } = svc.resolveTask(ref);
    if (task.status !== 'active' || svc.rulesShown(task.id)) return null;
    const rules = svc.listRules().map((r) => r.text);
    const projectInstructions = safeInstructions(svc, scope.id);
    if (!rules.length && !projectInstructions.length) return null;
    if (!svc.markRulesShown(task.id)) return null; // cannot note it: do not hold every commit
    return {
      ok: false, committed: false, needs: 'rules',
      message: 'NOT committed yet. This task has rules you were not given: read `rules` and `projectInstructions` below, fix the change (and the commit message) where it breaks one, then call svnwt_task_commit again. This happens once per task.',
      mustFollow: MUST_FOLLOW, rules, projectInstructions, ...outsideFiles(svc, scope.id), ...workflowField(ctx, false),
    };
  } catch (_) { return null; }
}

/** 자동 반영 (src/core/live.js) for this service: the working-copy side of it runs here too, the watching is the window's. */
function liveOf(svc) {
  if (!svc._liveApi) svc._liveApi = createLive(svc);
  return svc._liveApi;
}

/**
 * svnwt_live_state: per scope which tasks are on the working copy and how much of each, task numbers instead of ids.
 * Asked about one task (an agent about to test it on the local site): the working copy is brought up to that task's
 * worktree first, as the window does a second after an edit (no window open, or the edit was made just now: the test
 * would see the old file), and `localTest` says what the test needs (src/core/localTest.js).
 */
async function liveState(svc, a) {
  const live = liveOf(svc);
  const one = a.task ? svc.resolveTask(a.task) : null;
  const ids = one ? [one.scope.id] : a.scope ? [svc.resolveScope(a.scope).id] : svc.listScopes().map((s) => s.id);
  const enabled = live.enabled();
  if (one && enabled && one.task.status === 'active') { try { await live.sync(one.scope.id, { tasks: [one.task.id] }); } catch (_) { /* the state says what is there */ } }
  const scopes = ids.map((id) => {
    const st = live.state(id);
    const solo = st.solo ? st.live.find((t) => t.id === st.solo) : null;
    return {
      scope: st.scope, svnPath: st.svnPath, paused: st.paused, ...(solo ? { onlyTask: `#${solo.no}` } : {}),
      live: st.live.map((t) => ({ task: t.id, no: t.no, title: t.title, files: t.files, ...(t.wait ? { waiting: t.wait } : {}), ...(t.held ? { revertedByUser: t.held } : {}) })),
      out: st.out.map((t) => ({ task: t.id, no: t.no, title: t.title, by: t.by, files: t.files })),
    };
  });
  const res = { enabled, scopes };
  if (one) {
    const sc = scopes[0];
    const me = sc.live.find((t) => t.task === one.task.id) || sc.out.find((t) => t.task === one.task.id);
    const isLive = !!me && sc.live.includes(me);
    const ts = isLive ? live.taskState(one.task.id) : null;
    const all = live.state(sc.scope);
    const no = (x) => (x === 'local' ? 'local' : `#${(all.live.find((t) => t.id === x) || all.out.find((t) => t.id === x) || {}).no || '?'}`);
    const waiting = ts ? Object.entries(ts.waiting || {}).map(([file, by]) => ({ file, heldBy: no(by) })) : [];
    const part = isLive && (waiting.length || me.revertedByUser);
    res.task = {
      task: one.task.id, no: one.task.no, state: !enabled ? 'off' : !me ? 'none' : part ? 'partial' : isLive ? 'live' : 'out',
      ...(me && me.by ? { by: me.by, files: me.files } : {}), ...(waiting.length ? { notOnWorkingCopy: waiting } : {}), ...(isLive && me.revertedByUser ? { revertedByUser: me.revertedByUser } : {}),
    };
    const local = waiting.filter((w) => w.heldBy === 'local').length;
    res.next = {
      off: '자동 반영 is off: the task is not on the working copy. To test it there: svnwt_test_request.',
      live: 'The task is on the working copy as its worktree is now (edits follow in about a second): nothing to request or release. To check it on the local site follow `localTest.how` (address, build, where test files go, how to attach the result).',
      partial: [
        'The task is on the working copy except the files under notOnWorkingCopy' + (me && me.revertedByUser ? ` and ${me.revertedByUser} file(s) the user reverted there (svn revert)` : '') + ': the working copy has another version of those, so a test there does not see this task\'s change of them.',
        waiting.length > local || (me && me.revertedByUser) ? 'svnwt_live_apply moves the files other tasks have to this task and puts reverted files back (the user is asked unless they told you to).' : '',
        local ? 'Files held by "local" are the user\'s own local changes: svnwt_live_apply takes those for the task too, but only after the user said yes in VS Code (asked every time; their version goes to the 보관본 list and comes back when the task leaves the file).' : '',
        'To check the task on the local site when the check depends on those files: svnwt_live_apply first, then follow `localTest.how`.',
      ].filter(Boolean).join(' '),
      out: me && me.by === 'solo' ? `The user has ${sc.onlyTask || 'another task'} alone on the working copy for now, so this task is out. svnwt_live_apply puts every task back (the user is asked unless they told you to).`
        : 'The user took this task out of the working copy. svnwt_live_apply puts it back (the user is asked unless they told you to).',
      none: sc.paused ? 'A 로컬 반영 / 커밋 준비 holds the working copy; 자동 반영 goes on when it ends.' : 'Not on the working copy yet: it changes nothing so far, or the edit was made a moment ago (call again in a few seconds).',
    }[res.task.state];
    if (res.task.state === 'live' || res.task.state === 'partial') res.localTest = await localTest.before(svc, one.task.id);
  }
  return res;
}

/**
 * svnwt_test_request for a task 자동 반영 has whole on the working copy: there is nothing to reserve, so no request is
 * made and the answer is what svnwt_live_state gives. An agent asked to "check it on the local site" picks this tool
 * (a real Copilot session did, 2026-12: commit, request, then waiting for an answer nobody was asked for).
 * A task 자동 반영 has there without some files (another task or the user's local change has them), or one that is
 * out: no request either, svnwt_live_apply is the way (it moves those files to the task, the user is asked).
 * null: 자동 반영 is off, paused, or the task changes nothing yet: the queue.
 */
async function liveInsteadOfRequest(svc, ref) {
  let st;
  try { st = await liveState(svc, { task: ref }); } catch (_) { return null; }
  if (st.task && (st.task.state === 'partial' || st.task.state === 'out')) {
    return {
      status: st.task.state, task: st.task.task, no: st.task.no, requested: false,
      ...(st.task.notOnWorkingCopy ? { notOnWorkingCopy: st.task.notOnWorkingCopy } : {}), ...(st.task.revertedByUser ? { revertedByUser: st.task.revertedByUser } : {}),
      next: `No request was made: 자동 반영 is on, and the task is ${st.task.state === 'out' ? 'out of the working copy' : 'on the working copy without the files under notOnWorkingCopy (another task or the user\'s local change has them)'}. Call svnwt_live_apply with this task: it puts the task whole on the working copy (the user is asked in VS Code where needed) and answers with \`localTest\`. Do NOT call svnwt_test_wait or svnwt_test_release.`,
    };
  }
  if (!st.task || st.task.state !== 'live') return null;
  return {
    status: 'live', task: st.task.task, no: st.task.no, requested: false, localTest: st.localTest,
    next: 'No request was made and none is needed: 자동 반영 has the task on the working copy as its worktree is now (uncommitted edits too). Do NOT call svnwt_test_wait or svnwt_test_release. Check it on the local site now: follow `localTest.how`.',
  };
}

const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const TASK = str('Task id (e.g. "7-fix-login" or just the number "7"), changelist name, or any path inside the task worktree.');

const MUST_FOLLOW = 'Follow ALL of `rules` (the user\'s lasting rules) and `projectInstructions` (the project\'s .github/copilot-instructions.md, .github/instructions/*.md, AGENTS.md) in this task. Copilot does not apply those files by itself to worktree files, so read them here (text=null: open the file). appliesTo globs are relative to globsRelativeTo. If an instruction conflicts with the svnwt workflow (where to edit, no svn commands), the svnwt workflow wins; otherwise the instructions win over your own habits.';

/**
 * Where the files outside the scope folder are. A worktree holds the scope folder alone, so an agent that meets
 * `#include "../common/x.h"` searches around the worktree first (a real Copilot review spent 8 tool calls on it,
 * 2026-12) or stops to ask. Nothing when the scope is the whole working copy.
 */
function outsideFiles(svc, scopeRef) {
  let s;
  try { s = svc.resolveScope(scopeRef); } catch (_) { return {}; }
  if (!s || !s.relPath) return {};
  return {
    outsideFiles: s.linkOutside
      ? 'The folders next to the scope folder are linked into the worktree at their relative paths (e.g. ..\\common). They are the live SVN working copy: read only, never edit there.'
      : `The worktree holds only the scope folder. Files outside it that the code refers to (e.g. ..\\common\\x.h) are NOT next to the worktree: read them in the SVN working copy, where "..\\" of the worktree root is ${path.dirname(s.svnPath)}. Read only: never edit there, and read the scope's own files in the worktree (the working copy's lack this task's changes).`,
  };
}

/** Project instruction files for a scope; never fails the tool. */
function safeInstructions(svc, scope, files = null) {
  try { return svc.projectInstructions(scope, { files }); } catch (_) { return []; }
}

const CHECK_TODO = 'Compare the change with every rule in `rules` and every file in `instructions` (their text came with svnwt_status / svnwt_task_create / svnwt_task_info; open a file you have not read in this conversation). When the change breaks one, fix it in the worktree and commit again.';

/**
 * What a committed change is checked against: every rule, and the instruction files that apply to the files the
 * task changed (by name). An agent that was sent to an existing task edits and commits without svnwt_status, so
 * this is where the rules reach it for sure.
 */
async function toCheck(svc, ref) {
  let rules = [];
  let instructions = [];
  try {
    rules = svc.listRules().map((r) => r.text);
    const info = await svc.taskInfo(ref, { checkSvn: false });
    instructions = safeInstructions(svc, info.task.scopeId, info.files.map((f) => f.path)).map((x) => ({ file: x.file, appliesTo: x.appliesTo }));
  } catch (_) { /* never fails the tool */ }
  return { rules, instructions };
}

/** `examples` field (good / bad examples from earlier reviews) for a result; {} when there is none. */
async function examplesField(svc, opts) {
  try {
    const ex = examples.forTool(await svc.examplesFor(opts));
    return ex ? { examples: ex } : {};
  } catch (_) { return {}; }
}

/**
 * Tool table. handler(service, args, ctx) => result object (serialized as JSON text).
 */
/** What a review checks besides the rules and instructions (refs C1…). */
const REVIEW_CHECKLIST = [
  'Goal: does the change do what the task description asks, completely?',
  'Bugs: null / empty / boundary values, error handling, resource leaks, transactions, concurrency.',
  'Callers and other modules: search the worktree for the users of every changed function, class, setting, SQL object or resource. Does anything break?',
  'Missing related changes: project files (.csproj / .vcxproj / .sln), headers, resources, config, SQL, other layers.',
  'Encoding and line endings kept (CP949 / UTF-8, CRLF), no unrelated reformatting, no debug code, secrets or generated files.',
  'UI changes: if testRuns has a run with stale=false (the task was not changed since), open the screenshots; otherwise read the UI code paths.',
];

/**
 * Everything a review must go through, with refs for svnwt_task_review_submit's `checks`: every user rule (R1…),
 * every project instruction that applies to the changed files (I1…) and the checklist (C1…).
 */
async function reviewItems(svc, ref) {
  const info = await svc.taskInfo(ref, { checkSvn: false });
  const instructions = safeInstructions(svc, info.task.scopeId, info.files.map((f) => f.path));
  const items = [
    ...svc.listRules().map((r, i) => ({ ref: `R${i + 1}`, kind: 'rule', text: r.text })),
    ...instructions.map((x, i) => ({ ref: `I${i + 1}`, kind: 'instruction', text: x.file, appliesTo: x.appliesTo })),
    ...REVIEW_CHECKLIST.map((text, i) => ({ ref: `C${i + 1}`, kind: 'checklist', text })),
  ];
  return { info, instructions, items };
}

/** Why a submitted review is not a review yet (empty = fine). */
function reviewProblems(items, a) {
  const checks = Array.isArray(a.checks) ? a.checks : [];
  const key = (r) => String(r || '').trim().toUpperCase();
  const byRef = new Map(checks.map((c) => [key(c.ref), c]));
  const out = [];
  const missing = items.filter((it) => !byRef.has(it.ref));
  if (missing.length) out.push(`checks has no entry for ${missing.map((it) => `${it.ref} (${it.text})`).join('; ')}.`);
  const noNote = items.filter((it) => byRef.has(it.ref) && !String(byRef.get(it.ref).note || '').trim());
  if (noNote.length) out.push(`note (what you checked and where, or why it does not apply) is empty for ${noNote.map((it) => it.ref).join(', ')}.`);
  const bad = checks.filter((c) => !['ok', 'violation', 'not_applicable'].includes(c.result));
  if (bad.length) out.push(`result must be ok / violation / not_applicable (${bad.map((c) => c.ref).join(', ')}).`);
  if (!String(a.summary || '').trim()) out.push('summary is empty.');
  const serious = (a.comments || []).filter((c) => c.severity === 'blocker' || c.severity === 'major');
  if (a.verdict === 'approve' && (checks.some((c) => c.result === 'violation') || serious.length)) {
    out.push('verdict approve with a violation or a blocker / major comment: use request_changes.');
  }
  return out;
}

const TOOLS = [
  {
    name: 'svnwt_status',
    description: 'START HERE before any code change in an SVN working copy. Checks git/svn installation, and maps a path to its svnwt scope and tasks (where to edit). Without path it lists all scopes and active tasks.',
    inputSchema: { type: 'object', properties: { path: str('File or folder the user is talking about (SVN working copy path or task worktree path). Defaults to the workspace folders.') } },
    async handler(svc, a, ctx) {
      const envInfo = await svc.environment();
      if (!envInfo.ok) return { ok: false, problems: envInfo.problems };
      const paths = a.path ? [a.path] : ctx.workspaceFolders;
      const locations = paths.map((p) => ({ path: p, ...svc.mapPath(p) }));
      const scopes = svc.listScopes().map((s) => ({ id: s.id, svnPath: s.svnPath, revision: s.revision, url: s.url, lastSnapshot: s.lastSnapshot || null }));
      const tasks = svc.listTasks().map((t) => ({ id: t.id, scope: t.scopeId, title: t.title, status: t.status, workPath: t.workPath, changelist: t.changelist }));
      const locks = svc.locks().map((l) => ({ scope: l.scope, lock: l.name, op: l.op, pid: l.pid, runningSec: Math.round(l.since / 1000), holderAlive: l.alive, stale: l.stale }));
      const touched = [...new Set(locations.map((l) => l.scope || (l.task ? svc.resolveTask(l.task).scope.id : null)).filter(Boolean))];
      const instructionScopes = touched.length ? touched : scopes.length === 1 ? [scopes[0].id] : [];
      const projectInstructions = instructionScopes.map((id) => ({ scope: id, files: safeInstructions(svc, id) })).filter((x) => x.files.length);
      for (const id of instructionScopes) svc.syncCommitRules(id); // a scope of an older version gets its pre-commit hook here
      // asked with a path inside a task worktree: that task's agent has the rules now (not for the workspace folders: a
      // VS Code window holds every active worktree)
      if (a.path) for (const l of locations) if (l.task) svc.markRulesShown(l.task);
      // examples for the path asked about: the task it is in, or the scope folder / file
      const at = a.path ? locations[0] : null;
      const ex = at && at.task ? await examplesField(svc, { task: at.task, files: at.rel ? [at.rel] : null })
        : at && at.scope ? await examplesField(svc, { scope: at.scope, files: [at.rel || ''] }) : {};
      return {
        ok: true, git: envInfo.git.version, svn: envInfo.svn.version, locations, scopes, tasks, locks,
        rules: svc.listRules().map((r) => r.text),
        projectInstructions,
        ...ex,
        mustFollow: MUST_FOLLOW,
        ...workflowField(ctx, true),
        hint: scopes.length === 0
          ? 'No scope yet: ask the user which SVN folder to manage, then call svnwt_scope_init.'
          : 'Create a task with svnwt_task_create (or reuse an active one) and edit only inside its workPath.',
      };
    },
  },
  {
    name: 'svnwt_scope_init',
    description: 'Register a folder inside an SVN working copy as an svnwt scope (creates a git mirror of its pristine SVN state). Use the smallest folder that contains the code (and build files) for the work. Idempotent.',
    inputSchema: {
      type: 'object', required: ['path'], properties: {
        path: str('Absolute path of the SVN working copy folder to manage.'),
        name: str('Optional short scope name.'),
        linkOutside: bool('Mirror the working copy layout and link (junction) sibling folders outside the scope into each worktree, so relative references like ../common keep building. Default false.'),
      },
    },
    handler: (svc, a) => svc.initScope(a.path, { name: a.name, linkOutside: a.linkOutside }),
  },
  {
    name: 'svnwt_scope_refresh',
    description: 'Re-snapshot the SVN pristine state of a scope into the git base branch (after the user ran svn update / committed). svnUpdate=true runs "svn update" first — only when the user asked for it.',
    inputSchema: { type: 'object', properties: { scope: str('Scope id or path.'), svnUpdate: bool('Run svn update before snapshot. Only with user consent.') } },
    handler: (svc, a) => svc.refreshScope(a.scope, { svnUpdate: !!a.svnUpdate }),
  },
  {
    name: 'svnwt_task_create',
    description: 'Create an isolated task: a git branch + worktree from the latest SVN base. Returns workPath — do ALL edits there (and builds / tests, when the user asks for them), never in the SVN working copy.',
    inputSchema: {
      type: 'object', required: ['title'], properties: {
        scope: str('Scope id or any path inside the scope. Optional when only one scope exists.'),
        title: str('Short task title (becomes branch/changelist name).'),
        description: str('What the task should achieve (used for review and the SVN commit message).'),
      },
    },
    async handler(svc, a, ctx) {
      const t = await svc.createTask(a.scope, { title: a.title, description: a.description, client: (ctx && ctx.client) || null });
      rulesGiven(svc, t);
      return {
        ...t,
        rules: svc.listRules().map((r) => r.text),
        projectInstructions: safeInstructions(svc, t.scopeId),
        ...(await examplesField(svc, { scope: t.scopeId, files: [] })),
        ...outsideFiles(svc, t.scopeId),
        mustFollow: MUST_FOLLOW,
        ...workflowField(ctx, false),
        next: ctx && ctx.client === vsTools.CLIENT
          ? `The task's files are under ${t.workPath}. Visual Studio edits only the open solution: unless that folder is what is open now, call svnwt_task_open and tell the user to continue in the new window (see workflow V1). There: edit following every rule and project instruction above, commit with svnwt_task_commit, when done svnwt_task_changelist. Build, test or review only when the user asks.`
          : `Edit files only under ${t.workPath}, following every rule and project instruction above. Commit with svnwt_task_commit. When done: svnwt_task_changelist. Build, test or review only when the user asks.`,
      };
    },
  },
  {
    name: 'svnwt_task_list',
    description: 'List svnwt tasks (active, landed = changelist waiting for SVN commit, committed).',
    inputSchema: { type: 'object', properties: { scope: str('Optional scope id or path.'), includeArchived: bool('Include archived tasks.') } },
    handler: (svc, a) => svc.listTasks({ scope: a.scope, includeArchived: !!a.includeArchived })
      .map((t) => ({ id: t.id, scope: t.scopeId, title: t.title, status: t.status, workPath: t.workPath, changelist: t.changelist, createdAt: t.createdAt })),
  },
  {
    name: 'svnwt_task_info',
    description: 'CALL THIS before you continue work on an existing task (a follow-up request, a request that names a task or its worktree, a new chat): the result starts with the user\'s lasting `rules` and the `projectInstructions` you must follow in the task. Then the task state: commits, changed files with line stats, uncommitted files, whether the SVN base moved, reviews, and the SVN commit command when landed.',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK } },
    async handler(svc, a, ctx) {
      const info = await svc.taskInfo(a.task);
      const out = info.worktree ? Object.assign({}, info, { worktree: Object.assign({}, info.worktree, summarizeDirty(info.worktree.dirty)) }) : info;
      // nothing is edited in a committed / archived task
      if (!info.task || info.task.status === 'committed' || info.task.status === 'archived') return out;
      rulesGiven(svc, info.task);
      return { mustFollow: MUST_FOLLOW, rules: svc.listRules().map((r) => r.text), projectInstructions: safeInstructions(svc, info.task.scopeId), ...outsideFiles(svc, info.task.scopeId), ...workflowField(ctx, false), ...out };
    },
  },
  {
    name: 'svnwt_task_rename',
    description: 'Rename a task (its title in the SVN Worktree view and the default SVN commit message). Id, branch and worktree path stay.',
    inputSchema: { type: 'object', required: ['task', 'title'], properties: { task: TASK, title: str('New task name') } },
    handler: (svc, a) => { const r = svc.renameTask(a.task, a.title); return { task: r.task.id, title: r.task.title, old: r.old, changelist: r.changelist }; },
  },
  {
    name: 'svnwt_task_commit',
    description: 'Stage all changes in the task worktree (git add -A) and commit them on the task branch. The result\'s `check` lists the user\'s rules and the project instruction files for the changed files: compare the commit with them and fix what breaks one. When you were not given the task\'s rules yet (no svnwt_task_create / svnwt_task_info for it), the first call does not commit: it returns them (needs="rules"); fix the change and call again.',
    inputSchema: { type: 'object', required: ['task', 'message'], properties: { task: TASK, message: str('Commit message (first line = summary).') } },
    async handler(svc, a, ctx) {
      const first = rulesBeforeFirstCommit(svc, a.task, ctx);
      if (first) return first;
      const r = await svc.commitTask(a.task, a.message);
      if (!r.committed) return r;
      const c = await toCheck(svc, a.task);
      return c.rules.length || c.instructions.length ? { ...r, check: { ...c, todo: CHECK_TODO } } : r;
    },
  },
  {
    name: 'svnwt_task_diff',
    description: 'Unified diff of the task against its SVN base (what will become the SVN changelist).',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK, file: str('Limit to one file (path relative to the scope).'), stat: bool('Only diffstat.'),
        uncommitted: bool('Diff the worktree (including uncommitted edits) instead of the committed branch.'),
        maxChars: { type: 'number', description: 'Truncate output (default 60000).' },
      },
    },
    handler: (svc, a) => svc.diffTask(a.task, { file: a.file, stat: !!a.stat, uncommitted: !!a.uncommitted, maxChars: a.maxChars || 60000 }),
  },
  {
    name: 'svnwt_task_sync',
    description: 'Bring the task up to date with the latest SVN state: snapshot SVN, then rebase (default) or merge the task branch. On conflicts fix files in the worktree and call again with cont=true (or abort=true).',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK, strategy: { type: 'string', enum: ['rebase', 'merge'] },
        svnUpdate: bool('Run svn update before snapshot (only with user consent).'),
        cont: bool('Continue after resolving conflicts.'), abort: bool('Abort an in-progress sync.'),
      },
    },
    handler: (svc, a) => svc.syncTask(a.task, { strategy: a.strategy || 'rebase', svnUpdate: !!a.svnUpdate, cont: !!a.cont, abort: !!a.abort }),
  },
  {
    name: 'svnwt_rule_add',
    description: 'Save a lasting rule from the user\'s feedback on your work or a review, on any task, without asking first. Every point that is not spec (spec = what this task must do: features, screens, fields, texts, values) is a rule: implementation direction (FK or not, transactions, layers, libraries), code writing, linting / formatting, conventions, testing, how you work. When unsure, save it. One point per call, as "<언제> 는 <어떻게> 한다 (<이유>)" (condition = file kind / layer / situation / project; omit only when it applies everywhere). One rule per point: when an existing rule (`rules` of svnwt_status / svnwt_task_info) covers the same situation and subject, even in other words, pass it in `replaces` and send the one sentence it becomes; several old rules on the point all go in `replaces` and become one. When a rule looks close, the call saves nothing and returns `similar`: call again with `replaces` (same point) or `distinct`=true (a different point). Then tell the user what you saved or changed. Rules apply to every later task; the user deletes unwanted ones in the SVN Worktree sidebar. Use this instead of writing instruction files (.github/*.md, AGENTS.md) inside a worktree: those would be committed to SVN with the task.',
    inputSchema: {
      type: 'object', required: ['text'], properties: {
        text: str('The rule, one sentence in the user\'s language: "<언제> 는 <어떻게> 한다 (<이유>)".'), why: str('Optional: what the user said that led to it.'),
        task: str('Task the feedback was given on (id or number).'),
        replaces: { type: 'array', items: { type: 'string' }, description: 'Existing rules (their text as listed, or id) on the same point: the first gets `text`, the others are removed.' },
        distinct: bool('true = a different point from every rule in `similar` of the last call: save it as a new rule.'),
      },
    },
    handler: (svc, a) => {
      const r = svc.addRule(a.text, { why: a.why, task: a.task, by: 'copilot', replaces: a.replaces, distinct: !!a.distinct });
      if (r.similar) {
        return { ...r, saved: false, next: 'NOT saved yet: these rules look close. Same situation and subject → call svnwt_rule_add again with replaces = [their text] and one sentence that keeps what still holds. Different point → call again with distinct=true.' };
      }
      return r;
    },
  },
  {
    name: 'svnwt_rule_list',
    description: 'List the lasting rules the user gave (also returned by svnwt_status / svnwt_task_create / svnwt_task_info). Follow them in every task.',
    inputSchema: { type: 'object', properties: {} },
    handler: (svc) => ({ rules: svc.listRules() }),
  },
  {
    name: 'svnwt_task_changelist',
    description: 'Finish a task: marks it ready for review (ready=true) and lists the files it changes. Check the task diff against the user\'s rules and the project instructions first and pass rulesChecked=true. The SVN working copy is NOT touched: at commit time the human presses "커밋 준비", which puts only this task on the working copy as changelist "svnwt-<id>". Does NOT commit.',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK, dryRun: bool('Only report what would happen.'), autoCommit: bool('Commit uncommitted worktree changes first.'),
        force: bool('Skip conflicting files instead of stopping.'),
        rulesChecked: bool('true = you compared the whole task diff with every user rule and every project instruction that applies to the changed files, and fixed what broke one. While the user has rules or the project has instructions, the task is not marked ready without it: the first answer lists what to check.'),
      },
    },
    async handler(svc, a) {
      const c = await toCheck(svc, a.task);
      const has = c.rules.length || c.instructions.length;
      if (has && !a.dryRun && !a.rulesChecked) {
        return {
          ok: false, ready: false, needs: 'rulesChecked', ...c,
          message: `NOT marked ready yet. ${CHECK_TODO} Go through the whole task diff (svnwt_task_diff), then call svnwt_task_changelist again with rulesChecked=true.`,
        };
      }
      const r = await svc.requestChangelist(a.task, { dryRun: !!a.dryRun, autoCommit: !!a.autoCommit, force: !!a.force });
      return has && a.dryRun ? { ...r, beforeReady: { ...c, todo: `${CHECK_TODO} Then call svnwt_task_changelist with rulesChecked=true.` } } : r;
    },
  },
  {
    name: 'svnwt_task_unland',
    description: 'Take a landed task back out of the SVN working copy (reverse of svnwt_task_changelist). Other local edits are kept. Only on user request.',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK } },
    handler: (svc, a) => svc.unlandTask(a.task),
  },
  {
    name: 'svnwt_task_review_get',
    description: 'Get everything needed to review a task like a pull request (only when the user asks for a review): goal, commits, files, full diff, project instructions, `mustCheck` (the items the review has to go through) and `howToReview`. A review looks for problems in the code (read the changed files and their callers in the worktree) and checks every mustCheck item; it does not describe the change. `userReview.heldForAnotherLook` (when present) lists files the user set aside to look at again, with their notes and `lines` (the blocks held, task side): review those closely and answer each note in a comment on that file. Then call svnwt_task_review_submit.',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK, maxChars: { type: 'number', description: 'Diff truncation (default 80000).' } } },
    async handler(svc, a) {
      const { info, instructions, items } = await reviewItems(svc, a.task);
      const d = await svc.diffTask(a.task, { maxChars: a.maxChars || 80000 });
      const unc = summarizeDirty(info.worktree.dirty);
      const reviews = svc.listReviews(a.task);
      // a run is about the task as it is now while its content is the same (the commit does not tell: a test on the
      // local site sees uncommitted edits)
      let state = null;
      try { state = info.task.status === 'archived' ? null : await localTest.stateOf(svc, svc.resolveScope(info.task.scopeId), info.task); } catch (_) { /* by commit */ }
      return {
        task: { id: info.task.id, title: info.task.title, description: info.task.description, workPath: info.task.workPath, status: info.task.status },
        ...outsideFiles(svc, info.task.scopeId),
        svnBase: info.scope, baseIsLatest: info.baseIsLatest, commits: info.commits, files: info.files,
        uncommitted: unc.dirty, uncommittedCount: unc.dirtyCount, ...(unc.dirtyMore ? { uncommittedMore: unc.dirtyMore } : {}),
        // the last 3 in full: every review round adds one, and each result stays in the chat
        previousReviews: reviews.slice(-3), ...(reviews.length > 3 ? { olderReviews: reviews.length - 3 } : {}),
        // the last 3 runs, 10 screenshots each (all of them grew with every test round)
        testRuns: svc.listArtifacts(a.task).slice(-3).map((r) => ({ id: r.id, at: r.at, title: r.title, status: r.status, failedTests: r.failedTests, stale: localTest.isStale(r, { tip: info.tip, state }), ...(r.on ? { testedOn: r.on } : {}), ...(r.url ? { url: r.url } : {}), ...(r.with ? { withTasks: r.with.map((x) => `#${x.no}`) } : {}), ...(r.missing ? { notOnWorkingCopy: r.missing } : {}), ...(r.summary ? { summary: r.summary } : {}), files: r.items.slice(0, 10).map((x) => ({ caption: x.caption, path: x.file })), ...(r.items.length > 10 ? { moreFiles: r.items.length - 10 } : {}) })),
        diff: d.diff, truncated: d.truncated,
        // the instruction texts (mustCheck I… names their files); text null = open the file
        projectInstructions: instructions,
        // earlier corrections in the same files: the same mistake again is a problem to report
        ...(await examplesField(svc, { task: a.task, files: info.files.map((f) => f.path) })),
        // files the user held for another look (with why): look at those closely and answer the notes in comments
        ...(await userMarks(svc, a.task, info.files)),
        mustCheck: items,
        howToReview: REVIEW_STEPS,
      };
    },
  },
  {
    name: 'svnwt_task_review_submit',
    description: 'Record a review (shown in the SVN Worktree review panel), after checking the code. `checks` needs one entry per `mustCheck` ref of svnwt_task_review_get, each with a note; a review that misses one is refused. `comments` = the problems found. `summary` = the findings, not a description of the change. approve is refused when there is a violation or a blocker / major comment.',
    inputSchema: {
      type: 'object', required: ['task', 'verdict', 'summary', 'checks'], properties: {
        task: TASK,
        verdict: { type: 'string', enum: ['approve', 'request_changes', 'comment'] },
        summary: str('The problems found and how sure you are (markdown). Not a description of what the change does.'),
        checks: {
          type: 'array', description: 'One entry per mustCheck ref (R… rules, I… project instructions, C… checklist).',
          items: {
            type: 'object', required: ['ref', 'result', 'note'], properties: {
              ref: str('mustCheck ref, e.g. "R1", "I2", "C3".'),
              result: { type: 'string', enum: ['ok', 'violation', 'not_applicable'] },
              note: str('violation: where (file:line) and what the rule / instruction says. ok: what you checked. not_applicable: why.'),
            },
          },
        },
        comments: {
          type: 'array', items: {
            type: 'object', required: ['file', 'body'], properties: {
              file: str('Path relative to scope.'), line: { type: 'number' },
              severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'info'] }, body: str('What goes wrong (when, with which input) and how to fix it (markdown).'),
            },
          },
        },
      },
    },
    async handler(svc, a) {
      const { items } = await reviewItems(svc, a.task);
      const problems = reviewProblems(items, a);
      if (problems.length) throw new Error(`Review not recorded. ${problems.join(' ')} Check those items against the code (svnwt_task_review_get: mustCheck, howToReview) and submit again.`);
      const byRef = new Map(items.map((it) => [it.ref, it]));
      const checks = a.checks.map((c) => {
        const ref = String(c.ref).trim().toUpperCase();
        const it = byRef.get(ref);
        return { ref, kind: it ? it.kind : 'other', item: it ? it.text : '', result: c.result, note: c.note };
      });
      return svc.submitReview(a.task, { verdict: a.verdict, summary: a.summary, comments: a.comments || [], checks, reviewer: 'copilot' });
    },
  },
  {
    name: 'svnwt_task_attach_screenshots',
    description: 'After testing a task (on the local site with browser tools or a script, or with Playwright etc. inside the worktree), attach the screenshots / videos so the human sees the run on the task\'s review. Local site: pass on="local", url, status, summary, and the screenshot files in `paths` (absolute paths; without paths the images in the task\'s test folder are taken: `localTest.testDir` of svnwt_live_state). Worktree: without paths it collects test-results/ (and playwright-report/) there and reads the pass / fail status. The run keeps what was tested (the task\'s content, the other tasks on the working copy), so the review can tell when the task changed afterwards. Do not save screenshots inside the worktree: a new file there goes into the task. Call it after every meaningful test run.',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK,
        paths: { type: 'array', items: { type: 'string' }, description: 'Optional image/video files or folders (absolute or relative to workPath).' },
        dir: str('Optional output folder to scan instead of auto-detection (e.g. "web/test-results").'),
        title: str('Short label for this run, e.g. "로그인 화면" or "Playwright: login flow".'),
        status: { type: 'string', enum: ['passed', 'failed'], description: 'The result. Detected only for a Playwright run in the worktree: pass it for a test on the local site.' },
        summary: str('What was tested / result notes (markdown).'),
        on: { type: 'string', enum: ['local', 'worktree'], description: 'Where it was tested: "local" = the local site / app that runs from the SVN working copy, "worktree" = run inside the task worktree.' },
        url: str('on="local": the address of the page tested.'),
      },
    },
    async handler(svc, a) {
      const r = await svc.attachArtifacts(a.task, { paths: a.paths, dir: a.dir, title: a.title, status: a.status, summary: a.summary, on: a.on, url: a.url });
      const notes = [];
      if (r.inWorktree) notes.push(`These files are inside the worktree, so 자동 반영 put them on the working copy as new files of the task: ${r.inWorktree.join(', ')}. Delete them from the worktree unless they belong to the change (they are attached already).`);
      if (r.notOnWorkingCopy) notes.push('Files of the task under notOnWorkingCopy were not on the working copy during the test (svnwt_live_state): the run says so on the review.');
      return notes.length ? { ...r, next: notes.join(' ') } : r;
    },
  },
  {
    name: 'svnwt_local_site_set',
    description: 'Save the address of the local site / app that runs from the SVN working copy of a scope (e.g. "http://localhost/Shop"), once the user told you or you confirmed which one it is. svnwt_live_state returns it as `localTest.site` from then on, so later tests do not ask again. Empty string = forget it. Do not save a guess.',
    inputSchema: { type: 'object', required: ['scope', 'url'], properties: { scope: str('Scope id or any path inside the scope.'), url: str('http:// or https:// address of the site.') } },
    handler: (svc, a) => localTest.setSite(svc, a.scope, a.url),
  },
  {
    name: 'svnwt_live_state',
    description: 'CALL THIS FIRST when asked to check / test a task on the local site or the real local environment (the IIS site / app that runs from the SVN working copy), with `task`. Which tasks are on the SVN working copy now through 자동 반영 (live apply): what changes in a task worktree is copied onto the working copy about a second later, uncommitted edits too, for every active task at once, so the local site shows it and nothing has to be requested, committed or released for a test. With `task` the working copy is first brought up to that task\'s worktree, and `localTest` gives what the test needs: the site\'s address, what changed since the last build, the other tasks on the working copy, the folder for test scripts / screenshots, and how to attach the result. enabled=false: the user turned 자동 반영 off. A file belongs to one task at a time: when two tasks change the same file, the one that had it first keeps it and the other task goes in without that file. live = tasks on the working copy (files = how many of its files are there, waiting = files of it that another task or the user\'s own local change has, revertedByUser = files the user reverted there). With `task`: state "live" (all of it is there), "partial" (notOnWorkingCopy lists the files and who has them: a task number, or "local" = the user\'s own local change), "out" (by "user" = the user took it out, by "solo" = the user has another task alone there: onlyTask). paused = a 로컬 반영 / 커밋 준비 holds the working copy for now. Without `task` it changes nothing.',
    inputSchema: { type: 'object', properties: { scope: str('Optional scope id or path.'), task: { ...TASK, description: `Optional: only the scope of this task, with the task's own place as \`task\`. ${TASK.description}` } } },
    handler: (svc, a) => liveState(svc, a),
  },
  {
    name: 'svnwt_live_apply',
    description: 'Put a task whole on the SVN working copy although files collide: one that is there without some of its files (svnwt_live_state: partial) or one that is out. Use it before testing a task on the local site when the test depends on those files. The files other tasks have there move to this task (those tasks keep their other files there and their worktrees are untouched; they wait for the moved files and are not 커밋 준비됨 until this task is committed, archived or taken out), files the user reverted are put again, a task taken out goes back in. userAsked=true ONLY when the user told you in this conversation to apply / switch to this task; otherwise the user is asked in VS Code (예 / 아니요 / 항상) and the call waits for the answer: state "asking" or "queued" = call it again to keep waiting, "rejected" = the user said no. Files the user changed locally in the working copy are taken for the task too, but for those the user is ALWAYS asked in VS Code (userAsked makes no difference); on yes their version goes to the 보관본 list (`setAside`) and comes back by itself when the task leaves the file. state "off" = 자동 반영 is off. A task with nothing in its way is put in at once. The answer has `localTest` (site address, build state, test folder, how to attach the result). Does not build.',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK,
        userAsked: bool('true only if the user asked for this in the conversation. Default false: the user is asked in VS Code before files are taken from other tasks. The user\'s own local changes are asked about either way.'),
        timeoutSec: { type: 'number', description: 'How long to wait for the user\'s answer (default 60, max 600).' },
      },
    },
    async handler(svc, a) {
      const r = await liveOf(svc).applyFor(a.task, { asked: !!a.userAsked, timeoutSec: a.timeoutSec || 60 });
      const names = (list) => (list || []).map((x) => `#${x.no}${x.files && x.files.length ? ` (${x.files.join(', ')})` : ''}`).join(', ');
      if (r.state === 'live') { try { r.localTest = await localTest.before(svc, a.task); } catch (_) { /* svnwt_live_state gives it */ } }
      const hints = {
        live: () => [
          `On the working copy now${r.tookOut && r.tookOut.length ? ` (files moved over from: ${names(r.tookOut)})` : ''}; later edits in the worktree follow by themselves.`,
          r.tookOut && r.tookOut.length ? 'Tell the user: those tasks wait for the moved files now and are not 커밋 준비됨 until this task is committed, archived or taken out (or the user picks them for the file in the 로컬 반영 screen).' : '',
          r.setAside && r.setAside.length ? `The user agreed in VS Code: their local change of ${r.setAside.join(', ')} was replaced by the task's version; a copy is in the 보관본 list and comes back by itself when the task leaves the file.` : '',
          'To check the task on the local site follow `localTest.how` (not built here: build only when it says so, svnwt_local_build_run).',
        ].filter(Boolean).join(' '),
        off: () => '자동 반영 is off. Only if the user wants it on: svnwt_live_set on=true. To test this task alone on the working copy: svnwt_test_request.',
        paused: () => 'A 로컬 반영 or 커밋 준비 holds the working copy. 자동 반영 goes on by itself when that ends: try again then.',
        unreadable: () => 'The worktree is in the middle of a rebase / merge. Finish it (svnwt_task_sync), then call again.',
        empty: () => 'The task changes nothing yet: there is nothing to put on the working copy.',
        local: () => `Nothing changed: the user changed some of the task's files in the working copy just now (${(r.files || []).join(', ')}); the rest of the task is there. Call svnwt_live_apply again: the user is asked in VS Code about those files.`,
        queued: () => 'No VS Code window has taken the question yet (a window with svnwt must be open). Call svnwt_live_apply again to keep waiting.',
        asking: () => `The user is being asked in VS Code${r.localFiles && r.localFiles.length ? ` (their own local changes of ${r.localFiles.join(', ')} would go to the 보관본 list)` : ''}. Tell them a question is waiting there, and call svnwt_live_apply again to keep waiting.`,
        rejected: () => 'The user said no: nothing changed. Tell them who has the files (other tasks, or their own local changes); do not ask again unless they want it. A test on the local site would not see this task\'s change of those files.',
        failed: () => 'Could not apply (reason). Check svnwt_live_state, and call svnwt_live_apply again when the reason is gone (a local change made while the user was asked: they are asked again with the new list).',
      };
      const hint = hints[r.state] ? hints[r.state]() : null;
      return Object.assign({}, r, hint ? { next: hint } : {});
    },
  },
  {
    name: 'svnwt_live_take_back',
    description: 'Only when the user asks: take a task out of the SVN working copy (자동 반영: 로컬에서 빼기). Its files there go back to the SVN state; a file the user edited in the working copy is copied to the 보관본 list first (stash). The worktree is untouched, and the task stays out until svnwt_live_apply.',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK } },
    async handler(svc, a) {
      const live = liveOf(svc);
      if (!live.enabled()) return { ok: false, state: 'off', next: '자동 반영 is off: no task is on the working copy through it.' };
      const r = await live.takeBack(a.task);
      return { ok: true, task: r.task, stash: r.stash || null, next: r.stash ? 'Taken out. The user had edited some of its files in the working copy: tell them the copies are in the 보관본 list.' : 'Taken out. svnwt_live_apply (userAsked=true) puts it back when the user asks.' };
    },
  },
  {
    name: 'svnwt_live_set',
    description: 'Only when the user asks: turn 자동 반영 on or off (the VS Code setting svnwt.localApply.live; it applies to every project). Off takes every task out of the SVN working copy; on puts the active tasks back within a few seconds. A VS Code window with svnwt makes the change, so one must be open.',
    inputSchema: { type: 'object', required: ['on'], properties: { on: bool('true = on, false = off.'), timeoutSec: { type: 'number', description: 'How long to wait for VS Code (default 30).' } } },
    async handler(svc, a) {
      if (typeof a.on !== 'boolean') throw new Error('on must be true or false.');
      const r = await liveOf(svc).setFor(a.on, { timeoutSec: a.timeoutSec || 30 });
      const next = r.ok ? (r.changed ? `자동 반영 is ${a.on ? 'on' : 'off'} now.` : `자동 반영 was already ${a.on ? 'on' : 'off'}.`)
        : r.state === 'failed' ? 'VS Code could not change the setting (reason).'
          : 'No VS Code window has made the change yet (a window with svnwt must be open). Call svnwt_live_set again to keep waiting, or tell the user to change the setting svnwt.localApply.live.';
      return Object.assign({}, r, { next });
    },
  },
  {
    name: 'svnwt_test_request',
    description: 'Only while 자동 반영 is off (svnwt_live_state: off): ask to test it on the real local environment (the SVN working copy the local IIS site / app runs from, shared DB) with every other local change set aside. While 자동 반영 has the task there this makes no request and answers status "live" with `localTest` (status "partial" / "out": files of it collide or it was taken out, call svnwt_live_apply): test at once, no svnwt_test_wait / svnwt_test_release. Otherwise only one task can be there at a time this way, so requests wait in a queue and the user is asked before yours is applied. svnwt then puts ONLY this task (as of the given commit, default: the newest) on the working copy with every other local change set aside, and runs the scope\'s build command. Commit your work first (svnwt_task_commit). Then call svnwt_test_wait.',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK,
        commit: str('Commit of the task to test (sha). Default: the task\'s newest commit. Uncommitted worktree edits are not included.'),
        note: str('What you will test, shown to the user when asking (e.g. "로그인 화면, 주문 저장").'),
        writes: bool('true if the test writes to the shared DB (creates/updates/deletes data). Use only test accounts / test data and clean up afterwards.'),
      },
    },
    async handler(svc, a) {
      const there = await liveInsteadOfRequest(svc, a.task);
      if (there) return there;
      const it = await svc.testRequest(a.task, { at: a.commit || null, note: a.note || '', writes: !!a.writes, by: 'agent' });
      return Object.assign({}, it, { next: `Call svnwt_test_wait with id "${it.id}". The user may say no.` });
    },
  },
  {
    name: 'svnwt_test_wait',
    description: 'Wait for a test request (from svnwt_test_request). status: queued/asking = still waiting (call again), building = applied and building, applied = the task is on the working copy and built (see build.ok / build.tail): test it now against the local site, then call svnwt_test_release. rejected / failed (reason) / cancelled / done = over. Never edit files in the SVN working copy (svnPath); fix things in the task worktree, commit, and request again.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: str('Request id.'), timeoutSec: { type: 'number', description: 'How long to wait (default 120, max 600).' } } },
    async handler(svc, a) {
      const r = await svc.testWait(a.id, { timeoutSec: a.timeoutSec || 120 });
      const hint = {
        queued: 'Still waiting for the working copy (another test or a commit holds it). Call svnwt_test_wait again.',
        asking: 'The user is being asked. Call svnwt_test_wait again.',
        building: 'Applied, build still running. Call svnwt_test_wait again.',
        applied: r.build && !r.build.ok
          ? (r.build.missing ? 'Applied, but svnwt could not work out how to build (' + r.build.missing + '). Find MSBuild (vswhere) and the .sln, save it with svnwt_local_build_set, build with svnwt_local_build_run, then test.' : 'Applied but the build failed (build.tail, build.logFile). If the build command is wrong fix it with svnwt_local_build_set and svnwt_local_build_run; if the code is wrong fix it in the worktree, commit, svnwt_test_release this request and request again.')
          : `Applied${r.build ? ' and built' : ''}. Test now against the local site (files are in ${r.svnPath}). Attach screenshots with svnwt_task_attach_screenshots, then call svnwt_test_release so the user gets their working copy back.`,
        rejected: 'The user said no. Tell them what you wanted to test; do not ask again unless they want it.',
        failed: 'Could not apply (reason). Usually: rebase the task (svnwt_task_sync) and request again.',
      }[r.status];
      return Object.assign({}, r, hint ? { next: hint } : {});
    },
  },
  {
    name: 'svnwt_test_release',
    description: 'The test is over: svnwt takes the task back out of the working copy and puts the user\'s changes back. Always call it after testing (passed or failed), and also to cancel a request still waiting.',
    inputSchema: {
      type: 'object', required: ['id'], properties: {
        id: str('Request id.'), result: { type: 'string', enum: ['passed', 'failed', 'cancelled'] },
        summary: str('What was tested and the result (shown to the user).'),
      },
    },
    handler: (svc, a) => svc.testRelease(a.id, { result: a.result || null, summary: a.summary || '', by: 'agent' }),
  },
  {
    name: 'svnwt_local_build_set',
    description: 'Save how to build the SVN working copy of a scope after 로컬 반영 (run with cmd.exe in the scope folder), e.g. "\\"C:\\\\Program Files\\\\Microsoft Visual Studio\\\\18\\\\Professional\\\\MSBuild\\\\Current\\\\Bin\\\\MSBuild.exe\\" ..\\\\App.sln -p:Configuration=Debug -m -v:m". Find MSBuild with vswhere and the .sln the user builds in Visual Studio. Empty string = never build; omit command to detect again.',
    inputSchema: { type: 'object', required: ['scope'], properties: { scope: str('Scope id or path.'), command: str('Build command line.') } },
    handler: async (svc, a) => Object.assign(svc.setLocalBuild(a.scope, a.command === undefined ? null : a.command), { detected: a.command === undefined ? await svc.detectLocalBuild(a.scope) : undefined }),
  },
  {
    name: 'svnwt_local_build_run',
    description: 'Only when the user asks to build the SVN working copy, or asks you to check on the local site a task that 자동 반영 has on the working copy (svnwt_live_state: live). Builds the working copy of a scope (NOT a task worktree: it says nothing about a task\'s uncommitted or unapplied changes, so it is no check of your edits) with its saved (or detected) build command and returns ok, exit code, the last output lines and the log file. Can take minutes on the user\'s PC. Does not change source files.',
    inputSchema: { type: 'object', required: ['scope'], properties: { scope: str('Scope id or path.') } },
    handler: (svc, a) => svc.runLocalBuild(a.scope),
  },
  {
    name: 'svnwt_test_queue',
    description: 'Test requests of a scope (or all): what is on the working copy now, who waits, recent results.',
    inputSchema: { type: 'object', properties: { scope: str('Optional scope id or path.') } },
    handler: (svc, a) => {
      const scopes = a.scope ? [svc.resolveScope(a.scope)] : svc.listScopes();
      return { current: scopes.map((s) => svc.testState(s.id)).filter(Boolean), requests: svc.testQueue(a.scope) };
    },
  },
  {
    name: 'svnwt_task_remove',
    description: 'Archive a task after its changelist was committed or when the user abandons it: deletes the worktree folder and the branch; the commits, reviews and agent session stay viewable under "보관된 작업" (svnwt_task_info / svnwt_task_diff still work on it).',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK, force: bool('Remove even if the changelist is not committed yet.'), keepBranch: bool('Keep the git branch.'), keepHistory: { type: 'boolean', description: 'Keep the commits in the archive (default true).' } } },
    handler: (svc, a) => svc.removeTask(a.task, { force: !!a.force, keepBranch: !!a.keepBranch, keepHistory: a.keepHistory !== false }),
  },
  {
    name: 'svnwt_path_map',
    description: 'Translate a path between the SVN working copy and task worktrees (e.g. user mentions D:\\svn\\proj\\src\\a.cpp -> edit <workPath>\\src\\a.cpp).',
    inputSchema: { type: 'object', required: ['path'], properties: { path: str('Absolute path.'), task: str('Optional task id to narrow results.') } },
    handler: (svc, a) => svc.mapPath(path.resolve(a.path), a.task),
  },
  // listed only for a Visual Studio client (`clients`): open a worktree / a task's changes in Visual Studio
  // ...vsTools.TOOLS, // Visual Studio 지원은 일단 뺌 (2026-12-16)
];

const PROMPTS = [
  {
    name: 'start_task',
    description: 'Start an isolated svnwt task for a change request',
    arguments: [{ name: 'request', description: 'What to change', required: true }],
    text: (a) => `Use the svnwt tools for this change request. First call svnwt_status for the relevant path, create (or reuse) a task with svnwt_task_create, then implement the change ONLY inside the task workPath and commit with svnwt_task_commit. Finally produce the SVN changelist with svnwt_task_changelist. Build, test or review only if the request asks for it.\n\nRequest: ${a.request || ''}`,
  },
  {
    name: 'review_task',
    description: 'Review an svnwt task like a pull request',
    arguments: [{ name: 'task', description: 'Task id', required: true }],
    text: (a) => `Review svnwt task "${a.task}" like a GitHub pull request: find the problems in the code, do not describe the change. Do not modify files during the review.\n\n${REVIEW_STEPS}`,
  },
  {
    name: 'finish_task',
    description: 'Finish an svnwt task and prepare the SVN changelist',
    arguments: [{ name: 'task', description: 'Task id', required: true }],
    text: (a) => `Finish svnwt task "${a.task}": make sure everything is committed (svnwt_task_commit), sync with the latest SVN base if it moved (svnwt_task_sync), run svnwt_task_changelist with dryRun=true, check the task diff against the rules and instructions it lists (beforeReady), then run it without dryRun and with rulesChecked=true. Report the changelist name and the svn commit command to the user. Do not run svn commit.`,
  },
];

module.exports = { TOOLS, PROMPTS };
