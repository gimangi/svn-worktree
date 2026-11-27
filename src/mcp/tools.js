'use strict';
const path = require('path');
const { summarizeDirty } = require('../core/service');

const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const TASK = str('Task id (e.g. "7-fix-login" or just the number "7"), changelist name, or any path inside the task worktree.');

const MUST_FOLLOW = 'Follow ALL of `rules` (the user\'s lasting rules) and `projectInstructions` (the project\'s .github/copilot-instructions.md, .github/instructions/*.md, AGENTS.md) in this task. Copilot does not apply those files by itself to worktree files, so read them here (text=null: open the file). appliesTo globs are relative to globsRelativeTo. If an instruction conflicts with the svnwt workflow (where to edit, no svn commands), the svnwt workflow wins; otherwise the instructions win over your own habits.';

/** Project instruction files for a scope; never fails the tool. */
function safeInstructions(svc, scope, files = null) {
  try { return svc.projectInstructions(scope, { files }); } catch (_) { return []; }
}

/**
 * Tool table. handler(service, args, ctx) => result object (serialized as JSON text).
 */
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
      return {
        ok: true, git: envInfo.git.version, svn: envInfo.svn.version, locations, scopes, tasks, locks,
        rules: svc.listRules().map((r) => r.text),
        projectInstructions: instructionScopes.map((id) => ({ scope: id, files: safeInstructions(svc, id) })).filter((x) => x.files.length),
        mustFollow: MUST_FOLLOW,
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
    description: 'Create an isolated task: a git branch + worktree from the latest SVN base. Returns workPath — do ALL edits, builds and tests there, never in the SVN working copy.',
    inputSchema: {
      type: 'object', required: ['title'], properties: {
        scope: str('Scope id or any path inside the scope. Optional when only one scope exists.'),
        title: str('Short task title (becomes branch/changelist name).'),
        description: str('What the task should achieve (used for review and the SVN commit message).'),
      },
    },
    async handler(svc, a) {
      const t = await svc.createTask(a.scope, { title: a.title, description: a.description });
      return {
        ...t,
        rules: svc.listRules().map((r) => r.text),
        projectInstructions: safeInstructions(svc, t.scopeId),
        mustFollow: MUST_FOLLOW,
        next: `Edit files only under ${t.workPath}, following every rule and project instruction above. Commit with svnwt_task_commit. When done: svnwt_task_review_get (check the change against rules / projectInstructions, fix violations) -> svnwt_task_changelist.`,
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
    description: 'Detailed task state: commits, changed files with line stats, uncommitted files, whether the SVN base moved, reviews, and the SVN commit command when landed.',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK } },
    async handler(svc, a) {
      const info = await svc.taskInfo(a.task);
      return info.worktree ? Object.assign({}, info, { worktree: Object.assign({}, info.worktree, summarizeDirty(info.worktree.dirty)) }) : info;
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
    description: 'Stage all changes in the task worktree (git add -A) and commit them on the task branch.',
    inputSchema: { type: 'object', required: ['task', 'message'], properties: { task: TASK, message: str('Commit message (first line = summary).') } },
    handler: (svc, a) => svc.commitTask(a.task, a.message),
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
    description: 'Save a lasting rule the user gave ("앞으로 항상 …", "매번 …", "이런 건 하지 마"). For feedback that only looks general, ask the user "규칙에 추가할까요?" first and call this only after their yes. Rules apply to every later task and the user sees them in the SVN Worktree sidebar. Use this instead of writing instruction files (.github/*.md, AGENTS.md) inside a worktree: those would be committed to SVN with the task.',
    inputSchema: {
      type: 'object', required: ['text'], properties: {
        text: str('The rule, one short sentence in the user\'s language.'), why: str('Optional: what the user said that led to it.'),
        task: str('Task the feedback was given on (id or number).'),
      },
    },
    handler: (svc, a) => svc.addRule(a.text, { why: a.why, task: a.task, by: 'copilot' }),
  },
  {
    name: 'svnwt_rule_list',
    description: 'List the lasting rules the user gave (also returned by svnwt_status). Follow them in every task.',
    inputSchema: { type: 'object', properties: {} },
    handler: (svc) => ({ rules: svc.listRules() }),
  },
  {
    name: 'svnwt_task_changelist',
    description: 'Finish a task: marks it ready for review (ready=true) and lists the files it changes. The SVN working copy is NOT touched: at commit time the human presses "커밋 준비", which puts only this task on the working copy as changelist "svnwt-<id>". Does NOT commit.',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK, dryRun: bool('Only report what would happen.'), autoCommit: bool('Commit uncommitted worktree changes first.'),
        force: bool('Skip conflicting files instead of stopping.'),
      },
    },
    handler: (svc, a) => svc.requestChangelist(a.task, { dryRun: !!a.dryRun, autoCommit: !!a.autoCommit, force: !!a.force }),
  },
  {
    name: 'svnwt_task_unland',
    description: 'Take a landed task back out of the SVN working copy (reverse of svnwt_task_changelist). Other local edits are kept. Only on user request.',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK } },
    handler: (svc, a) => svc.unlandTask(a.task),
  },
  {
    name: 'svnwt_task_review_get',
    description: 'Get everything needed to review a task like a pull request: task goal, commits, file list and full diff. Review for correctness, side effects on other code, missing changes, and coding style; then call svnwt_task_review_submit.',
    inputSchema: { type: 'object', required: ['task'], properties: { task: TASK, maxChars: { type: 'number', description: 'Diff truncation (default 80000).' } } },
    async handler(svc, a) {
      const info = await svc.taskInfo(a.task, { checkSvn: false });
      const d = await svc.diffTask(a.task, { maxChars: a.maxChars || 80000 });
      const unc = summarizeDirty(info.worktree.dirty);
      const reviews = svc.listReviews(a.task);
      return {
        task: { id: info.task.id, title: info.task.title, description: info.task.description, workPath: info.task.workPath, status: info.task.status },
        svnBase: info.scope, baseIsLatest: info.baseIsLatest, commits: info.commits, files: info.files,
        uncommitted: unc.dirty, uncommittedCount: unc.dirtyCount, ...(unc.dirtyMore ? { uncommittedMore: unc.dirtyMore } : {}),
        // the last 3 in full: every review round adds one, and each result stays in the chat
        previousReviews: reviews.slice(-3), ...(reviews.length > 3 ? { olderReviews: reviews.length - 3 } : {}),
        // the last 3 runs, 10 screenshots each (all of them grew with every test round)
        testRuns: svc.listArtifacts(a.task).slice(-3).map((r) => ({ id: r.id, at: r.at, title: r.title, status: r.status, failedTests: r.failedTests, staleCommit: r.commit !== info.tip, files: r.items.slice(0, 10).map((x) => ({ caption: x.caption, path: x.file })), ...(r.items.length > 10 ? { moreFiles: r.items.length - 10 } : {}) })),
        diff: d.diff, truncated: d.truncated,
        rules: svc.listRules().map((r) => r.text),
        projectInstructions: safeInstructions(svc, info.task.scopeId, info.files.map((f) => f.path)),
        checklist: [
          'Every user rule (rules) and every project instruction that applies to the changed files (projectInstructions) is followed. Name each violation; fix it in the worktree (or say why it cannot be) before svnwt_task_changelist.',
          'Does the change do what the task description asks, completely?',
          'Bugs: null/edge cases, error handling, resource leaks, concurrency.',
          'Impact on callers / other modules in the SVN tree (search outside the diff if needed).',
          'Build/test: are project files, headers, resources updated together?',
          'Encoding/line endings preserved (CP949/UTF-8, CRLF) and no unrelated reformatting.',
          'No debug code, secrets, or generated files.',
          'UI changes: are there test screenshots (testRuns) for the current commit? Open the image files to check the screens if needed.',
        ],
      };
    },
  },
  {
    name: 'svnwt_task_review_submit',
    description: 'Record a review result for a task (shown in the SVN Worktree review panel).',
    inputSchema: {
      type: 'object', required: ['task', 'verdict', 'summary'], properties: {
        task: TASK,
        verdict: { type: 'string', enum: ['approve', 'request_changes', 'comment'] },
        summary: str('Overall review summary (markdown).'),
        comments: {
          type: 'array', items: {
            type: 'object', required: ['file', 'body'], properties: {
              file: str('Path relative to scope.'), line: { type: 'number' },
              severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'info'] }, body: str('Comment (markdown).'),
            },
          },
        },
      },
    },
    handler: (svc, a) => svc.submitReview(a.task, { verdict: a.verdict, summary: a.summary, comments: a.comments || [], reviewer: 'copilot' }),
  },
  {
    name: 'svnwt_task_attach_screenshots',
    description: 'After running UI/E2E tests (e.g. Playwright `npx playwright test` in the task worktree), attach the screenshots/videos to the task so the human sees them in the review panel. Without paths it collects test-results/ (and playwright-report/) in the worktree and reads the pass/fail status. Call it after every meaningful test run.',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK,
        paths: { type: 'array', items: { type: 'string' }, description: 'Optional image/video files or folders (absolute or relative to workPath).' },
        dir: str('Optional output folder to scan instead of auto-detection (e.g. "web/test-results").'),
        title: str('Short label for this run, e.g. "Playwright: login flow".'),
        status: { type: 'string', enum: ['passed', 'failed'], description: 'Override the detected status.' },
        summary: str('What was tested / result notes (markdown).'),
      },
    },
    handler: (svc, a) => svc.attachArtifacts(a.task, { paths: a.paths, dir: a.dir, title: a.title, status: a.status, summary: a.summary }),
  },
  {
    name: 'svnwt_test_request',
    description: 'Ask to test a task on the real local environment (the SVN working copy the local IIS site / app runs from, shared DB). Only one task can be there at a time, so requests wait in a queue and the user is asked before yours is applied. svnwt then puts ONLY this task (as of the given commit, default: the newest) on the working copy with every other local change set aside, and runs the scope\'s build command. Commit your work first (svnwt_task_commit). Then call svnwt_test_wait.',
    inputSchema: {
      type: 'object', required: ['task'], properties: {
        task: TASK,
        commit: str('Commit of the task to test (sha). Default: the task\'s newest commit. Uncommitted worktree edits are not included.'),
        note: str('What you will test, shown to the user when asking (e.g. "로그인 화면, 주문 저장").'),
        writes: bool('true if the test writes to the shared DB (creates/updates/deletes data). Use only test accounts / test data and clean up afterwards.'),
      },
    },
    async handler(svc, a) {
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
    handler: (svc, a) => Object.assign(svc.setLocalBuild(a.scope, a.command === undefined ? null : a.command), { detected: a.command === undefined ? svc.detectLocalBuild(a.scope) : undefined }),
  },
  {
    name: 'svnwt_local_build_run',
    description: 'Build the SVN working copy of a scope with its saved (or detected) build command and return ok, exit code, the last output lines and the log file. Does not change source files.',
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
];

const PROMPTS = [
  {
    name: 'start_task',
    description: 'Start an isolated svnwt task for a change request',
    arguments: [{ name: 'request', description: 'What to change', required: true }],
    text: (a) => `Use the svnwt tools for this change request. First call svnwt_status for the relevant path, create (or reuse) a task with svnwt_task_create, then implement the change ONLY inside the task workPath, build/test there, and commit with svnwt_task_commit. Finally review it and produce the SVN changelist with svnwt_task_changelist.\n\nRequest: ${a.request || ''}`,
  },
  {
    name: 'review_task',
    description: 'Review an svnwt task like a pull request',
    arguments: [{ name: 'task', description: 'Task id', required: true }],
    text: (a) => `Review svnwt task "${a.task}" like a GitHub pull request. Call svnwt_task_review_get, read surrounding code in the worktree when needed, then call svnwt_task_review_submit with a verdict, a summary and file/line comments. Do not modify files during the review.`,
  },
  {
    name: 'finish_task',
    description: 'Finish an svnwt task and prepare the SVN changelist',
    arguments: [{ name: 'task', description: 'Task id', required: true }],
    text: (a) => `Finish svnwt task "${a.task}": make sure everything is committed (svnwt_task_commit), sync with the latest SVN base if it moved (svnwt_task_sync), run svnwt_task_changelist with dryRun=true, then without dryRun. Report the changelist name and the svn commit command to the user. Do not run svn commit.`,
  },
];

module.exports = { TOOLS, PROMPTS };
