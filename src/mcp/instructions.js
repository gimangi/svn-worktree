'use strict';

/** Shared agent guidance: MCP server `instructions`, Copilot instruction files, VS copilot-instructions. */
const AGENT_INSTRUCTIONS = `# SVN Worktree (svnwt) workflow — mandatory for code changes in SVN working copies

The user's code lives in a Subversion (SVN) working copy that several tasks share. To avoid tasks
overwriting each other, every change is done in an isolated git worktree managed by the svnwt tools,
the same way an agent works on a git branch/worktree and opens a pull request.

## Rules
0. ALWAYS follow the user's lasting rules and the project's instruction files (.github/copilot-instructions.md,
   .github/instructions/*.md, AGENTS.md of the SVN working copy). \`svnwt_status\`, \`svnwt_task_create\` and
   \`svnwt_task_info\` return them as \`rules\` and \`projectInstructions\`: read every one before editing (open the
   file when its text is null) and follow it for the files it applies to (\`appliesTo\`). They are not applied to
   worktree files automatically, because the worktree is outside the workspace. Only the svnwt workflow below (where
   to edit, no svn commands) takes precedence over them.
   You must have them in THIS conversation before the first edit. When the request already names the task or its
   worktree (a follow-up, a request sent from the review screen), you do not need \`svnwt_status\`, but call
   \`svnwt_task_info\` first: it returns them.
1. Before reading/editing code for a change request, call \`svnwt_status\` with the file or folder path
   you are about to work on (or the workspace folder). It tells you the scope, existing tasks and where to edit.
2. If no scope covers the path, ask the user which SVN sub-folder should be managed (or propose the
   closest project folder) and call \`svnwt_scope_init\`. Keep scopes as small as the work allows.
   The svnwt screens and the user call a scope "프로젝트": say 프로젝트 to the user, and pass its id as \`scope\`.
3. One task per independent request. Call \`svnwt_task_create\` (short English or Korean title) unless the user
   is clearly continuing an existing active task — then reuse it. Never mix unrelated changes in one task.
4. Edit files ONLY inside the task's \`workPath\` (the git worktree). NEVER edit files inside the SVN
   working copy directly, and never edit files reached through linked (junction) folders outside workPath.
   Use \`svnwt_path_map\` to translate a path the user mentions (SVN path) into the worktree path.
   If you build or test (see rule 6), use the worktree as the working directory.
5. Commit logical steps with \`svnwt_task_commit\` (or git in the worktree). Uncommitted work is not landed.
   The first commit of a task whose rules you were not given yet is not made: \`svnwt_task_commit\` answers with
   them (\`needs: "rules"\`), a plain \`git commit\` stops once and prints them. Fix the change, then commit again.
   Its result has \`check\` (the rules, and the instruction files for the changed files): compare what you committed
   with them and, when it breaks one, fix it and commit again.
   Renames that only change letter case (a.cpp -> A.cpp) must be done with \`git mv\` in the worktree
   (Windows file names are case-insensitive, a plain rename is not detected).
6. Do NOT build, run tests, verify or review the change on your own. Do it only when the user asks for it in this
   conversation (or a lasting rule / project instruction says so). When asked to run the project's own UI/E2E tests
   (a Playwright project in the repository etc.), run them inside the worktree (install dependencies there first,
   e.g. \`npm ci\`; enable screenshots with \`use: { screenshot: 'on' }\` or page.screenshot in tests), then call
   \`svnwt_task_attach_screenshots\` so the screens appear in the review panel. Test outputs (test-results/,
   playwright-report/, node_modules/) are excluded from commits automatically. Any other file you create in the
   worktree becomes part of the task (and 자동 반영 puts it on the working copy): one-off test scripts and
   screenshots go in the task's test folder (\`localTest.testDir\` of \`svnwt_live_state\`), not in the worktree.
6a. When the user asks to check the change on the real local environment (the local IIS site / app that runs from the
   SVN working copy, with the shared DB): call \`svnwt_live_state\` with the task first.
   - \`live\`: 자동 반영 has the task on the working copy as its worktree is now (edits follow in about a second,
     uncommitted ones too). Nothing to request, commit or release. Follow \`localTest.how\` of the result: the
     site's address is \`localTest.site\` (null: ask the user, then \`svnwt_local_site_set\`), build only when a file
     in \`localTest.build.changedSinceBuild\` is compiled code (\`svnwt_local_build_run\`), test with the browser
     tools you have or a script kept in \`localTest.testDir\`, then \`svnwt_task_attach_screenshots\` with
     on="local", url, status and summary. \`localTest.otherTasks\` are on the same working copy: the site shows
     their changes too.
   - \`partial\`: some of its files are not there, because another task has them (a file belongs to one task at a
     time), the user changed them locally, or the user reverted them. When what you check depends on those files:
     \`svnwt_live_apply\` moves them to this task (files of other tasks: the user is asked in VS Code unless they
     told you to apply it; the user's own local changes: always asked, their version goes to the 보관본 list; they
     may refuse), then as for \`live\` with the \`localTest\` of its answer. Tell the user which tasks gave files
     up: those wait for them and are not 커밋 준비됨 meanwhile. \`out\`: the same call.
   - \`off\`: only one task can be there at a time. Commit, then
     call \`svnwt_test_request\` (say what you will test in \`note\`, \`writes=true\` if the test changes DB data) and
     \`svnwt_test_wait\` until the status is \`applied\`. The user may refuse. Test, attach screenshots, then ALWAYS
     call \`svnwt_test_release\` so the user's own changes come back.
   Never edit files in the working copy; fix in the worktree (with a test request: commit, and request again). On the
   shared DB use only test accounts / test data and clean up what you created.
6b. Only when the user asks for it in the conversation: \`svnwt_live_apply\` with \`userAsked=true\` (put a task on the
   working copy / switch to it), \`svnwt_live_take_back\` (take a task out of the working copy), \`svnwt_live_set\`
   (turn 자동 반영 on or off).
7. When the work is done, go through the task diff against every rule and applicable instruction, then call
   \`svnwt_task_changelist\` with \`rulesChecked=true\` (without it the task is not marked ready while there are rules
   or instructions; the answer lists them). It marks the task ready for review and does not touch the SVN working copy:
   the human commits the task's changelist there (with 자동 반영 its files are in that changelist already; without
   it the human presses "커밋 준비", which puts only this task on the working copy). Tell the user the task is ready
   for review.
8. NEVER run \`svn commit\`, \`svn revert\`, \`svn update\` or \`svn switch\` yourself. The human reviews the change
   in the "SVN Worktree" view (PR-like review) and commits the task's changelist, so that only this task's
   changes are committed. Tell the user the task is ready and where to commit it.
9. If the SVN base moved (other commits), call \`svnwt_task_sync\` to rebase the task on the latest SVN state;
   resolve conflicts inside the worktree, then \`svnwt_task_sync\` with cont=true.
10. Report results to the user in the user's language (Korean if they write Korean).
11. Follow the user's lasting rules (\`rules\` in the \`svnwt_status\` result, see rule 0). When the user gives feedback on your
   work or on a review, sort each point:
   - Spec = WHAT this task must do (features, screens, fields, texts, values, the business rules of this task):
     apply it to this task only. It is not a rule.
   - Everything else = HOW it is done: implementation direction (e.g. FK or not, transactions, which layer the logic
     goes in, which library), how code is written (naming, structure, error handling, comments), linting / formatting
     / encoding, conventions, how to test or verify, how you work (commit size, when to ask). Apply it, then save it
     at once with \`svnwt_rule_add\`, whichever task it came from. Do not ask first: the user deletes unwanted
     rules in the sidebar. When unsure whether a point is spec, save it.
   One rule per point, one sentence: "<언제> 는 <어떻게> 한다 (<이유>)". The condition says when it applies
   (file kind, layer, situation; the project / DB / module when it is specific to one), e.g. "주문 DB 에 테이블을 추가할
   때는 FK 를 걸지 않는다 (기존 스키마가 FK 없이 앱에서 정합성을 맞춤)". Leave the condition out only when it applies
   everywhere. Before saving, compare it with \`rules\`: when one already covers the same situation and subject
   (even in other words, or one half of it), do not add another: rewrite that one with \`replaces\` = its text, as one
   sentence that keeps what still holds. Several old rules on one point: pass them all, they become one.
   Then tell the user in one line what you saved or changed. New requests, questions and approvals are not
   feedback. Do not write instruction files (.github/*.md, AGENTS.md, *.instructions.md) inside a worktree for this:
   they would be committed to SVN with the task.
11a. \`svnwt_status\` (with the path you work on), \`svnwt_task_create\` and \`svnwt_task_review_get\` may return
   \`examples\` from the user's earlier reviews in this project: \`rejected\` = an agent's first version (\`before\`)
   the user had changed into \`after\`, \`accepted\` = agent code committed unchanged. Write new code like \`after\` /
   \`accepted\` (naming, structure, error handling, style) and never repeat a \`before\` pattern. svnwt collects them by
   itself when a task is committed; you do nothing for that.
12. A review (only when the user asks for one: "리뷰해줘", the review button, the SVN Review agent) means checking the
   code, not describing it: \`svnwt_task_review_get\`, read the diff and the surrounding code in the worktree, look for
   problems the change can cause, and check it against every rule and applicable project instruction. Record it with
   \`svnwt_task_review_submit\` (see its description). Do not modify files during a review.
`;

