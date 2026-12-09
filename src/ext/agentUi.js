'use strict';
/**
 * Wires the svnwt agent into VS Code: background runs, command approval, commands, chat participant
 * (stage 2) and the optional chat session list (stage 3).
 */
const vscode = require('vscode');
const { AgentRunner, pickModel } = require('../agent/runner');
const { registerParticipant, titleFrom } = require('../agent/participant');
const { registerChatSessions } = require('../agent/chatSessions');
const env = require('../core/env');

/**
 * @param {vscode.ExtensionContext} ctx
 * @param {{service:object, log:(m:string)=>void, refreshAll:()=>void, addToWorkspace:(t:object)=>any,
 *          pickTask:(arg:any, filter?:Function)=>Promise<object>, pickScopeFor:()=>Promise<object|null>, openReview:(id:string)=>void}} d
 */
async function setupAgent(ctx, d) {
  const { service, log } = d;
  const cfg = () => vscode.workspace.getConfiguration('svnwt');
  const tools = await env.detect();
  const alwaysAllow = new Set(); // task ids whose commands are auto-approved for this VS Code session

  // Commands waiting for the user's answer: task id -> { task, cmd, done(ok, always) }.
  // The question is a notification, not a modal dialog: a modal one blocked the whole window, so nothing else (another
  // task's review, a diff) could be looked at while one agent waited. The notification hides after a while; the answer
  // can be given any time from the task's row in the tree (svnwt.agent.approve), where the task shows "명령 승인 대기".
  const pendingApprovals = new Map();
  const ANSWERS = ['실행', '이 작업에서 항상 허용', '거부'];
  // The notification is gone after a few seconds: while a command waits, the status bar says so (click = answer).
  const waitingItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  waitingItem.command = 'svnwt.agent.approve';
  waitingItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  ctx.subscriptions.push(waitingItem);
  const showWaiting = () => {
    const list = [...pendingApprovals.values()];
    if (!list.length) { waitingItem.hide(); return; }
    waitingItem.text = `$(bell-dot) svnwt: 명령 승인 대기 ${list.map((p) => '#' + p.task.no).join(', ')}`;
    waitingItem.tooltip = list.map((p) => `#${p.task.no} ${p.task.title}\n${oneLine(p.cmd)}`).join('\n\n') + '\n\n클릭: 실행 / 거부 선택';
    waitingItem.show();
  };
  const oneLine = (cmd) => { const s = String(cmd).replace(/\s+/g, ' ').trim(); return s.length > 160 ? s.slice(0, 158) + '…' : s; };
  const approveCommand = (task, cmd, token) => {
    if (cfg().get('agent.commandApproval') === 'auto' || alwaysAllow.has(task.id)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const entry = { task, cmd };
      entry.done = (ok, always) => {
        if (settled) return;
        settled = true;
        if (pendingApprovals.get(task.id) === entry) pendingApprovals.delete(task.id);
        if (ok && always) alwaysAllow.add(task.id);
        showWaiting();
        resolve(!!ok);
      };
      const prev = pendingApprovals.get(task.id);
      if (prev) prev.done(false);
      pendingApprovals.set(task.id, entry);
      showWaiting();
      // the agent was stopped while the question was open
      if (token && token.onCancellationRequested) token.onCancellationRequested(() => entry.done(false));
      vscode.window.showWarningMessage(`#${task.no} 에이전트가 실행하려는 명령: ${oneLine(cmd)}`, ...ANSWERS)
        .then((a) => { if (a) entry.done(a !== '거부', a === '이 작업에서 항상 허용'); }, () => {}); // closed without an answer: still waiting
    });
  };

  const runner = new AgentRunner(vscode, service, {
    gitExe: tools.git ? tools.git.path : 'git',
    approveCommand,
    newFileEol: cfg().get('agent.newFileEol') === 'lf' ? '\n' : '\r\n',
  });

  // a reload/crash leaves "running" states behind
  for (const t of service.listTasks()) {
    if (t.agent && (t.agent.state === 'running' || t.agent.state === 'waiting')) {
      service.setAgentState(t.id, 'idle', { waitingFor: null });
      service.appendSession(t.id, { role: 'info', text: 'VS Code 가 다시 시작되어 에이전트 실행이 중단됐습니다.' });
    }
  }

  /**
   * `then`: what follows the new task ({ kind: 'agent' | 'chat', prompt }). In a single-folder window adding the
   * worktree folder restarts the extension host; the new host carries on from it (extension.js resumeAfterRestart),
   * and this call does not return.
   */
  const afterCreate = async (t, then) => {
    const mode = cfg().get('addWorktreeToWorkspace');
    if (mode !== 'never') await d.addToWorkspace(t, then);
    d.refreshAll();
  };

  /** Run the agent in the background; progress is visible in the tree and the task's review panel. */
  async function runBackground(taskId, prompt) {
    const t = service.resolveTask(taskId).task;
    let model;
    try {
      model = await pickModel(vscode, cfg().get('agent.model'));
    } catch (e) {
      vscode.window.showErrorMessage(`${e.message}`);
      return;
    }
    d.refreshAll();
    runner.run({ taskId, prompt, model, source: 'background' }).then(async (res) => {
      d.refreshAll();
      const first = (res.text || '').split('\n').map((l) => l.trim()).find(Boolean) || '완료';
      // the review already on screen shows the result: no button that would open what is open
      const shown = d.reviewShowing && d.reviewShowing(taskId);
      const a = await vscode.window.showInformationMessage(`#${t.no} 에이전트 ${res.cancelled ? '중지됨' : '완료'}: ${first.slice(0, 120)}`, ...(shown ? [] : ['리뷰 열기']));
      if (a) d.openReview(taskId);
    }, (e) => {
      d.refreshAll();
      vscode.window.showErrorMessage(`#${t.no} 에이전트 오류: ${e.message}`);
    });
  }

  const reg = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
    try { return await fn(...args); } catch (e) {
      if (e && e.message === '취소됨') return undefined;
      log(`${id}: ${e && e.stack}`);
      vscode.window.showErrorMessage(`${e.message}`);
      return undefined;
    }
  }));

  reg('svnwt.agent.newTask', async (arg) => {
    const scope = arg && arg.scope ? arg.scope : await d.pickScopeFor();
    if (!scope) {
      const a = await vscode.window.showWarningMessage('등록된 scope가 없습니다.', '폴더를 scope로 등록');
      if (a) vscode.commands.executeCommand('svnwt.initScope');
      return;
    }
    // svnwt.reviewAskTarget, as for a request about an existing task: the background agent runs it, or the new task
    // goes into the input of the chat on screen for the user to send. The input box says which.
    const background = !d.asksBackground || d.asksBackground();
    const prompt = await vscode.window.showInputBox({
      title: `새 작업 (${scope.id}): 에이전트에게 맡기기`,
      prompt: `${background ? '백그라운드 에이전트에 보냅니다' : '작업을 만들고 채팅 입력란에 넣습니다'} (svnwt.reviewAskTarget 설정)`,
      placeHolder: '예: 로그인 실패 시 3번까지 재시도하도록 수정하고 테스트 추가', ignoreFocusOut: true,
    });
    if (!prompt) return;
    const t = await service.createTask(scope.id, { title: titleFrom(prompt), description: prompt });
    if (!background) { await d.startTaskInChat(t, prompt); return; }
    await afterCreate(t, { kind: 'agent', prompt });
    d.openReview(t.id);
    await runBackground(t.id, prompt);
  });

  reg('svnwt.agent.instruct', async (arg, text) => {
    const t = await d.pickTask(arg, (x) => x.status === 'active' || x.status === 'landed');
    if (runner.isRunning(t.id)) { vscode.window.showInformationMessage(`#${t.no} 에이전트가 이미 실행 중입니다.`); return; }
    const prompt = text || await vscode.window.showInputBox({ title: `#${t.no} ${t.title}: 에이전트에게 지시`, prompt: '이어서 할 일', ignoreFocusOut: true });
    if (!prompt) return;
    await runBackground(t.id, prompt);
  });

  reg('svnwt.agent.stop', async (arg) => {
    const t = await d.pickTask(arg, (x) => runner.isRunning(x.id));
    if (!runner.stop(t.id)) vscode.window.showInformationMessage(`#${t.no} 에이전트는 실행 중이 아닙니다.`);
  });

  // answer a waiting command from the tree row (the notification may be gone, or another one is in front of it)
  reg('svnwt.agent.approve', async (arg) => {
    const t = await d.pickTask(arg, (x) => pendingApprovals.has(x.id));
    const p = pendingApprovals.get(t.id);
    if (!p) { vscode.window.showInformationMessage(`#${t.no} 승인을 기다리는 명령이 없습니다.`); return; }
    const pick = await vscode.window.showQuickPick([
      { label: '$(play) 실행', description: '이번 한 번', v: ANSWERS[0] },
      { label: '$(check-all) 이 작업에서 항상 허용', description: '창을 닫을 때까지 이 작업은 묻지 않음', v: ANSWERS[1] },
      { label: '$(close) 거부', description: '에이전트가 다른 방법을 찾거나 멈춤', v: ANSWERS[2] },
    ], { title: `#${t.no} ${t.title}: 에이전트 명령 승인`, placeHolder: `${oneLine(p.cmd)}   (실행 위치: ${t.workPath})`, ignoreFocusOut: true });
    if (pick) p.done(pick.v !== ANSWERS[2], pick.v === ANSWERS[1]);
  });

  // the same answer from the review's status box (buttons next to the command): 'allow' | 'always' | 'deny'
  reg('svnwt.agent.answer', async (arg, answer) => {
    const t = await d.pickTask(arg, (x) => pendingApprovals.has(x.id));
    const p = pendingApprovals.get(t.id);
    if (!p) { d.refreshAll(); vscode.window.showInformationMessage(`#${t.no} 승인을 기다리는 명령이 없습니다.`); return; }
    p.done(answer !== 'deny', answer === 'always');
    d.refreshAll();
  });

  reg('svnwt.agent.openChat', async (arg) => {
    const t = await d.pickTask(arg);
    await d.continueInChat(t);
  });

  // stage 2: chat participant
  let chat = null;
  try {
    chat = registerParticipant(ctx, { service, runner, pickScopeFor: d.pickScopeFor, afterCreate });
  } catch (e) { log(`chat participant: ${e.message}`); }

  // stage 3 (opt-in, proposed API): tasks in the Chat sessions list
  try {
    if (cfg().get('agent.chatSessions')) registerChatSessions(ctx, { service, runner, log, participant: chat && chat.participant, handlerFor: chat && chat.handlerFor });
  } catch (e) { log(`chat sessions: ${e.message}`); }

  return { runner, runBackground };
}

module.exports = { setupAgent };
