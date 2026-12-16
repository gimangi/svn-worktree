'use strict';
/**
 * 로컬 반영 (the screen of 자동 반영, src/core/live.js): what is on the SVN working copy now. One row per file, one
 * column per task and one for the user's own local changes; the cell says who has the file there. A file two tasks
 * change is picked here (a click on the waiting cell), a task can be alone on the working copy, taken out or put back.
 *
 * Many tasks or files: the table scrolls inside its frame, the file names and the task headers stay in place, the
 * columns get narrow from six tasks on, and *충돌 n* shows the contested files alone.
 *
 * One scope at a time: the scope of the task, scope row or notice it was opened from, named in the tab title. Every
 * scope at once is its own command (svnwt.liveBoardAll): the scopes that have something on the working copy, each
 * under its name (the scope's id, as in the task list; not the folder of its working copy).
 *
 * A webview panel (an editor tab), so it is there in the Agents window too, which has no views and no status bar.
 * Cheap: what it shows comes from live.json and the task files (no process); it is sent only when it changed.
 */
const ICONS = {
  check: '<path d="M3.5 8.5l3 3 6-7"/>',
  clock: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/>',
  pencil: '<path d="M3 13l.6-2.8 7.3-7.3 2.2 2.2-7.3 7.3L3 13z"/>',
  minus: '<path d="M4 8h8"/>',
  undo: '<path d="M5 3.5L2.5 6 5 8.5"/><path d="M2.5 6H9a3.5 3.5 0 010 7H6"/>',
  solo: '<circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="1.8" fill="currentColor" stroke="none"/>',
  all: '<path d="M1.5 8.5l3 3 5.5-6.5"/><path d="M8.2 11.2l.6.6 5.7-6.8"/>',
  out: '<path d="M4 4l8 8M12 4l-8 8"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  warning: '<path d="M8 2.5l6 10.5H2L8 2.5z"/><path d="M8 6.8v2.8M8 11.4v.1"/>',
  person: '<circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.5-2.8 2.4-4 5-4s4.5 1.2 5 4"/>',
  archive: '<path d="M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9h3"/>',
  build: '<path d="M9.6 2.5a3.2 3.2 0 00-3 4.4L2.5 11 5 13.5l4.1-4.1a3.2 3.2 0 004.3-3.7l-2 2-1.8-.5-.5-1.8 2-2a3.2 3.2 0 00-1.5-.9z"/>',
  power: '<path d="M8 2.5v5"/><path d="M4.6 4.6a5 5 0 106.8 0"/>',
  spin: '<path d="M8 2.5A5.5 5.5 0 1013.5 8"/>',
  rebase: '<path d="M13 8a5 5 0 01-9 3M3 8a5 5 0 019-3"/><path d="M12.5 2.5V5H10M3.5 13.5V11H6"/>',
};

