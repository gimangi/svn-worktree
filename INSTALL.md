# SVN Worktree (svnwt) 설치 가이드

## 요구 사항

| 항목 | 버전 / 조건 |
|---|---|
| OS | Windows 10/11 |
| VS Code | 1.101 이상 (1.139.1 기준으로 작성) |
| GitHub Copilot Chat | Agent 모드 사용 가능, **MCP 서버 사용 허용** (조직 정책 `chat.mcp.access` 가 `none` 이면 Copilot 이 svnwt 도구를 쓰지 못합니다. 트리·리뷰·커밋 준비는 그래도 동작) |
| Git for Windows | 2.30 이상 (`git --version`) |
| SVN 명령줄 클라이언트 | TortoiseSVN 설치 시 *command line client tools* 포함 (`svn --version`) |
| Node.js | 필요 없음 (VS Code 내장 런타임 사용) |

Git / SVN 이 PATH 나 기본 위치에 없으면 설정 `svnwt.gitPath`, `svnwt.svnPath` 에 exe 경로를 지정합니다.

## 설치

```powershell
code --install-extension svn-worktree-0.5.32.vsix
```

또는 VS Code 확장 보기 → `...` → *VSIX에서 설치…* → `svn-worktree-0.5.32.vsix`. 설치 후 VS Code 를 재시작합니다.

> **주의**: `.vsix` 파일을 더블클릭하면 Visual Studio 의 *VSIX Installer* 가 열립니다 ("올바른 VSIX 패키지가 아닙니다" 등). 이 확장은 VS Code 용이므로 위 두 방법 중 하나로 **VS Code 에서** 설치하세요.
의존 패키지가 없어 오프라인 환경에서도 그대로 설치됩니다.

## 설치 확인

1. 활동 표시줄에 **SVN Worktree** 아이콘이 보입니다.
2. 명령 팔레트 → `SVN Worktree: 환경 점검 (Git / SVN)` → Git / svn 버전이 표시되면 정상.
3. Copilot Chat(Agent 모드) → 도구(🔧) 목록에 **SVN Worktree** MCP 서버가 있습니다.

## 자동 업데이트 (팀 배포)

내부망에서 마켓플레이스 없이 팀 SVN 저장소의 폴더로 새 버전을 배포할 수 있습니다. 서버는 따로 필요 없습니다.

1. 배포 담당자가 저장소 루트에 `svnwt.config.json` 을 만듭니다 (`.gitignore` 에 있어 공개 저장소에는 올라가지 않음).
   ```json
   { "updateUrl": "https://svn.example.com/repos/tools/extensions", "updateName": "team.svnwt" }
   ```
2. `scripts\build-vsix.cmd` (또는 `build-release.cmd`) 로 빌드하면 이 파일이 VSIX 안에 들어갑니다. 빌드 출력에 포함된 URL이 표시됩니다. 넣지 않으려면 `--public` 을 붙입니다.
3. 버전마다 `<updateName>-<버전>` 폴더를 만들어 VSIX 하나를 넣고 커밋합니다. 예: `extensions/team.svnwt-0.5.33/svn-worktree-0.5.33.vsix`. 폴더 안 VSIX 파일 이름은 상관없습니다. 가장 높은 버전 폴더가 업데이트 대상이고, 이름이 `<updateName>-` 로 시작하지 않는 폴더(다른 확장)는 보지 않습니다.
   - `updateName` 을 빼면 `svn-worktree-<버전>`, `gimangi.svn-worktree-<버전>` 폴더를 봅니다.
   - 폴더 없이 `svn-worktree-<버전>.vsix` 를 `updateUrl` 바로 아래에 두는 이전 방식도 됩니다.

팀원은 이 기능이 들어간 VSIX 를 처음 한 번만 직접 설치합니다. 그 뒤로는 VS Code 를 시작하고 30초 뒤, 그리고 4시간마다 확장이 그 폴더를 확인해 새 버전을 설치하고 *다시 로드* 를 묻습니다.
SVN 체크아웃은 필요 없습니다 (`svn list` / `svn export` 로 URL 을 직접 읽음). 인증은 TortoiseSVN 등에 저장된 SVN 자격 증명을 쓰고, 비밀번호를 묻지 않습니다.
폴더가 없거나 svn 이 없거나 URL 에 접근할 수 없으면 알림 없이 넘어갑니다 (이유는 출력 창 *SVN Worktree* 에 남음). 바로 확인하려면 명령 *SVN Worktree: 업데이트 확인* 을 실행하면 결과가 표시됩니다.

확장 ID 는 `gimangi.svn-worktree` 입니다 (0.5.16 까지는 `svnwt.svn-worktree`). 이전 ID 의 확장이 설치된 PC 에 새 VSIX 를 설치하면, 새 확장이 시작할 때 이전 확장을 제거하고 *다시 로드* 를 묻습니다. 작업·scope·`svnwt.*` 설정은 그대로입니다.

## SVN 커밋

