# AgentDock 업데이트 도구 (로컬, 무료)

압축 해제한 폴더로 설치한 AgentDock을 한 줄로 안전하게 업데이트합니다. Node.js 18 이상이 필요하고, 추가 설치는 필요 없습니다.

## 처음 한 번: 터미널에서 명령 1줄
Windows 11의 Smart App Control은 인터넷에서 받은 `.cmd`(setup.cmd 포함)를 차단합니다. 보안 기능을 끄거나 파일 차단을 해제하지 말고, 서명된 Node로 실행하세요.
0. Node.js가 없으면 터미널에서 `winget install -e --id OpenJS.NodeJS.LTS` (서명된 공식 설치 파일. Windows가 설치 확인 창을 띄울 수 있으며 승인은 사용자가 선택, 설치 후 터미널을 새로 엽니다).
1. 압축 푼 `agentdock-updater` 폴더에서 빈 곳을 우클릭 → **터미널에서 열기** → `node agentdock-update.mjs setup`
   (Smart App Control이 꺼진 PC에서는 `setup.cmd` 더블클릭도 같은 일을 합니다.)
2. 이미 AgentDock을 쓰고 있으면 그 폴더 경로를 붙여넣고, 처음이면 Enter만 누르세요. 기존 폴더를 쓰면 설정·기록이 그대로입니다.
3. 처음 설치라면 확장 폴더 경로가 **클립보드에 복사**되고 Chrome 확장 프로그램 페이지가 열립니다. Chrome은 프로그램이 확장을 대신 설치하는 것을 허용하지 않으므로 이 단계만 직접 합니다:
   **개발자 모드 켜기 → 압축해제된 확장 프로그램 로드 → 폴더 창 주소칸에 Ctrl+V → 폴더 선택**
4. 매일 자동 업데이트 확인을 등록할지 묻습니다(권한이 바뀌는 업데이트는 자동 적용하지 않음).

도구는 `%LOCALAPPDATA%\AgentDock\tool`에 복사되어, 내려받은 폴더를 지워도 됩니다. 같은 명령을 다시 실행하면 업데이트만 합니다. 예약 작업도 `.cmd`가 아니라 `node.exe`가 `agentdock-update.mjs`를 직접 실행합니다.

## 업데이트
```
node "$env:LOCALAPPDATA\AgentDock\tool\agentdock-update.mjs" update      # PowerShell(기본 터미널)
node "%LOCALAPPDATA%\AgentDock\tool\agentdock-update.mjs" update         # 명령 프롬프트
```
1. GitHub Releases(공개, 토큰 없음)에서 최신 **안정 버전**(태그 `vX.Y.Z`)을 찾습니다.
2. ZIP을 받아 **SHA-256**을 GitHub가 제공하는 digest와 릴리스의 `SHA256SUMS` 둘 다와 비교합니다. 하나라도 다르면 중단합니다.
3. 압축을 검사합니다: 폴더 밖 경로, 심볼릭 링크, 손상(CRC) 항목은 거부합니다. manifest는 이름, MV3, 버전, **확장 key**가 같아야 합니다(key가 다르면 데이터를 잃기 때문입니다).
4. **권한·보안 정책이 바뀌면** 바뀐 내용을 보여 주고 `yes`를 입력할 때만 진행합니다. `--non-interactive`(예약 실행)에서는 보류하고, 확장 패널에도 알립니다.
5. 현재 폴더를 `backups\`에 **백업**합니다(최근 3개 보관).
6. 준비 폴더에 풀어 확인한 뒤 폴더를 교체하고, 다시 확인합니다. 어느 단계든 실패하면 **이전 파일로 자동 롤백**합니다.
7. 실행 중인 AgentDock이 1분 안에(사이드 패널을 열면 바로) 새 파일을 알아채고 **스스로 다시 로드**합니다. 열린 Claude 탭에는 다시 연결되고, 설정·대기열·알림 기록·SnapPrompt 이미지는 그대로입니다.

## 기타 명령
- `check`: 새 버전이 있는지만 확인합니다.
- `status`: 설치 폴더, 버전, 백업 목록을 보여 줍니다.
- `rollback`: 현재와 다른 버전의 가장 최근 백업으로 되돌립니다. 되돌릴 버전의 권한이 더 넓으면 확인을 받습니다. 되돌린 버전은 이후 업데이트에서 건너뛰고, 다시 받으려면 `update --allow <버전>`을 씁니다. 백업은 버전마다 1개씩, 최근 3개 버전만 남깁니다.

## 자동 실행 (선택)
Windows 작업 스케줄러에 매일 실행을 등록하는 예입니다. 권한이 바뀌는 업데이트는 자동으로 적용되지 않습니다.
```
schtasks /Create /SC DAILY /ST 09:00 /TN "AgentDock Update" /TR "\"%LOCALAPPDATA%\AgentDock\tool\agentdock-update.cmd\" update --non-interactive"
```

## 하지 않는 일
- 브라우저 보안 설정을 바꾸지 않고, Chrome 프로필이나 로그인 정보, 쿠키에 접근하지 않습니다.
- GitHub 공개 릴리스 외의 주소에서는 받지 않고(리디렉션도 GitHub 도메인만 허용), 사용자 정보도 보내지 않습니다.
- 받은 파일은 실행하지 않고 확장 폴더에만 씁니다. 실행은 Chrome이 확장을 로드할 때 합니다.

종료 코드: 0 성공·최신, 1 실패(롤백됨), 2 사용법, 3 사용자 확인 필요, 4 검증 실패.

## 빌드 출처 증명 (v0.16.2~)
설치 전에 GitHub 공식 검증기 `gh attestation verify`로 이 저장소의 `release.yml`이 GitHub 실행기에서 main 또는 해당 버전 태그로 빌드한 파일인지 확인합니다. 증명 없음·검증 실패·GitHub CLI 없음(또는 2.60 미만)이면 설치하지 않습니다. GitHub CLI는 무료이고 로그인이 필요 없습니다: `winget install --id GitHub.cli -e`. 도구는 토큰 환경변수를 지우고 빈 gh 설정 폴더로 실행해 저장된 로그인도 쓰지 않습니다. 설치 없이 확인만: `node agentdock-update.mjs verify`.