const CSS = `
  :root { --line: var(--vscode-panel-border, var(--vscode-widget-border, rgba(128,128,128,.35))); --muted: var(--vscode-descriptionForeground); --warn: var(--vscode-editorWarning-foreground, #cca700); }
  body { padding: 16px 20px 28px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
  body.busy { cursor: progress; }
  body.busy button { pointer-events: none; opacity: .6; }
  h2 { font-size: 1.05em; font-weight: 600; margin: 22px 0 8px; }
  h2 button { background: none; border: 0; padding: 0; font-weight: inherit; }
  h2 button:hover { text-decoration: underline; }
  .bar { display: flex; justify-content: flex-end; margin-bottom: -14px; }
  .ic { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; flex: none; }
  .spin { animation: spin 1.2s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .top { display: flex; flex-wrap: wrap; gap: 10px; align-items: stretch; margin-bottom: 12px; }
  .tile { border: 1px solid var(--line); border-radius: 6px; padding: 8px 14px; min-width: 104px; }
  .tile b { display: block; font-size: 1.7em; font-weight: 600; line-height: 1.2; }
  .tile span { color: var(--muted); font-size: .92em; }
  .tile.warn b { color: var(--warn); }
  .grow { flex: 1; }
  .acts { display: flex; gap: 8px; align-items: center; }
  button { font: inherit; color: inherit; cursor: pointer; }
  .btn { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 4px; border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); white-space: nowrap; }
  .btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .btn.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .btn.primary:hover { background: var(--vscode-button-hoverBackground); }
  .banner { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-radius: 6px; margin-bottom: 12px; border: 1px solid var(--line); background: var(--vscode-editorWidget-background, transparent); }
  .banner .grow { min-width: 0; }
  .banner.warn { border-color: var(--warn); }
  .wrap { display: inline-block; max-width: 100%; max-height: max(260px, calc(100vh - 210px)); overflow: auto; border: 1px solid var(--line); border-radius: 6px; vertical-align: top; }
  table { border-collapse: separate; border-spacing: 0; }
  th, td { border-bottom: 1px solid var(--line); padding: 6px 10px; text-align: center; vertical-align: middle; background-color: var(--vscode-editor-background); }
  tr:last-child td { border-bottom: 0; }
  th { font-weight: 400; vertical-align: top; padding: 10px; min-width: 132px; background-color: var(--vscode-editorWidget-background, var(--vscode-editor-background)); position: sticky; top: 0; z-index: 2; }
  th.file, td.file { text-align: left; min-width: 300px; padding-right: 28px; position: sticky; left: 0; z-index: 1; box-shadow: inset -1px 0 0 var(--line); }
  th.file { vertical-align: bottom; color: var(--muted); z-index: 3; }
  table.compact th { min-width: 84px; padding: 8px 6px; }
  table.compact .th-name { max-width: 96px; }
  table.compact th.file, table.compact td.file { min-width: 240px; }
  .filter { display: inline-flex; gap: 4px; margin-left: 10px; }
  .chip { padding: 0 8px; border-radius: 10px; border: 1px solid var(--line); background: none; color: var(--muted); font-size: .92em; }
  .chip.on { color: var(--vscode-foreground); border-color: var(--vscode-focusBorder); }
  .chip.warn.on { color: var(--warn); border-color: var(--warn); }
  th.dim { opacity: .55; }
  th.focus { box-shadow: inset 0 2px 0 var(--c); }
  .th-name { display: inline-flex; align-items: center; gap: 6px; max-width: 190px; background: none; border: 0; padding: 0; font-weight: 600; }
  .th-name:hover .tt { text-decoration: underline; }
  .th-name .tt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sw { width: 10px; height: 10px; border-radius: 50%; background: var(--c); flex: none; }
  .pill { display: inline-block; margin: 6px 0; padding: 1px 8px; border-radius: 10px; font-size: .88em; white-space: nowrap; color: var(--c); border: 1px solid var(--c); }
  .pill.on { background: var(--c); color: var(--vscode-editor-background); }
  .pill.off { color: var(--muted); border-color: var(--line); }
  .th-acts { display: flex; justify-content: center; gap: 4px; }
  .ib { display: inline-flex; padding: 4px; border-radius: 4px; background: none; border: 1px solid transparent; color: var(--muted); }
  .ib:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.2)); }
  .ib.on { color: var(--c); border-color: var(--c); }
  tr.contested td { background-image: linear-gradient(color-mix(in srgb, var(--warn) 9%, transparent), color-mix(in srgb, var(--warn) 9%, transparent)); }
  tbody tr:hover td { background-image: linear-gradient(var(--vscode-list-hoverBackground), var(--vscode-list-hoverBackground)); }
  tr.contested td.file { box-shadow: inset 3px 0 0 var(--warn), inset -1px 0 0 var(--line); }
  .fname { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; background: none; border: 0; padding: 0; text-align: left; }
  .fname:hover b { text-decoration: underline; }
  .fname b { font-weight: 600; white-space: nowrap; }
  .fname .dir { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fname .ic { color: var(--warn); }
  .tag { font-size: .82em; padding: 0 6px; border-radius: 8px; border: 1px solid var(--line); color: var(--muted); white-space: nowrap; }
  .tag.new { color: var(--vscode-editor-background); background: var(--vscode-charts-green, #3fb950); border-color: transparent; }
  .dot { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 50%; padding: 0; border: 1.5px solid transparent; background: none; }
  .dot.on { background: var(--c); color: var(--vscode-editor-background); }
  .dot.on:hover { filter: brightness(1.15); }
  .dot.off { border: 1.5px dashed var(--c); color: var(--c); }
  .dot.off:hover { border-style: solid; background: color-mix(in srgb, var(--c) 22%, transparent); }
  .dot.none { color: var(--muted); opacity: .6; cursor: default; }
  span.dot { cursor: default; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 18px; margin: 10px 2px 0; color: var(--muted); font-size: .92em; }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .legend .dot { width: 18px; height: 18px; --c: var(--muted); }
  .legend .dot .ic { width: 12px; height: 12px; }
  .note { margin-top: 14px; color: var(--muted); }
  .note.warn { color: var(--warn); }
  .empty { padding: 28px 8px; color: var(--muted); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
`;

