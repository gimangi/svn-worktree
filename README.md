# SVN Worktree (svnwt)

SVN working copy 하나를 여러 작업이 같이 쓸 때 생기는 충돌을 없애기 위한 도구입니다.
작업(task)마다 git worktree를 따로 만들어 Copilot이 그 안에서만 수정하고, 끝나면 작업 단위 **SVN changelist**로 묶어 줍니다.
커밋 전에는 GitHub Pull Request처럼 변경 내용을 확인하고, 에이전트에게 리뷰를 맡길 수 있습니다. SVN 커밋은 사람이 합니다.

```
SVN working copy (D:\svn\proj)            svnwt 저장 위치 (%LOCALAPPDATA%\svnwt\scopes\<scope>)
 └ trunk\app  ← 프로젝트 (git 관리 범위)  ──►  repo.git   (svn-base 브랜치 = SVN BASE 상태)
                                          wt\1-fix-login\   ← task 1 worktree (Copilot 작업)
                                          wt\2-add-export\  ← task 2 worktree
 changelist "svnwt-1-fix-login"  ◄── 3-way 반영 ──┘
```

## 설치

1. **Git for Windows** 설치: <https://git-scm.com/download/win> 또는 `winget install --id Git.Git -e`
2. **SVN 명령줄 클라이언트** 설치: TortoiseSVN 설치 시 *command line client tools* 선택
   (`winget install --id TortoiseSVN.TortoiseSVN -e --override "/passive ADDLOCAL=ALL"`)
3. 확장 설치: `code --install-extension svn-worktree-0.5.33.vsix`
   (또는 VS Code 확장 보기 → `...` → *VSIX에서 설치*)
4. VS Code 재시작

끝입니다. Node.js는 필요 없습니다(VS Code에 포함된 런타임으로 MCP 서버를 실행). 확장이 설치되면

- Copilot(Agent 모드)에 MCP 서버 **SVN Worktree**가 자동 등록되고 (`mcp.json` 편집 불필요)
- 사용자 프로필에 Copilot 지침 `prompts/svnwt.instructions.md`가 설치되어 모든 작업 영역에서 이 워크플로를 따릅니다.

Git/SVN이 없으면 확장이 설치 안내를 띄웁니다. 다른 위치에 설치했다면 설정 `svnwt.gitPath`, `svnwt.svnPath`를 지정하세요.

## 사용 흐름

SVN에 커밋한 작업이 생기면 작업 보기 맨 아래 *사용 요약* 에 커밋한 작업 수, 동시에 진행한 작업 수, 리뷰에서 찾은 문제 수가 쌓입니다.

1. **프로젝트 등록** — 활동 표시줄 *SVN Worktree* → *폴더를 프로젝트로 등록* (탐색기 폴더 우클릭도 가능). svnwt 가 관리하는 폴더 하나가 프로젝트입니다 (MCP 도구 이름과 저장 폴더에서는 scope).
   큰 checkout 안에서 작업에 필요한 폴더만 고릅니다. 빌드가 `..\common` 같은 바깥 경로를 참조하면 *이 폴더 + 옆 폴더 연결*을 고르세요(옆 폴더를 복사하지 않고 junction으로 연결). 보통은 *이 폴더만* 으로 충분합니다.
   프로젝트가 없는 창에서 SVN working copy 폴더를 열면 시작할 때 등록할지 묻습니다.
   Copilot에게 "이 폴더를 svnwt 프로젝트로 등록해줘"라고 해도 됩니다.
2. **작업 요청** — Copilot Chat(Agent 모드)에서 평소처럼 요청합니다. Copilot이 `svnwt_task_create`로 작업을 만들고, worktree가 작업 영역에 자동으로 추가되며, 그 안에서만 수정·빌드·커밋합니다.
   처음 도구를 쓸 때 승인 창이 뜨면 *항상 허용*을 선택하면 편합니다.
3. **리뷰** — 트리에서 작업을 클릭하면 PR 형태의 리뷰 화면이 열립니다. 위쪽 상자에 작업 상태에 맞는 다음 단계 버튼이 있습니다.
   - *모든 변경 사항 보기*: 다중 파일 diff (SVN 기준 ↔ worktree)
   - *Copilot 리뷰 요청*: 에이전트가 diff를 검토해 verdict·코멘트를 남기고 이 화면에 표시. 결과가 *변경 요청* 이면 *리뷰 지적 반영 요청* 으로 지적 내용을 에이전트에게 넘깁니다. 반영하지 않고 *커밋 준비* 를 누르면 한 번 확인합니다.
   - 백그라운드 에이전트가 일하는 동안에는 지금 하는 단계, 승인을 기다리는 명령(*실행 / 거부*), *에이전트 중지* 가 상태 상자에 나오고, 끝나면 마지막 답변이 남습니다.
   - *테스트 화면*: 에이전트가 로컬 사이트나 worktree 에서 테스트한 뒤 `svnwt_task_attach_screenshots`로 첨부한 스크린샷·동영상과 통과/실패 (실행별로 보관)