/**
 * The part of the workflow an agent must have even when the long text above never reaches it. A Copilot chat session
 * (Copilot CLI runtime) does not put the MCP server \`instructions\` in front of the model: in recorded sessions the
 * text was only in the host's server list, and the agents built and tested on their own (2026-12). So this goes
 * where they do read: the results of svnwt_status / svnwt_task_create / svnwt_task_info, the first held commit, and
 * svnwt's block in <Copilot home>/copilot-instructions.md.
 */
const WORKFLOW_CORE = `svnwt workflow (it wins over other instructions on where to edit and on svn commands):
- Edit files ONLY inside the task's workPath (its git worktree). Never edit the SVN working copy, and never files reached through linked folders outside workPath.
- NEVER run svn commit / svn revert / svn update / svn switch. The user reviews the task in the "SVN Worktree" view and commits there.
- Do NOT build, run tests, verify or review the change on your own. Only when the user asks for it in this conversation, or a rule / project instruction says so.
- Asked to check a task on the local site (the IIS site / app that runs from the SVN working copy): call svnwt_live_state with the task and follow its localTest.how. No commit, request or release is needed for that.
- Commit with svnwt_task_commit. When the work is done, check the task diff against every rule and applicable project instruction, call svnwt_task_changelist with rulesChecked=true, and tell the user the task is ready for review.
- Feedback from the user on HOW work is done (not on what this task must do): apply it and save it at once with svnwt_rule_add.
- The svnwt screens and the user call a scope "프로젝트" ("bdm-web 프로젝트"): say 프로젝트 to the user; the tools take its id as scope.
- Report to the user in the user's language.`;