/** Runs in the webview (stringified into the page): draws what the extension sends, sends back what is clicked. */
function client(ICONS) {
  const vscode = acquireVsCodeApi(); // eslint-disable-line no-undef
  const root = document.getElementById('root'); // eslint-disable-line no-undef
  const body = document.body; // eslint-disable-line no-undef
  const COLORS = ['blue', 'green', 'purple', 'orange', 'yellow', 'red'];
  const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (n, cls) => `<svg class="ic${cls ? ' ' + cls : ''}" viewBox="0 0 16 16" aria-hidden="true">${ICONS[n]}</svg>`;
  const color = (no) => `--c:var(--vscode-charts-${COLORS[(Math.max(1, no) - 1) % COLORS.length]})`;
  const tip = (...lines) => esc(lines.filter(Boolean).join('\n'));
  const age = (at) => (at ? Date.now() - Date.parse(at) : Infinity);
  const ago = (at) => {
    const m = Math.floor(age(at) / 60000);
    if (!isFinite(m)) return '';
    return m < 1 ? '방금' : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`;
  };
  let data = null;
  const only = {}; // scope -> true: the contested files alone
  const scroll = {}; // scope -> where its table was scrolled to (kept over a redraw)

  function pill(t, compact) {
    const busy = t.agent === 'running' || t.agent === 'waiting';
    if (t.state === 'live' && t.behind) return '<span class="pill">rebase 필요</span>';
    if (t.state === 'live' && t.prepared && !busy) return `<span class="pill on" title="changelist ${esc(t.changelist)}">${compact ? '' : '커밋 '}준비됨 ${t.in}</span>`;
    if (t.state === 'live') return `<span class="pill on">반영됨 ${t.in}</span>`;
    if (t.state === 'part') return `<span class="pill">${compact ? '' : '일부 반영 '}${t.in}/${t.total}</span>`;
    if (t.state === 'wait') return `<span class="pill">대기 ${t.total}</span>`;
    return '<span class="pill off">뺌</span>';
  }

  function head(b, t, compact) {
    const d = `data-task="${esc(t.id)}"`;
    const acts = [];
    const alone = b.solo === t.id;
    if (!b.paused) {
      if (t.state === 'live' && t.behind) acts.push(`<button class="ib" data-act="rebase" ${d} data-wait="1" title="rebase">${icon('rebase')}</button>`);
      acts.push(alone ? `<button class="ib on" data-act="soloOff" data-scope="${esc(b.scope)}" data-wait="1" title="모두 반영">${icon('solo')}</button>`
        : `<button class="ib" data-act="solo" ${d} data-wait="1" title="이 작업만 반영">${icon('solo')}</button>`);
      if (t.state !== 'out' && t.wait + t.held > 0) acts.push(`<button class="ib" data-act="win" ${d} data-wait="1" title="겹치는 파일 모두 이 작업으로">${icon('all')}</button>`);
      if (t.state !== 'out') acts.push(`<button class="ib" data-act="takeBack" ${d} data-wait="1" title="로컬에서 빼기">${icon('out')}</button>`);
      else if (t.by === 'user') acts.push(`<button class="ib" data-act="putBack" ${d} data-wait="1" title="다시 반영">${icon('plus')}</button>`);
    }
    const run = t.agent === 'running' ? icon('spin', 'spin') : t.agent === 'waiting' ? icon('clock') : '';
    return `<th style="${color(t.no)}" class="${t.state === 'out' ? 'dim' : ''}${data.focus === t.id ? ' focus' : ''}">
      <button class="th-name" data-act="openReview" ${d} title="${tip(`#${t.no} ${t.title}`, t.agent === 'running' ? '에이전트 실행 중' : t.agent === 'waiting' ? '명령 승인 대기' : '', '리뷰 열기')}"><span class="sw"></span><span class="tt">#${t.no} ${esc(t.title)}</span>${run}</button>
      <div>${pill(t, compact)}</div><div class="th-acts">${acts.join('')}</div></th>`;
  }

  function cell(b, f, t) {
    const c = f.cells[t.id];
    if (!c) return '<td></td>';
    const d = `data-task="${esc(t.id)}" data-rel="${esc(f.rel)}"`;
    if (c === 'in' || c === 'edited') {
      return `<td><button class="dot on" style="${color(t.no)}" data-act="openDiff" ${d} title="${tip('변경 보기', f.at ? `${ago(f.at)} 반영` : '')}">${icon(c === 'edited' ? 'pencil' : 'check')}</button></td>`;
    }
    if (c === 'out' || b.paused) return `<td><span class="dot none" title="${c === 'out' ? '로컬에서 뺌' : '반영 안 됨'}">${icon('minus')}</span></td>`;
    return `<td><button class="dot off" style="${color(t.no)}" data-act="pick" ${d} data-wait="1" title="#${t.no} 작업으로 반영">${icon(c === 'held' ? 'undo' : 'clock')}</button></td>`;
  }

  function localCell(b, f) {
    if (f.local === 'in') return `<td><span class="dot on" style="--c:var(--vscode-foreground)">${icon('person')}</span></td>`;
    if (f.local === 'saved' && !b.paused) {
      return `<td><button class="dot off" style="--c:var(--vscode-foreground)" data-act="pickLocal" data-scope="${esc(b.scope)}" data-rel="${esc(f.rel)}" data-wait="1" title="${tip('내 변경으로 되돌리기', '내 변경은 보관본에 있음')}">${icon('archive')}</button></td>`;
    }
    return '<td></td>';
  }

  function board(b, many) {
    const on = b.tasks.filter((t) => t.in > 0);
    const every = b.files.slice().sort((x, y) => (y.contested ? 1 : 0) - (x.contested ? 1 : 0) || x.rel.localeCompare(y.rel));
    const inFiles = every.filter((f) => f.owner && f.owner !== 'local').length;
    const contested = every.filter((f) => f.contested).length;
    if (!contested) only[b.scope] = false;
    const files = only[b.scope] ? every.filter((f) => f.contested) : every;
    const compact = b.tasks.length > 5;
    const filter = contested && every.length > contested ? `<span class="filter"><button class="chip${only[b.scope] ? '' : ' on'}" data-view="all" data-scope="${esc(b.scope)}">전체 ${every.length}</button><button class="chip warn${only[b.scope] ? ' on' : ''}" data-view="contested" data-scope="${esc(b.scope)}">충돌 ${contested}</button></span>` : '';
    const mine = every.some((f) => f.local);
    const solo = b.solo ? b.tasks.find((t) => t.id === b.solo) : null;
    const off = `<button class="btn" data-act="off" title="모든 작업을 로컬에서 뺌">${icon('power')}자동 반영 끄기</button>`;
    let h = many ? `<h2><button data-act="openScope" data-scope="${esc(b.scope)}" title="이 scope만 보기">${esc(b.name)}</button></h2>` : '';
    h += `<div class="top">
      <div class="tile"><b>${on.length}</b><span>반영 중인 작업</span></div>
      <div class="tile"><b>${inFiles}</b><span>반영된 파일</span></div>
      <div class="tile${contested ? ' warn' : ''}"><b>${contested}</b><span>충돌 파일</span></div>
      <div class="grow"></div>
      <div class="acts"><button class="btn" data-act="build" data-scope="${esc(b.scope)}">${icon('build')}빌드</button>${many ? '' : off}</div></div>`;
    if (b.paused) h += `<div class="banner warn">${icon('warning')}<div class="grow">로컬 반영 또는 커밋 준비 중에는 자동 반영이 멈춥니다.</div></div>`;
    else if (solo) h += `<div class="banner" style="${color(solo.no)}">${icon('solo')}<div class="grow">#${solo.no} ${esc(solo.title)} 작업만 반영 중입니다.</div><button class="btn primary" data-act="soloOff" data-scope="${esc(b.scope)}" data-wait="1">모두 반영</button></div>`;
    if (!b.tasks.length) return h + '<div class="empty">반영된 작업이 없습니다.</div>';
    h += `<div class="wrap" data-scope="${esc(b.scope)}"><table class="${compact ? 'compact' : ''}"><thead><tr><th class="file">파일 ${every.length}개${filter}</th>${b.tasks.map((t) => head(b, t, compact)).join('')}${mine ? `<th><span class="th-name" style="cursor:default">${icon('person')}내 변경</span></th>` : ''}</tr></thead><tbody>`;
    for (const f of files) {
      const i = f.rel.lastIndexOf('/');
      const tags = (f.op === 'A' ? '<span class="tag">추가</span>' : f.op === 'D' ? '<span class="tag">삭제</span>' : '') + (f.owner && f.owner !== 'local' && age(f.at) < 60000 ? '<span class="tag new">방금</span>' : '');
      h += `<tr class="${f.contested ? 'contested' : ''}"><td class="file"><button class="fname" data-act="openFile" data-scope="${esc(b.scope)}" data-rel="${esc(f.rel)}" title="${tip(f.rel, f.contested ? '여러 곳에서 변경한 파일' : '', '파일 열기')}">${f.contested ? icon('warning') : ''}<b>${esc(f.rel.slice(i + 1))}</b>${tags}<span class="dir">${esc(i < 0 ? '' : f.rel.slice(0, i))}</span></button></td>${b.tasks.map((t) => cell(b, f, t)).join('')}${mine ? localCell(b, f) : ''}</tr>`;
    }
    h += '</tbody></table></div>';
    return h;
  }

  function render() {
    if (!data) return;
    let h = '';
    if (!data.enabled) {
      h = `<div class="banner">${icon('power')}<div class="grow">자동 반영이 꺼져 있습니다.</div><button class="btn primary" data-act="on">자동 반영 켜기</button></div>`;
    } else {
      // every scope: the setting is one for all of them, so its button is there once
      if (!data.view) h = `<div class="bar"><button class="btn" data-act="off" title="모든 작업을 로컬에서 뺌">${icon('power')}자동 반영 끄기</button></div>`;
      h += data.boards.length ? data.boards.map((b) => board(b, !data.view)).join('') : '<div class="empty">반영된 작업이 없습니다.</div>';
      if (data.boards.some((b) => b.files.length)) {
        h += `<div class="legend"><span><span class="dot on">${icon('check')}</span>반영됨</span><span><span class="dot off">${icon('clock')}</span>대기</span>
          <span><span class="dot on">${icon('pencil')}</span>working copy에서 직접 수정됨</span><span><span class="dot off">${icon('undo')}</span>SVN에서 되돌림</span><span><span class="dot none">${icon('minus')}</span>뺌</span></div>`;
      }
    }
    if (data.note) h += `<div class="note${data.note.warn ? ' warn' : ''}">${esc(ago(data.note.at))} · ${esc(data.note.text)}</div>`;
    for (const w of root.querySelectorAll('.wrap')) scroll[w.dataset.scope] = [w.scrollLeft, w.scrollTop];
    root.innerHTML = h;
    for (const w of root.querySelectorAll('.wrap')) { const at = scroll[w.dataset.scope]; if (at) { w.scrollLeft = at[0]; w.scrollTop = at[1]; } }
  }

  window.addEventListener('message', (e) => { // eslint-disable-line no-undef
    if (!e.data || e.data.type !== 'data') return;
    data = e.data.data;
    if (e.data.done) body.classList.remove('busy'); // the answer to what was clicked
    render();
  });
  root.addEventListener('click', (e) => {
    const v = e.target.closest('[data-view]');
    if (v) { only[v.dataset.scope] = v.dataset.view === 'contested'; render(); return; }
    const el = e.target.closest('[data-act]');
    if (!el || body.classList.contains('busy')) return;
    const m = Object.assign({}, el.dataset);
    m.type = m.act;
    delete m.act;
    if (m.wait) body.classList.add('busy');
    vscode.postMessage(m);
  });
  setInterval(() => { if (data && !body.classList.contains('busy')) render(); }, 30000); // "방금", "3분 전"
  vscode.postMessage({ type: 'ready' });
}

