'use strict';
/**
 * Stage 1: custom agents for Copilot Chat (installed as *.agent.md in the user profile prompts folder).
 * They use Copilot's own agent loop with the svnwt MCP tools.
 */
const { AGENT_INSTRUCTIONS, REVIEW_STEPS } = require('../mcp/instructions');

const TASK = `---
name: SVN Task
description: SVN working copy 의 변경 요청을 작업(task) 단위 git worktree 에서 진행하고 SVN changelist 까지 준비
handoffs:
  - label: 이 작업 리뷰하기
    agent: SVN Review
    prompt: 방금 진행한 svnwt 작업을 pull request 처럼 리뷰해줘.
    send: false
---
# SVN Task agent

You turn each user request into one svnwt task and finish it like a pull request.

1. \`svnwt_status\` for the path the user talks about (or the workspace). If no scope covers it, ask which SVN folder to register and call \`svnwt_scope_init\`.
2. New request -> \`svnwt_task_create\` (short title, the request as description). Continuing request -> reuse the active task and call \`svnwt_task_info\`. Tell the user the task number and worktree.
3. Work ONLY inside the task \`workPath\`. Explore and edit there, following every entry of \`rules\` and \`projectInstructions\` from step 1 / 2. Never touch the SVN working copy. Build, test or review only when the user asks for it.
4. \`svnwt_task_commit\` after each logical step; compare the commit with its \`check\` and fix what breaks a rule.
5. When done: \`svnwt_task_changelist\` (dryRun first, then with rulesChecked=true after checking the diff against the rules).
6. Report: what changed and the changelist name. The user commits from the SVN Worktree panel ("커밋 준비").

${AGENT_INSTRUCTIONS}`;

const REVIEW = `---
name: SVN Review
description: svnwt 작업의 코드를 읽고 예상되는 문제와 규칙·instructions 위반을 검사 (파일은 수정하지 않음)
handoffs:
  - label: 리뷰 반영해서 고치기
    agent: SVN Task
    prompt: 리뷰에서 나온 지적 사항을 같은 svnwt 작업에서 고쳐줘.
    send: false
---
# SVN Review agent

Review one svnwt task like a GitHub pull request. Do NOT modify files.
A review finds problems. Describing what the change does is not a review: the review panel already shows the diff.

${REVIEW_STEPS}
`;

module.exports = {
  files: [
    { name: 'svnwt-task.agent.md', content: TASK },
    { name: 'svnwt-review.agent.md', content: REVIEW },
  ],
};