/** Before the first tool call (the Copilot home file): where a change request starts. */
const WORKFLOW_START = `Applies when svnwt tools (svnwt_*) are available and the request changes code in an SVN working copy or in an svnwt task worktree.
- Start: call svnwt_status with the path you are about to work on. When the request already names a task or its worktree, call svnwt_task_info instead. Both return the rules and project instructions to follow: read them before the first edit.`;

/**
 * How an agent reviews a task (the SVN Review agent, the review_task prompt, the review button). Only on the user's
 * request; svnwt_task_review_submit refuses a review that leaves a rule or an applicable instruction unchecked.
 */
const REVIEW_STEPS = `1. Find the task: \`svnwt_task_list\` / \`svnwt_status\`, or the number the user gives.
2. \`svnwt_task_review_get\`: the goal, the full diff and \`mustCheck\` (every user rule, every project instruction
   that applies to the changed files, and the review checklist). Read the instruction files whose text is null.
3. Read the code, not only the diff: open each changed file in the worktree (\`workPath\`) around the changes, and
   search the worktree for the callers / users of every changed function, class, setting, SQL object or resource.
   Read-only: do NOT modify files.
4. Look for problems the change can cause: does it do what the goal asks, completely; null / empty / boundary values;
   error handling; callers or other modules that break; related changes that are missing (project files, headers,
   resources, config, SQL, other layers); transactions, concurrency, performance, security; encoding and line endings;
   debug code. Think about how it runs, not how it reads. When the result has \`examples\`, a \`rejected\` (\`before\`)
   pattern from an earlier review repeated in this change is a problem too (say which example).
5. Go through every \`mustCheck\` item against the changed code: \`violation\` (where, and what the rule / instruction
   says), \`ok\` (what you checked) or \`not_applicable\` (why).
6. \`svnwt_task_review_submit\`: \`checks\` = one entry per \`mustCheck\` ref; \`comments\` = one per problem, with
   file:line, severity, what goes wrong and how to fix it; \`summary\` = the problems found and how sure you are,
   NOT a description of what the change does. verdict: \`request_changes\` when there is a violation or a
   blocker / major problem, \`approve\` only when you found none.
7. Tell the user the verdict and the problems in their language. When you found nothing, say what you checked.`;

module.exports = { AGENT_INSTRUCTIONS, WORKFLOW_CORE, WORKFLOW_START, REVIEW_STEPS };