4. **로컬에 반영** — 에이전트가 worktree에서 변경한 내용은 1초쯤 뒤 SVN working copy에 바로 반영됩니다 (자동 반영). 로컬 IIS 처럼 working copy 에서 도는 사이트에서 바로 확인합니다.
   - 진행 중인 작업이 모두 같이 반영됩니다. 커밋하지 않은 편집도 반영하고, 빌드는 하지 않습니다 (로컬 반영 화면의 *빌드*).
   - **로컬 반영 화면**: 프로젝트 줄, 작업 줄, 리뷰 화면, 상태 표시줄 *#N #M* 의 *로컬 반영 보기* 로 그 프로젝트 것을 엽니다. 작업 목록 제목의 *전체 로컬 반영 보기* 는 모든 프로젝트 를 한 화면에 보여 줍니다. 파일이 한 줄, 작업이 한 열이고 칸의 아이콘이 그 파일을 누가 반영 중인지 보여 줍니다.
   - 파일 하나는 한 작업 것만 반영됩니다. 두 작업이 같은 파일을 변경하면 그 파일만 먼저 반영한 작업 것으로 두고 한 번 알리며, 나머지 파일은 모두 반영합니다. 화면에서 대기 칸을 누르면 그 파일만 그 작업 것으로 바뀝니다 (*겹치는 파일 모두 이 작업으로* 는 한 번에). 고른 것은 한쪽이 커밋·보관될 때까지 유지됩니다.
   - 내가 직접 변경한 로컬 파일과 겹치는 파일은 내 것으로 둡니다. 화면에서 작업 칸을 누르면 내 변경을 보관본에 복사하고 작업 것을 반영하고, *내 변경* 칸을 누르거나 작업이 그 파일에서 빠지면 내 변경으로 되돌립니다.
   - *이 작업만 반영* 은 다른 작업을 모두 빼고 한 작업만 반영합니다. *모두 반영* 을 누르면 전과 같이 돌아갑니다.
   - 반영된 파일을 working copy 에서 직접 고치면 그 파일은 더 덮어쓰지 않고, 작업을 뺄 때 보관본에 복사한 뒤 되돌립니다.
   - 자동 반영을 켠 동안 작업 줄과 리뷰 화면에는 *로컬에 반영* 대신 상태(*커밋 준비됨*, *로컬 반영됨*, *일부 반영 2/3*, *반영 대기*, *로컬에서 뺌*, *rebase 필요*)와 *로컬 반영 보기* 가 보입니다. 파일이 반영된 작업에는 *빌드*, *로컬에서 빼기* 도 있습니다.
   - 반영된 파일을 SVN에서 revert하면 그 파일은 다시 넣지 않습니다. 화면에서 그 칸(또는 *다시 반영*)을 누르면 다시 반영합니다.
   - 화면의 *자동 반영 끄기* (설정 `svnwt.localApply.live`) 는 반영한 작업을 모두 빼고 아래 방식만 씁니다.
   - 자동 반영된 파일은 작업 이름 changelist (`svnwt-<번호>-<제목>`) 에 들어 있어 TortoiseSVN 커밋 창에서 작업별로 묶여 보입니다.
   - 아래 로컬 반영이나 그 뒤의 커밋 준비 중에는 자동 반영을 멈추고, 끝나면 이어서 반영합니다.
   - 채팅에서 에이전트에게 시켜도 됩니다: "#3 로컬에 반영해 줘", "#2 로컬에서 빼 줘", "자동 반영 꺼 줘". 에이전트가 시키지 않은 전환을 하려 할 때는 *예 / 아니요 / 항상* 으로 묻습니다 (설정 `svnwt.localApply.agentRequests`).
   자동 반영을 끈 경우 리뷰 화면의 *로컬에 반영* 은 다음과 같습니다.
   - 다른 로컬 변경은 잠시 빼 두고 SVN BASE 위에 이 작업만 올린 뒤 프로젝트 의 빌드 명령을 실행합니다 (처음 반영할 때 한 번 묻고, 프로젝트 우클릭 *로컬 반영 빌드 명령 설정…* 으로 바꿈. 프로젝트 폴더에서 `cmd.exe` 로 실행).
   - 다른 로컬 변경이 있으면 반영 방법을 먼저 고릅니다. 고른 방법은 프로젝트 별로 기억해 다음에 맨 위에 나오고, 에이전트의 테스트 요청도 그 방법으로 반영합니다.
   - *합쳐서 반영*: 로컬 변경을 그대로 두고 이 작업을 올립니다. 이 작업과 같이 고친 파일은 두 변경을 합치고, 같은 곳을 고쳐 충돌하면 그 파일만 작업 버전으로 두고 내 변경은 빼 둡니다. 알림의 *충돌 파일* 로 두 버전을 비교합니다. *커밋 준비* 를 누르면 합친 파일은 작업 버전으로 돌아가고 다른 로컬 변경도 빼 둡니다. TortoiseSVN 으로 바로 커밋하면 합친 파일의 내 변경도 같이 커밋되니, *커밋 준비* 를 거칩니다.
   - *빼 두고 반영*: 빼 둘 로컬 변경 목록이 뜹니다. 체크한 파일은 빼 두지 않고 working copy 에 그대로 둡니다 (로컬 사이트용 설정 파일 등). 이 작업이 고치는 파일은 목록에 없고 항상 빼 둡니다. 체크한 파일은 프로젝트 별로 기억해 다음에는 체크된 채로 뜨고, 에이전트의 테스트 요청으로 반영할 때는 묻지 않고 그대로 둡니다.
   - 확인한 뒤 *커밋 준비* 를 누르면 그대로 두었던 변경도 이때 빼 두고 changelist 만 붙입니다. TortoiseSVN 으로 바로 커밋해도 svnwt 가 감지해서 정리합니다. *되돌리기* 하면 빼 둔 변경이 그대로 돌아옵니다. 반영 중에 working copy 에서 고친 작업 파일은 보관본에 복사한 뒤 되돌립니다.
   - 이 방식은 한 번에 한 작업만 반영됩니다. 상태 표시줄 *#N 로컬 반영됨* 에서 커밋 준비 / 다시 빌드 / 되돌리기.
   - **에이전트 테스트**: 자동 반영으로 이미 반영된 작업은 요청 없이 바로 테스트합니다. 에이전트가 `svnwt_live_state` 로 사이트 주소, 마지막 빌드 뒤 변경된 파일, 같이 반영된 다른 작업을 받아 테스트하고 화면을 작업에 첨부합니다. 사이트 주소는 IIS 설정에서 실제 경로가 이 working copy 인 사이트를 찾아 그 바인딩으로 정합니다 (IIS 설정은 보통 관리자 권한이 있어야 읽힙니다). 찾지 못하면 프로젝트 파일 (csproj 의 `<IISUrl>`, .sln 의 웹 사이트, `launchSettings.json`) 에서 찾고, 그래도 하나로 정해지지 않으면 에이전트가 물어서 프로젝트 에 저장합니다. 테스트 스크립트와 스크린샷은 worktree 밖의 작업별 테스트 폴더에 둡니다. 파일이 겹쳐 일부만 반영된 작업은 에이전트가 `svnwt_live_apply` 로 온전히 반영한 뒤 테스트합니다. 다른 작업과 겹치는 파일은 *예 / 아니요 / 항상* 을 묻고, 내 로컬 변경과 겹치는 파일은 매번 *예 / 아니요* 를 물은 뒤 내 변경을 보관본에 두고 반영합니다 (작업이 그 파일에서 빠지면 내 변경이 돌아옵니다). 자동 반영을 껐을 때는 에이전트가 `svnwt_test_request` 로 반영을 요청하고, 요청은 차례로 처리됩니다. 반영 전에 *예 / 아니요 / 항상* 을 묻습니다 (설정 `svnwt.localApply.agentRequests`). 에이전트는 반영·빌드가 끝나면 로컬 사이트를 테스트하고 `svnwt_test_release` 로 돌려줍니다. DB 를 같이 쓰므로 데이터를 바꾸는 테스트는 요청에 표시하고 테스트 데이터만 씁니다.
