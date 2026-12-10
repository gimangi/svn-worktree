'use strict';
/**
 * What a progress notification shows of a service step (service._step). The step lines are written for the
 * output panel: counts, file lists, folders ("svn status 8개 항목 … 보관본 저장: C:\…\stash\2026-…"). The
 * notification gets the name of the step only; the full line stays in the output panel.
 */
const STEPS = [
  [/되돌리는 중|반영 불가|취소함|실패:/, '원래 상태로 되돌리는 중'],
  [/^시작/, '준비 중'],
  [/git 커밋/, 'worktree 변경을 커밋하는 중'],
  [/빌드 산출물/, '빌드 산출물을 작업에서 빼는 중'],
  [/working copy 상태 읽는 중/, 'working copy 상태를 읽는 중'],
  [/보관본 저장 (\d+)\/(\d+)/, (m) => `다른 로컬 변경을 보관하는 중 (${m[1]}/${m[2]})`],
  [/보관본 저장|전체 diff 저장/, '다른 로컬 변경을 보관하는 중'],
  [/revert, changelist 해제/, '다른 로컬 변경을 빼 두는 중'],
  [/이전 반영분 빼기/, '이전 반영분을 빼는 중'],
  [/working copy 에 반영/, 'working copy에 반영하는 중'],
  [/커밋됐는지 확인|커밋 여부 확인|커밋 판정/, 'SVN 커밋 여부를 확인하는 중'],
  [/보관본에 복사/, '반영 중에 고친 파일을 보관하는 중'],
  [/빼 두었던 변경 \d+개 복구|svn add \d+개|changelist 복원/, '빼 둔 변경을 되돌리는 중'],
  [/빌드 방법을 찾음/, '빌드 준비 중'],
  [/^빌드 중/, '빌드 중'],
  [/^(성공|실패)[ (].*로그/,(m) => `빌드 ${m[1]}`],
  [/^이름 바꾸기 다시 시도/, '다시 시도하는 중'],
  [/^이름 바꾸기:/, '옮기는 중'],
  [/^폴더 이름을 바꿀 수 없음/, '사용 중인 프로그램을 찾는 중'],
  [/^폴더 이름을 바꿀 수 없어/, '복사해서 옮기는 중'],
  [/^복사 중 ([\d.]+ [KMG]B \/ [\d.]+ [KMG]B \(\d+%\))$/, (m) => `복사하는 중 ${m[1]}`],
  [/^복사 중/, '복사하는 중'],
  [/^이전 폴더 삭제/, '이전 폴더를 지우는 중'],
  [/^완료: 이 작업 파일/, 'working copy 반영 완료'],
  [/^완료/, '마무리 중'],
];

/** @param {string} msg a service step line */
function shortStep(msg) {
  const text = String(msg || '').replace(/^\[[^\]]+\]\s*/, '').replace(/\s*\(\+[\d.]+s\)$/, '').trim();
  if (!text) return '';
  for (const [re, label] of STEPS) {
    const m = re.exec(text);
    if (m) return typeof label === 'function' ? label(m) : label;
  }
  // a step this table does not know: its first clause, without folders and file lists
  const head = text.split(/[:.(—]/)[0].replace(/[A-Za-z]:\\\S+/g, '').trim();
  return head.length > 40 ? `${head.slice(0, 40)}…` : head;
}

/** "svn --non-interactive status --xml C:\wc\trunk" -> "svn status" (the command a slow step waits for). */
function shortCommand(line) {
  const words = String(line || '').replace(/^\$\s*/, '').trim().split(/\s+/);
  if (!words[0]) return '';
  const exe = words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').replace(/^"|"$/g, '');
  let sub = '';
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w === '-c' || w === '-C') { i++; continue; } // git -c key=value
    if (w.startsWith('-')) continue;
    if (/[\\/=:]/.test(w)) continue; // a path or key=value before the subcommand
    sub = w;
    break;
  }
  return sub ? `${exe} ${sub}` : exe;
}

module.exports = { shortStep, shortCommand };