function createLiveBoard({ vscode, service, live, act, enabled, log }) {
  let panel = null;
  let last = '';
  let note = null;
  let focus = null;
  let view = null; // the scope shown; null: every scope
  let acting = 0;

  function data() {
    const boards = [];
    let scopes = [];
    try { scopes = service.listScopes(); } catch (_) { /* none */ }
    if (view && !scopes.some((sc) => sc.id === view)) view = null; // the scope was removed meanwhile
    for (const sc of scopes) {
      if (view && sc.id !== view) continue;
      try {
        const b = live.board(sc.id);
        if (!view && !b.tasks.length) continue; // every scope: the ones that have something there
        const agents = new Map(service.listTasks({ scope: sc.id }).map((t) => [t.id, (t.agent && t.agent.state) || null]));
        for (const t of b.tasks) t.agent = agents.get(t.id) || null;
        boards.push(Object.assign(b, { name: sc.id }));
      } catch (e) { log(`로컬 반영 화면 (${sc.id}): ${e.message}`); }
    }
    return { enabled: enabled(), boards, note, focus, view };
  }
  const title = () => (view ? `로컬 반영: ${view}` : '로컬 반영');

  /**
   * Send what the screen shows, when it is on screen and differs from what was sent last. Not in the middle of what
   * the user clicked there (the working copy and the record are halfway then); `done`: that is finished.
   */
  function refresh({ force = false, done = false } = {}) {
    if (!panel || !panel.visible || (acting && !done)) return;
    const d = data();
    if (panel.title !== title()) panel.title = title();
    const sig = JSON.stringify(d);
    if (sig === last && !force) return;
    last = sig;
    panel.webview.postMessage({ type: 'data', data: d, done });
  }

  async function onMessage(m) {
    if (!m || m.type === 'ready') { last = ''; refresh({ force: true, done: !acting }); return; }
    let text = null;
    let warn = false;
    acting++;
    try {
      switch (m.type) {
        case 'pick': text = await act.pick(m.task, m.rel); break;
        case 'pickLocal': text = await act.pickLocal(m.scope, m.rel); break;
        case 'win': text = await act.win(m.task); break;
        case 'solo': text = await act.solo(m.task); break;
        case 'soloOff': text = await act.soloOff(m.scope); break;
        case 'takeBack': text = await act.takeBack(m.task); break;
        case 'rebase': await vscode.commands.executeCommand('svnwt.rebaseAndLand', m.task); break;
        case 'putBack': text = await act.putBack(m.task); break;
        case 'build': await act.build(m.scope); break;
        case 'off': await act.setEnabled(false); break;
        case 'on': await act.setEnabled(true); break;
        case 'openFile': await act.openFile(m.scope, m.rel); break;
        case 'openDiff': await act.openDiff(m.task, m.rel); break;
        case 'openReview': await vscode.commands.executeCommand('svnwt.openReview', m.task); break;
        case 'openScope': show({ scope: m.scope }); break;
        default: break;
      }
    } catch (e) { text = e.message; warn = true; } finally { acting--; }
    if (text) note = { text, warn, at: new Date().toISOString() };
    refresh({ force: true, done: !acting });
  }

  function html() {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${CSS}</style></head><body data-svnwt-review="live:board"><div id="root"></div>
<script nonce="${nonce}">(${client.toString()})(${JSON.stringify(ICONS)});</script></body></html>`;
  }

  /**
   * Open the screen (or bring it forward) on one scope, or on every scope (`scope`: null). `task`: the task the
   * user came from, its column is marked.
   */
  function show({ scope = null, task = null } = {}) {
    focus = task || null;
    if (view !== (scope || null)) note = null; // what was done in another scope
    view = scope || null;
    if (panel) { panel.reveal(undefined, false); refresh({ force: true, done: !acting }); return panel; }
    panel = vscode.window.createWebviewPanel('svnwt.live', title(), { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, { enableScripts: true });
    panel.onDidDispose(() => { panel = null; last = ''; note = null; });
    panel.onDidChangeViewState(() => refresh({ force: true, done: !acting }));
    panel.webview.onDidReceiveMessage((m) => { onMessage(m).catch((e) => log(`로컬 반영 화면: ${e.message}`)); });
    panel.webview.html = html();
    return panel;
  }

  return { show, refresh, isOpen: () => !!panel, view: () => view, _data: data, _message: onMessage, _html: html };
}

module.exports = { createLiveBoard, client, ICONS };