5. **커밋 (사람)** — 프로젝트 폴더에서 TortoiseSVN 커밋 창을 열어 이 작업의 changelist 를 커밋합니다.
   - 자동 반영 중에는 *커밋 준비* 를 누르지 않습니다. 작업 파일이 working copy 에 모두 반영돼 있으면 그 작업은 *커밋 준비됨* 으로 나옵니다. 아무것도 빼 두지 않고, 여러 작업이 동시에 커밋 준비됨일 수 있습니다. 에이전트가 실행 중인 작업은 끝날 때까지 *로컬 반영됨* 입니다.
   - 커밋 준비됨이 아닌 작업에만 할 일이 나옵니다. 이 작업의 파일을 다른 작업이 반영 중이거나, 내가 로컬에서 변경했거나, working copy 에서 직접 수정했거나 되돌렸으면 리뷰 화면에 *이 작업 파일로 반영* 이 나옵니다. 파일 목록을 보여 주고 물은 뒤 그 파일만 이 작업 것으로 바꿉니다. 다른 작업은 그 파일에서 대기하고, 내 변경은 보관본에 둡니다.
   - 작업을 시작한 뒤 SVN 에서 변경된 파일을 이 작업도 변경했으면 *rebase 필요* 로 나오고 *rebase* 가 있습니다. 그대로 커밋하면 그 파일이 옛 내용으로 돌아가기 때문입니다. SVN 기준이 뒤처졌어도 그런 파일이 없으면 커밋 준비됨입니다.
   - 커밋 창에는 다른 작업과 내 변경도 changelist 별로 묶여 같이 보입니다. changelist 가 있으면 TortoiseSVN 은 아무 파일도 미리 체크하지 않으므로, 이 작업의 changelist 만 체크합니다. 작업이 만든 새 폴더는 changelist 에 들어가지 않습니다 (SVN 은 폴더를 changelist 에 넣지 못함).
   - 작업 파일이 모두 커밋되면 *커밋 완료* 로 바뀝니다. git 커밋하지 않은 worktree 변경은 이때 git 커밋합니다.

   자동 반영을 껐거나 위 *로컬에 반영* 으로 한 작업만 올린 경우에는 리뷰 화면의 *커밋 준비* 를 누릅니다.
   - 프로젝트 안의 다른 로컬 변경(다른 작업, 직접 고친 것, 기존 changelist)은 잠시 따로 보관하고 SVN BASE 로 되돌립니다. 프로젝트 밖은 건드리지 않습니다.
   - 깨끗한 BASE 위에 git 의 **이 작업만** 올립니다. 커밋 창에는 이 작업 파일만 작업 이름 changelist (`svnwt-<번호>-<제목>`) 로 묶여 체크돼 있습니다. 커밋 메시지는 클립보드에 있습니다.
   - 오래 걸리면 진행 알림의 *취소* 로 멈출 수 있습니다 (빼 둔 변경을 되돌림). 단계별 진행과 실행한 svn/git 명령은 출력 패널 *SVN Worktree* 에 남습니다.
   - 커밋이 감지되거나 *커밋 준비 취소* 를 누르면, 보관했던 변경을 changelist 까지 그대로 되돌립니다. 커밋된 내용과 겹쳐 되돌릴 수 없는 파일은 보관본을 남기고 알려 줍니다. 보관본은 작업 보기의 프로젝트 아래 *보관본* 에서 working copy 와 비교하고 다시 꺼낼 수 있습니다.
   - 작업끼리 working copy 에서 부딪히지 않습니다. 막히는 경우는 SVN 에 새로 커밋된 내용과 같은 줄을 고쳤을 때뿐이며, 이때는 *rebase 후 커밋 준비* 로 이어집니다.
6. **커밋 후 정리** — 커밋이 끝나면 두 가지를 따로 할 수 있습니다.
   - *SVN 남은 변경 정리…* (리뷰 화면, 프로젝트 우클릭, 명령 팔레트): 프로젝트 폴더에 남은 SVN 변경(되돌려 놓은 다른 로컬 수정, 커밋에서 뺀 파일 등)을 골라 버립니다. worktree 와 git 커밋은 그대로입니다. 버린 파일은 *보관본* 에 남습니다. 버전 관리 안 되는 파일은 기본으로 선택되지 않고, 커밋 대기 중인 작업 파일은 목록에서 빠집니다.
   - *보관*: worktree 폴더와 브랜치를 지우고 진행 중 목록에서 뺍니다. 커밋 기록(`refs/svnwt/archive/<작업>`)·리뷰·에이전트 대화·테스트 화면은 남아서 프로젝트 아래 *보관된 작업* 에서 커밋별 diff 까지 볼 수 있습니다 (돋보기 버튼으로 제목 검색). 커밋하지 않은 worktree 변경은 커밋해서 같이 보관합니다. 여러 작업은 제목 줄의 *여러 작업 보관* 버튼으로 체크해서 한 번에 보관합니다. 완전히 지우려면 보관된 작업 우클릭 → *보관 기록 삭제*.

**일부만 고치거나 되돌리기** — 리뷰 화면에서 파일을 누르면 리뷰 화면이 있는 탭 그룹에 diff 가 전체 폭으로 열립니다 (양쪽 비교). 제목줄의 *이전/다음 변경 파일* 로 넘겨 보고 *리뷰 화면* 으로 돌아갑니다. 제목줄 *…* 메뉴의 *새 창으로 분리* 를 누르면 diff 전용 창에서 보고, 그 방식이 저장되어 다음에도 새 창에 열립니다 (*리뷰 화면 탭으로* 로 되돌림, 설정 `svnwt.diffPlacement`). diff 는 보기 전용으로 열리고, `Alt+E` (제목줄 연필 버튼) 로 편집 모드에 들어가면 오른쪽(worktree 의 실제 파일)을 바로 고칠 수 있습니다. 편집 모드에서는 변경 블록 사이의 화살표(*Revert Block*)로 그 부분만 SVN 기준으로 되돌릴 수 있습니다. 특정 부분을 Copilot에게 묻거나 고치게 하려면 그 줄을 선택하고 `Alt+Q` (우클릭 → *이 부분 질문/수정 지시…*). 지금 열려 있는 채팅의 입력란에 작업과 파일·줄이 들어가고 선택한 줄이 첨부됩니다. 할 말을 이어 적고 보내면 됩니다. 요청을 적다가 코드만 붙이려면 `Alt+A` (우클릭 → *이 부분 채팅에 첨부*): 입력란의 글은 그대로 두고 선택한 줄만 첨부합니다. 저장한 변경은 *커밋 준비* 때 함께 올라갑니다 (git 커밋 여부를 물어봄).