기본값(`svnwt.commitTool` = `prepare`)은 "커밋 준비"만 합니다.
작업 리뷰 화면 → **커밋 준비** → TortoiseSVN 커밋 창을 직접 열면 그 작업의 파일만 체크돼 있고, 커밋 메시지는 클립보드에 있습니다.
커밋이 끝나면 자동으로 원상 복구되고, 커밋을 그만두면 **커밋 준비 취소** 를 누릅니다.

## 만드는 파일 / 폴더

| 위치 | 내용 |
|---|---|
| `%LOCALAPPDATA%\svnwt\scopes\<scope>\` (설정 `svnwt.storageFolder` 로 다른 폴더 지정 가능) | git 저장소(`repo.git`), 작업별 worktree(`wt\`), 작업 기록 |
| `%LOCALAPPDATA%\svnwt\` | scope 목록, MCP 서버 사본(Visual Studio 연동용) |
| `%USERPROFILE%\.mcp.json` 의 `servers.svnwt` | Visual Studio 의 Copilot Chat 이 읽는 MCP 서버 등록 (Visual Studio 가 있고 *등록* 을 눌렀을 때만). 파일의 다른 내용은 건드리지 않음 |
| `%TEMP%\svnwt-diff\` | Visual Studio 비교 창에 보여 주는 SVN 기준 파일 사본 (이틀 뒤 정리) |
| `%APPDATA%\Code\User\prompts\svnwt.instructions.md`, `svnwt-task.agent.md`, `svnwt-review.agent.md` | Copilot 지침과 커스텀 에이전트 (설정 `svnwt.installCopilotInstructions` 로 끌 수 있음) |

SVN working copy 안에는 아무것도 만들지 않습니다 (`.git` 없음).

## 보안 참고

- 확장은 자체적으로 네트워크 통신을 하지 않습니다. Git / SVN 이 없을 때 안내 버튼을 누르면 설치 페이지를 브라우저로 여는 것과, 팀 빌드(`svnwt.config.json` 포함)에서 `svn list` / `svn export` 로 업데이트 폴더를 읽는 것이 전부입니다.
- `svn commit` 은 사람이 커밋할 때만 실행됩니다 (Copilot 도구·@svnwt 에이전트에는 SVN 커밋 기능이 없고, svn 쓰기 명령은 차단).
- @svnwt 에이전트는 VS Code 의 Copilot 언어 모델 API(`vscode.lm`)만 사용합니다. 별도 서버·키가 필요 없습니다.
- 소스: `svnwt-0.5.32-source.zip` (JavaScript, 빌드 단계·외부 패키지 없음). 체크섬: `SHA256SUMS.txt`.

## 문제 해결

- **"잠금 대기 시간 초과"**: 같은 scope 에서 오래 걸리는 작업(SVN 기준 읽기, changelist 반영)이 진행 중이라는 뜻입니다. 메시지에 진행 중인 작업과 경과 시간이 나옵니다.
  진행 중인 작업이 없는데 계속되면 명령 *SVN Worktree: 잠금 상태 확인/해제* 로 남은 잠금을 해제하세요 (VS Code 가 비정상 종료돼 남은 잠금은 0.3.3 부터 자동으로 풀립니다).
- **"window terminated unexpectedly (code -536870904)"**: VS Code 창의 메모리가 약 4GB 가 되어 강제 종료된 것입니다. 메모리는 몇 시간에 걸쳐 쌓이고, 종료는 diff 를 여는 것처럼 메모리가 더 필요한 순간에 일어납니다. svnwt 는 창 메모리가 `svnwt.memoryWarnMB`(기본 3000MB)를 넘으면 *창 다시 로드* 를 권합니다. 2분마다 확인하고, 100MB 이상 바뀌었거나 10분이 지나면 `%LOCALAPPDATA%\svnwt\memory.log` 에 창별 메모리와 열린 탭·diff 수를 남깁니다. 지금 값은 명령 *SVN Worktree: VS Code 창 메모리 확인* 으로 볼 수 있습니다.
- **느린 SVN 기준 읽기**: *잠금 상태 확인/해제* 에 마지막 기준 읽기의 단계별 시간(svn status, 파일 해시)이 표시됩니다. scope 를 작업에 필요한 폴더로 좁히면 빨라집니다.

## 제거

1. 확장 보기에서 *SVN Worktree (svnwt)* 제거
2. 필요하면 위 표의 폴더/파일 삭제 (작업 worktree 와 기록이 지워집니다)

## Visual Studio 2026 (선택)

Visual Studio 에는 따로 설치하는 것이 없습니다. Visual Studio 가 있는 PC 에서 scope 를 등록해 두면 VS Code 가 한 번 묻고(*등록*), 사용자 폴더의 `.mcp.json` 에 `svnwt` 서버를 추가합니다. 명령 `SVN Worktree: Visual Studio Copilot Chat에 svnwt 등록` 으로 직접 할 수도 있습니다.
등록한 뒤 Visual Studio 를 다시 시작하고 Copilot Chat 에이전트 모드의 도구 목록에서 svnwt 를 켭니다. 쓰는 방법은 README 의 *Visual Studio 2026* 을 보세요. 실제 Visual Studio 에서는 아직 검증하지 않았습니다.

제거할 때는 `%USERPROFILE%\.mcp.json` 의 `servers.svnwt` 항목을 지웁니다.
