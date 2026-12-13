# AgentDock 업데이트 도구 (로컬, 무료)

압축 해제한 폴더로 설치한 AgentDock을 한 줄로 안전하게 업데이트합니다. Node.js 18 이상이 필요하고, 추가 설치는 필요 없습니다.

## 처음 한 번
```
agentdock-update.cmd install --dir "%LOCALAPPDATA%\AgentDock\extension"
```
그다음 Chrome `chrome://extensions`에서 **개발자 모드**를 켜고, **압축해제된 확장 프로그램 로드**로 위 폴더를 한 번 선택합니다.
이미 다른 폴더에 설치했다면 `install` 대신 `update --dir <그 폴더>`를 실행하면 됩니다. 폴더는 기억되고, 확장 ID가 같아 설정과 기록이 유지됩니다.

## 업데이트
```
agentdock-update.cmd update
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
- `rollback`: 마지막 백업으로 되돌립니다. 되돌릴 버전의 권한이 더 넓으면 확인을 받습니다.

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