**diff에서 코드 따라가기** — diff에서도 `F12`(정의로 이동), `Shift+F12`(참조 찾기), 마우스를 올리면 나오는 설명, 타입·메서드 색을 쓸 수 있습니다. diff의 파일은 언어 서버(C#은 OmniSharp)가 로드한 프로젝트 밖에 있어서, svnwt가 working copy의 같은 파일로 묻고 결과를 worktree의 같은 파일과 줄로 바꿔 보여 줍니다. 작업에서 새로 추가한 이름은 *로컬에 반영* 전까지 못 찾을 수 있습니다. 끄려면 설정 `svnwt.diffCodeNavigation`.

**키보드로 리뷰** — 리뷰 화면: `↑` `↓` (또는 `j` `k`) 로 파일·커밋 행 이동, `Enter` 로 열기. 보기 전용 diff: `Alt+↓` / `Alt+↑` 다음·이전 변경 (파일 끝에서 다음 파일로 이어짐), `Alt+Shift+↓` / `Alt+Shift+↑` 다음·이전 안 읽은 블록 (보류한 블록 포함, 다 읽은 파일은 건너뜀. 파일 단위 이동은 제목줄 *…* 메뉴), `Alt+E` 편집 모드, `Esc` 리뷰 화면으로 (보던 행에 그대로), `Alt+Q` 선택한 부분 질문/수정 지시, `Alt+A` 선택한 부분 채팅에 첨부. *모든 변경 사항 보기* 와 커밋별 diff 에서도 `Alt+↓` / `Alt+↑` 와 `Esc` 가 같습니다. diff 제목줄 버튼에 마우스를 올리면 툴팁에 키가 보입니다. 전체 목록은 리뷰 화면의 *변경된 파일* 옆 *단축키* 링크(마우스를 올리면 요약), 제목줄의 키보드 버튼, 명령 *SVN Worktree: 단축키 보기·바꾸기* 로 열고, 거기서 바로 바꿀 수 있습니다.

**어디까지 봤는지 (확인 / 보류)** — 리뷰 화면에서 파일 앞 동그라미를 누르거나 `Space` 를 누르면 *확인됨*, `H` 를 누르면 *보류* 가 됩니다. 보류할 때 다시 볼 이유를 한 줄 적어 둘 수 있습니다. *변경된 파일* 옆에 *확인 62% · 보류 · 변경됨* 이 보이고, 마지막으로 본 파일에는 왼쪽 선이 있습니다. diff 에서는 변경 블록 단위로 셉니다. 블록이 화면에 0.5초 넘게 다 보이면 읽은 것으로 치고 줄 번호 옆에 ✓ 와 초록 띠를 표시합니다 (`Alt+↓` / `Alt+↑`, 스크롤 모두). 파일의 블록을 다 읽으면 그 파일은 저절로 *확인됨* 이 됩니다 (보류한 파일은 그대로). 블록마다 직접 바꿀 수도 있습니다: 보기 전용 diff 에서 `Space` 는 커서가 있는 블록의 확인 ↔ 확인 취소, `Shift+Space` 는 보류 ↔ 보류 풀기입니다. 마우스로는 ✓ / ○ 옆 줄 번호를 클릭하면 그 블록의 확인 ↔ 확인 취소가 됩니다. 같은 동작이 우클릭 메뉴(*블록 확인* / *블록 보류* / *블록 확인 취소*)와 제목줄 버튼에도 있습니다. 확인 취소한 블록은 화면 밖으로 나갔다가 다시 보일 때까지 확인되지 않고, 보류한 블록(‖, 보라색)은 직접 풀 때까지 남으며 그 파일은 *보류* 가 됩니다. 파일의 확인을 취소하면 그 파일의 블록도 모두 안 읽은 상태로 돌아갑니다. 다 읽지 않고 넘기려면 `Alt+Enter` (*…* 메뉴의 *파일 확인*) 로 확인하고 다음 파일로 넘어갑니다. 다 보면 리뷰 화면으로 돌아갑니다. diff 에서 마지막 파일까지 *확인됨* 이 되면 그 자리에서 *모두 확인했습니다* 목록이 뜹니다. 모든 파일이 *확인됨* 일 때 `Alt+↓` 로 마지막 변경을 지나 첫 파일로 돌아와도 뜹니다. `Enter` 를 누르면 그 작업의 리뷰 화면과 diff 를 닫고, `Alt+↓` 를 다시 누르면 계속 봅니다. 확인한 파일이 커밋이나 rebase 로 변경되면 *변경됨* 이 됩니다. 변경되지 않은 블록은 읽은 것으로 남아, 변경된 블록만 읽으면 다시 *확인됨* 이 됩니다. *남은 파일 diff* 는 확인 안 한 파일만 한 번에 열고, *변경됨* 파일은 확인한 뒤의 변경만 보여 줍니다. *보류 질문* 은 보류한 파일과 메모, 보류한 블록의 줄 번호를 채팅 입력란에 넣습니다. 생성 파일과 공백만 변경된 파일은 맨 아래 *볼 필요가 적은 파일* 에 모입니다 (설정 `svnwt.reviewLowFiles`). 읽은 양은 상태 표시줄과 리뷰 화면, 작업 목록에 *확인 62%* 로 보입니다. 변경된 줄 가운데 읽은 줄의 비율이고, 블록 하나를 읽으면 그 블록의 줄 수만큼 올라갑니다. 아직 안 읽은 블록은 줄 번호 옆에 ○ 와 노란 띠로 보입니다. 스크롤바에도 같은 색으로 표시합니다. 확인 표시를 쓴 작업은 *커밋 준비* 때 남은 파일이 있으면 한 번 묻습니다.

**규칙** — 작업 피드백 중 앞으로 항상 지킬 내용("앞으로 주석은 한국어로")은 Copilot 이 `svnwt_rule_add` 로 저장합니다. 피드백이 다른 작업에도 해당할 것 같으면 에이전트가 "규칙에 추가할까요?" 하고 묻고, 그렇다고 할 때만 저장합니다. 사이드바 *규칙* 에 목록과 추가 시각·작업 번호가 보이고, 추가/수정/삭제할 수 있습니다. 같은 내용을 다루는 규칙이 이미 있으면 에이전트는 새로 추가하지 않고 그 규칙을 고치며, 여러 개면 하나로 합칩니다 (알림의 *수정 취소* 로 되돌림). 규칙은 사용자 지침 파일 `svnwt-rules.instructions.md` 로 Local 채팅에 들어가고, svnwt 도구 결과에도 함께 나갑니다 (`svnwt_status`, `svnwt_task_create`, `svnwt_task_info`). Copilot 세션과 Copilot CLI 는 이 지침 파일을 읽지 않고 Copilot 홈의 `copilot-instructions.md` (`%USERPROFILE%\.copilot`, `COPILOT_HOME` 이 있으면 그 폴더)를 읽으므로, 규칙을 그 파일의 `svnwt:rules` 구간에도 씁니다. 이 구간에는 svnwt 작업 방식 요약(worktree 안에서만 수정, svn 명령 금지, 요청 없는 빌드 금지)도 들어갑니다. 파일에 직접 적어 둔 다른 내용은 건드리지 않고, `svnwt.rulesInCopilotHome` 을 끄면 그 구간만 지웁니다. svnwt 도구를 쓰지 않고 worktree에서 `git commit` 을 직접 실행하는 에이전트는 작업의 첫 커밋이 한 번 멈추고 규칙과 프로젝트 지침을 받습니다 (프로젝트 저장소의 pre-commit hook). `svnwt_task_commit` 도 규칙을 받은 적 없는 작업이면 첫 호출에서 규칙부터 돌려줍니다. 에이전트가 커밋하면 결과에 규칙이 다시 나오고(`check`), 규칙이 있는 동안에는 `svnwt_task_changelist` 가 규칙과 대조했다는 확인(`rulesChecked`) 없이 작업을 리뷰 대기로 넘기지 않습니다. Copilot 이 읽는 다른 지침 파일(`.github/copilot-instructions.md`, `AGENTS.md` 등)은 *규칙 → 다른 지침 파일* 에 나옵니다.

**SVN 이 바뀌면 svnwt 가 묻습니다** — 백그라운드에서 SVN 을 확인합니다 (working copy 는 1분마다와 VS Code 로 돌아올 때 `svn info` 한 번, 서버는 10분마다). TortoiseSVN 으로 update 하면 SVN 기준을 조용히 다시 읽고, 진행 중인 작업이 옛 기준이면 "새 기준으로 rebase 할까요?" 하고 묻습니다. 서버에 남이 커밋한 것이 있으면 모든 프로젝트를 묶어 svn update 할지 한 번 묻고, 승인하면 update 뒤 진행 중인 작업을 바로 rebase 합니다. 미뤄 둔 새 커밋은 상태 표시줄 *SVN n* 에 개수로만 보입니다. 서버 확인과 질문은 창이 여러 개여도 한 번입니다. 같은 줄을 고쳐 충돌하면 rebase 하지 않고 알려 줍니다. 설정 `svnwt.svnWatch`, `svnwt.svnServerCheckMinutes`. 바로 확인하려면 명령 *SVN 지금 확인*.

**diff 는 보기 전용, 고칠 때만 편집 모드** — 작업 diff 는 읽기 전용으로 열립니다. 고치려면 `Alt+E` (제목줄의 연필 버튼) 로 편집 모드에 들어갑니다: 같은 탭, 같은 줄에서 오른쪽(worktree 파일)을 고칠 수 있고 탭 제목에 *편집* 이 붙습니다. 다시 `Alt+E` (자물쇠 버튼) 를 누르면 저장하고 보기 전용으로 돌아갑니다. 편집 모드는 제목줄 버튼으로 파일을 넘겨도 유지되고, 리뷰 화면에서 새로 연 diff 는 다시 보기 전용입니다. 편집 모드에서는 `Alt+↑/↓` 와 `Alt+Shift+↑/↓` 가 VS Code 기본 동작(줄 이동·줄 복사)이고, 변경·파일 이동은 제목줄 버튼으로 합니다 (이전 변경·이전 파일은 *…* 메뉴). *모든 변경 사항 보기* 에서는 커서가 있는 파일을 편집 모드의 단일 diff 로 엽니다. 보기 전용인 동안 오른쪽은 디스크의 파일을 그대로 보여 주므로 에이전트가 고치는 내용이 바로 반영되지만, 언어 확장 기능(정의로 이동 등)은 편집 모드에서만 동작합니다.

**VS Code Agents 창** — Agents 창에서도 svnwt 가 켜지고 MCP 서버가 그 창의 세션에 등록됩니다 (VS Code 1.148 에서 확인). 그 창에는 확장의 사이드바 뷰와 상태 표시줄이 없어서 작업 트리 대신 명령 *SVN Worktree: 작업 목록* (`Ctrl+Alt+W`) 으로 작업을 고릅니다. 고르면 리뷰 화면이 열리고, 리뷰 화면과 diff 는 그 세션의 *Changes* / *Files* 옆 탭으로 열립니다. diff 의 단축키(`Alt+↑/↓`, `Alt+E`, `Alt+Q`, `Alt+A`, `Esc`)와 알림은 편집기 창과 같습니다. 작업에 대한 요청(`Alt+Q` *질문/수정 지시*, *에이전트에게 맡기기*, 리뷰 반영·충돌 해결 요청, *채팅에서 이어가기*)과 `Alt+A` 첨부는 편집기 창과 같이 지금 보이는 세션의 입력란에 들어갑니다. Agents 창을 열어 둔 채 편집기 창에서 diff 를 볼 때도 같습니다: 편집기 창에서 넣는 내용이 편집기 창의 채팅이 아니라 Agents 창에 보이는 세션의 입력란으로 갑니다. `Alt+A` 는 Agents 창을 앞으로 가져오지 않아 여러 곳을 이어서 첨부할 수 있고, 나머지는 Agents 창이 앞으로 나옵니다. 편집기 창의 채팅을 쓰려면 설정 `svnwt.chatInAgentsWindow` 를 끕니다. worktree 를 작업 영역에 추가하지는 않습니다. 창 제목 표시줄에 그 세션 작업의 버튼을 표시할 수 있습니다 (실험): 세션의 폴더가 작업 worktree 이거나, 프로젝트 의 working copy 이고 열린 작업이 하나이면 *리뷰 열기* 버튼이 보이고 옆의 화살표에 *로컬에 반영*, *커밋 준비* 등 트리의 작업 줄과 같은 명령과 *작업 목록* 이 있습니다. 열린 작업이 없거나 여러 개면 *작업 목록* 버튼만 보입니다. VS Code 제안 API 가 필요하므로 명령 *SVN Worktree: Agents 창 제목 표시줄에 버튼 표시 (실험)* 으로 `argv.json` 에 확장 ID 를 추가한 뒤 VS Code 를 다시 시작해야 합니다.

**작업 이름 변경** — 트리에서 `F2`, 우클릭 *작업 이름 변경…*, 리뷰 화면 제목 옆 ✎. 브랜치와 worktree 폴더 이름은 그대로입니다.

에이전트는 SVN working copy 를 건드리지 않고, 끝난 작업을 "리뷰 대기"로 표시합니다.

**커밋 방법 설정** (`svnwt.commitTool`): `prepare`(기본, 커밋 준비만) · `tortoise`(TortoiseSVN 커밋 창을 직접 띄움) · `vscode`(확인 창에서 바로 커밋) · `ask`. 어느 방법이든 이 작업의 변경만 커밋됩니다. 리뷰 화면의 *다른 방법으로 커밋…*으로 그때그때 고를 수도 있습니다.

**Playwright** — 각 worktree에서 `npm ci` 후 실행합니다. 스크린샷이 남도록 config에 `use: { screenshot: 'on' }`을 두거나 테스트에서 `page.screenshot`을 쓰세요. `test-results/`, `playwright-report/`, `node_modules/`는 작업 커밋에서 자동으로 제외됩니다.

## 에이전트 (`@svnwt`, 작업별 세션)

작업 하나가 에이전트 세션 하나입니다. Claude Code 처럼 작업마다 대화·상태가 따로 관리되고, 여러 작업을 동시에 돌릴 수 있습니다.

- **채팅**: Copilot Chat 에서 `@svnwt 할 일` → 새 작업(worktree)을 만들고 그 안에서 진행합니다. 같은 대화에서 이어서 말하면 같은 작업이 이어집니다.
  `/new` 새 작업으로 시작 · `/continue <번호> <지시>` 기존 작업 이어가기 · `/tasks` 작업 목록
- **채팅에 넘기기**: svnwt는 채팅 세션을 열거나 고르지 않습니다. 리뷰 화면·diff·작업 줄에서 Copilot에게 넘기는 동작(*이 부분 질문/수정 지시* `Alt+Q`, *리뷰 지적 반영 요청*, *에이전트에게 맡기기…*, *Copilot 리뷰 요청*, 충돌 해결)은 지금 열려 있는 채팅의 입력란에 작업·worktree·파일과 줄·리뷰 지적을 넣습니다. 어느 세션에서 보낼지는 채팅에서 정합니다. 입력란에 적어 둔 글이 있으면 svnwt가 넣는 문구로 바뀝니다. *이 부분 채팅에 첨부* (`Alt+A`)는 글을 바꾸지 않고 선택한 줄만 첨부합니다. Agents 창이 열려 있으면 편집기 창에서 넣는 내용은 Agents 창에 보이는 세션의 입력란으로 갑니다 (설정 `svnwt.chatInAgentsWindow`).
- **새 작업 맡기기**: SVN Worktree 트리의 ✨ *에이전트에게 새 작업 맡기기* → 할 일 입력. 작업과 worktree를 만들고 요청을 채팅 입력란에 넣습니다. `svnwt.reviewAskTarget` 이 `background` 면 백그라운드 에이전트가 바로 실행합니다. 입력란에 어느 쪽인지 나옵니다.
- **백그라운드**: `svnwt.reviewAskTarget` 이 `background` 일 때. 요청을 svnwt 입력 상자에서 받아 svnwt의 에이전트가 실행합니다. 트리에 *에이전트 실행 중 / 명령 승인 대기* 가 표시되고, 끝나면 알림이 옵니다. 우클릭 *에이전트에게 지시… / 에이전트 중지*.
  에이전트가 명령을 실행하려고 하면 알림으로 묻습니다 (*실행 / 이 작업에서 항상 허용 / 거부*). 창을 막지 않으므로 다른 작업을 계속 볼 수 있고, 알림이 사라졌으면 트리의 그 작업 행 ✓ 버튼(*에이전트 명령 승인…*)으로 답합니다.
- **안전장치**: 파일 도구는 작업 worktree 밖(SVN 원본, junction 으로 연결된 폴더, `.git`)에 접근할 수 없습니다. `svn commit/revert/update…` 같은 쓰기 명령은 막혀 있고, 명령 실행은 승인 후에만 됩니다 (`svnwt.agent.commandApproval`). SVN 커밋은 항상 사람이 합니다.
- **인코딩**: CP949·UTF-8(BOM)·CRLF 를 파일별로 보존합니다.
- **모델**: 채팅은 채팅 창에서 고른 모델, 백그라운드는 `svnwt.agent.model` (비우면 자동).
- **커스텀 에이전트**: Chat 의 에이전트 선택에서 *SVN Task* (작업 진행) / *SVN Review* (리뷰만) 를 쓸 수도 있습니다 (Copilot 기본 에이전트 + svnwt MCP 도구).
- **Chat 세션 목록 (실험)**: 명령 *SVN Worktree: Chat 세션 목록에 작업 표시 (실험)* → VS Code 재시작. VS Code 제안 API 를 쓰므로 버전에 따라 동작하지 않을 수 있습니다.

## Copilot이 쓰는 MCP 도구

| 도구 | 용도 |
|---|---|
| `svnwt_status` | 시작점. 경로 → 프로젝트/작업/편집 위치, Git·SVN 설치 점검 |
| `svnwt_scope_init` / `svnwt_scope_refresh` | 프로젝트 등록 / SVN 기준 다시 읽기 |
| `svnwt_task_create` / `svnwt_task_list` / `svnwt_task_info` | 작업 생성·조회 |
| `svnwt_task_commit` / `svnwt_task_diff` / `svnwt_task_sync` | 커밋, diff, 최신 SVN 기준으로 rebase |
| `svnwt_task_rename` | 작업 이름 변경 |
| `svnwt_task_review_get` / `svnwt_task_review_submit` | PR 형태 리뷰 |
| `svnwt_task_attach_screenshots` | 테스트 스크린샷·동영상을 리뷰 화면에 첨부 (로컬 사이트 테스트는 작업별 테스트 폴더, worktree 의 Playwright 출력은 자동 수집) |
| `svnwt_test_request` / `svnwt_test_wait` / `svnwt_test_release` / `svnwt_test_queue` | 작업을 로컬(SVN working copy)에 반영해 테스트 요청 (차례 대기, 사용자 확인) / 반영·빌드 결과 기다리기 / 테스트 끝내고 되돌리기 / 큐 보기 |
| `svnwt_live_state` / `svnwt_live_apply` / `svnwt_live_take_back` / `svnwt_live_set` | 자동 반영: 로컬에 반영된 작업과 반영되지 않은 파일 조회 (작업을 주면 로컬 사이트 테스트에 필요한 주소·빌드 상태도) / 작업을 온전히 로컬에 반영 (겹치는 파일을 이 작업 것으로, 사용자가 시키지 않았으면 확인; 내 로컬 변경과 겹치면 항상 확인하고 보관본에 둠) / 로컬에서 빼기 / 켜기·끄기 |
| `svnwt_local_site_set` | 로컬 사이트 주소를 프로젝트 에 저장 (프로젝트 파일에서 찾지 못했을 때) |
| `svnwt_task_changelist` / `svnwt_task_unland` | 리뷰 대기 표시 / changelist 되돌리기 |
| `svnwt_rule_add` / `svnwt_rule_list` | 앞으로 항상 지킬 규칙 저장 / 목록 |
| `svnwt_task_remove` / `svnwt_path_map` | 작업 보관 (worktree 삭제, 커밋 기록 유지) / SVN 경로 ↔ worktree 경로 변환 |

프롬프트: `/mcp.svnwt.start_task`, `/mcp.svnwt.review_task`, `/mcp.svnwt.finish_task`

명령줄에서도 쓸 수 있습니다: `%LOCALAPPDATA%\svnwt\server\svnwt.cmd cli task_list`

## Visual Studio 2026

같은 PC에서 Visual Studio(2022 17.14 이상 / 2026)와 VS Code를 오가며 쓸 수 있습니다. Visual Studio에는 확장을 설치하지 않습니다. Visual Studio의 Copilot Chat이 VS Code와 같은 MCP 서버, 같은 작업 데이터(`%LOCALAPPDATA%\svnwt`)를 쓰므로 한쪽에서 만든 작업이 다른 쪽에 그대로 보입니다. 서버는 VS Code의 런타임으로 실행하므로 VS Code가 설치돼 있어야 합니다 (켜져 있을 필요는 없음).

등록

1. Visual Studio가 설치돼 있고 프로젝트가 있으면 VS Code가 한 번 묻습니다. *등록*을 누르면 사용자 폴더의 `.mcp.json`에 `svnwt` 서버를 추가합니다 (다른 서버 항목은 그대로). 나중에 하려면 명령 *SVN Worktree: Visual Studio Copilot Chat에 svnwt 등록*.
2. Visual Studio를 다시 시작하고 Copilot Chat 에이전트 모드의 도구 목록에서 svnwt를 켭니다. Visual Studio는 새 MCP 서버의 도구를 꺼 둔 채로 추가합니다.

확장을 업데이트하거나 git / svn 경로 설정을 바꾸면 등록 내용도 같이 갱신됩니다.

쓰는 방법

- **요청**: SVN working copy의 솔루션을 연 Visual Studio에서 Copilot Chat에 요청하면 작업(worktree)을 만들고 그 worktree의 솔루션을 새 Visual Studio 창으로 엽니다. Visual Studio의 에이전트는 열려 있는 솔루션 폴더의 파일만 고칠 수 있어서, 수정은 새 창의 Copilot Chat에서 이어서 요청합니다 (예: "작업 #12 진행해줘").
- **변경 확인과 피드백**: "작업 #12 변경 보여줘" → 바뀐 파일을 Visual Studio 비교 창으로 엽니다 (왼쪽 SVN 기준, 오른쪽 작업 파일). 보고 나서 채팅에 고칠 점을 말하면 작업에 반영하고, 앞으로도 지킬 내용은 규칙으로 저장합니다.
- **리뷰**: "작업 #12 리뷰해줘" → 결과가 채팅에 나오고 VS Code 리뷰 화면에도 기록됩니다.
- VS Code에서 만든 작업을 Visual Studio에서 이어가려면 작업 목록에서 작업 우클릭 → *worktree를 Visual Studio에서 열기* (솔루션이 여러 개면 고름).

VS Code에서 하는 것: 리뷰 화면, *로컬에 반영*, *커밋 준비*, 규칙 관리. 에이전트의 로컬 테스트 요청을 허용할지도 VS Code에서 묻습니다. `@svnwt` 에이전트와 백그라운드 에이전트는 Visual Studio에 없습니다. Visual Studio에서 만든 작업의 worktree는 VS Code 작업 영역에 자동으로 추가하지 않습니다.

Visual Studio 전용 도구: `svnwt_task_open` (worktree를 Visual Studio로 열기), `svnwt_task_show_changes` (변경을 비교 창으로 보기). VS Code에는 보이지 않습니다.

Visual Studio의 Copilot이 워크플로를 따르지 않으면 솔루션 폴더의 `.github\copilot-instructions.md`에 `%LOCALAPPDATA%\svnwt\server\copilot-instructions.md` 내용을 넣습니다. Visual Studio 쪽 동작은 Microsoft 문서를 근거로 만들었고, 실제 Visual Studio에서는 아직 검증하지 않았습니다.

## 동작 방식 / 주의

- git 저장소와 worktree는 SVN working copy **밖**(`%LOCALAPPDATA%\svnwt\scopes\<scope>\`)에 만들어집니다. SVN 쪽에 `.git`이나 미버전 파일이 생기지 않습니다. worktree 는 프로젝트 폴더 전체를 작업마다 체크아웃하므로 C: 용량이 부족하거나 빌드가 경로 길이 제한에 걸리면 설정 `svnwt.storageFolder` 로 다른 폴더(예: `D:\svnwt`)를 지정합니다. 이전 버전에서 working copy 옆 `<wc>.svnwt\` 에 만든 프로젝트 는 옮길지 한 번 묻습니다 (명령 *SVN Worktree: 저장 위치 옮기기*).
- 보관한 작업의 worktree 폴더를 다른 프로그램이 쓰고 있어 못 지웠으면, 쓰는 프로그램이 끝난 뒤 백그라운드에서 지웁니다. SVN 커밋이 끝난 작업은 보관할지 묻고, 설정 `svnwt.archiveAfterCommit` 을 `always` 로 두면 묻지 않고 보관합니다.
- `svn-base`는 SVN BASE(pristine) 상태입니다. working copy에서 로컬 수정된 파일은 `svn cat -r BASE` 내용으로 기록합니다.
- 바이트 그대로 보존: CRLF, CP949/UTF-8, `$Id$` 키워드 확장 상태가 SVN과 동일합니다 (`core.autocrlf=false`, `* -text`).
- `svn:ignore`, `svn:global-ignores`는 git exclude로 변환되어 빌드 산출물이 커밋되지 않습니다.
- changelist에는 디렉터리를 넣을 수 없어서, 새 폴더가 생긴 작업은 `--targets` 파일로 커밋 명령을 만듭니다.
- svn:needs-lock 파일은 먼저 `svn lock`이 필요합니다.
- *이 폴더 + 옆 폴더 연결*로 만든 junction은 SVN 원본을 가리킵니다. Copilot 지침에서 그 경로는 편집하지 말라고 안내합니다.

## 개발

```
scripts\build-vsix.cmd             # dist\svn-worktree-<ver>.vsix
test\e2e.js                        # 실제 svnadmin 로컬 저장소로 전체 흐름 검증
scripts\make-demo.cmd              # 데모 SVN 저장소 + 프로젝트 + 예제 작업
scripts\run-scenario.cmd           # 에이전트 3개 동시 작업 시나리오 (MCP)
scripts\run-ui-test.cmd            # 격리 VS Code 를 CDP 로 조작하는 UI 테스트 → docs\ui-test\report.html
test\agent.js                      # 에이전트 루프 (가짜 모델, 실제 SVN 저장소)
test\svn-watch.js, test\notify.js  # 백그라운드 SVN 확인, 지난 알림의 버튼 (VS Code 없이)
test\agents-window.js              # Agents 창 구분·작업 목록 행·세션의 작업·argv.json (VS Code 없이)
test\gitfs-follow.js               # 보기 전용 diff 가 worktree 파일 변경을 따라가는지 (VS Code 없이)
test\chat-attach.js                # 채팅 입력란에 맥락 넣기, 백그라운드 에이전트로 보내기 (VS Code 없이)
test\window-relay.js               # 편집기 창에서 넣는 내용을 Agents 창의 입력란으로 넘기기 (VS Code 없이)
test\participant.js                # @svnwt 채팅 참가자·Chat 세션 목록 등록 (VS Code 없이)
test\viewed.js                     # 확인 / 보류 표시: blob 비교, 새 커밋·rebase 뒤 변경됨 (VS Code 없이)
test\ui\restart-restore.js         # 창 다시 로드·확장 다시 시작 뒤 리뷰·diff 탭, 첫 작업 흐름
test\ui\diff-readonly.js           # 작업 diff 보기 전용·편집 모드, 업그레이드 직후의 diff 탭·단축키
test\ui\viewed.js                  # 확인 / 보류 표시: 리뷰 화면, diff 의 블록 Space / Shift+Space / 우클릭 / 줄 번호 클릭, Alt+Enter, 변경됨, 모두 확인한 뒤 리뷰 닫기
test\local-apply.js                # 로컬 반영: 빼 두기·그대로 두기·되돌리기, 빌드 찾기 (VS Code 없이)
test\local-merge.js                # 로컬 반영의 합쳐서 반영: 합치기·충돌·되돌리기·커밋 준비 (VS Code 없이)
test\live.js                       # 자동 반영: 여러 작업 반영, 겹치는 파일 고르기, 내 변경과 겹치는 파일, 한 작업만 반영, 직접 고친 파일, SVN에서 revert한 파일, 변경이 없을 때 svn 실행 0회, 로컬 반영 중 멈춤 (VS Code 없이)
test\live-cost.js                  # 자동 반영 비용: 변경이 없으면 git·svn 실행 0회, 고친 작업만 git 2회 (VS Code 없이)
test\live-ui.js                    # 자동 반영 화면 쪽: worktree 감시, 충돌 알림, 로컬 반영 화면의 동작 (프로젝트 하나 / 전체), 끄기 (가짜 VS Code)
test\ui-copy.js                    # UI 문구: 사용법 설명("누르면 …", "… 여기에 표시됩니다")이 없는지
test\live-agent.js                 # 자동 반영을 에이전트가 조작: 조회, 전환 확인, 빼기, 켜기·끄기, 창이 없을 때 (가짜 VS Code)
test\ui\live-board.js              # 로컬 반영 화면: 실제 VS Code 에서 파일 고르기, 한 작업만 반영, 내 변경 되돌리기, 빼기 (숨긴 데스크톱)
test\live-commit.js                # 자동 반영 중 커밋: 작업별 changelist, 자동 커밋 준비됨, 겹치는 파일 고르기, SVN 커밋 감지, 뒤처진 작업 (VS Code 없이)
test\ui\live-commit.js             # 자동 반영 중 커밋: 실제 VS Code 에서 자동 커밋 준비됨, 겹치는 파일 질문, svn 커밋 감지, rebase 필요 (숨긴 데스크톱)
test\upgrade.js [ref]               # 이전 버전(git ref)이 만든 데이터를 현재 코드가 이어받는지
test\ui\upgrade-ext.js old.vsix new.vsix  # 설치본 위에 새 vsix 를 덮어 설치하는 업그레이드
```

구성: `src/core`(SVN·git 로직), `src/mcp`(의존성 없는 stdio MCP 서버), `src/agent`(에이전트 루프·도구·채팅 참가자), `src/ext`(VS Code 확장).
