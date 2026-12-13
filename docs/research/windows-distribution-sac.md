# Windows 배포와 Smart App Control (2026-12-13, P0)

## 문제
v0.10.0 `setup.cmd`가 Smart App Control(SAC)에 차단됨(사용자 실사용, 체크리스트 J 실패).
SAC는 인터넷에서 받은 `.bat/.cmd/.ps1/.js/.vbs/.lnk` 등 40개 확장자를 무조건 차단하고 예외 버튼이 없다.
실행 코드(EXE/DLL/MSI)는 Microsoft 신뢰 루트에 연결된 서명 또는 클라우드 평판이 있어야 통과한다.
- https://support.microsoft.com/en-us/topic/smart-app-control-has-blocked-an-app-with-a-dangerous-file-extension-60343058-66f2-4548-b978-e484e13abe89
- https://textslashplain.com/2026/04/28/smart-app-control/

금지(사용자 지시): SAC·보안 기능 끄기, 다운로드 표시(MotW) 제거·차단 해제 안내, 관리자 권한 강제, 승인 없는 결제.

## 선택지 비교
| 방식 | 비용 | SAC | 확장 자동 업데이트 | 사용자 개입 | 판단 |
|---|---|---|---|---|---|
| A. 서명된 `node.exe`로 `.mjs` 실행(`.cmd` 제거) | 무료 | `.mjs`는 차단 목록 밖, node.exe는 OpenJS 서명 → 통과 예상(**Windows 미검증**) | 로컬 도구 + 확장 자가 재로드(v0.9.0) | Node 설치 1회 + 명령 1줄 + 압축해제 확장 로드 1회 | 즉시 적용(무료 임시안) |
| B. MSIX + Microsoft Store(개인 개발자 무료, Store가 무료 서명) | 무료 | Store 앱은 신뢰됨 | 도구 자체는 Store가 갱신. 확장은 여전히 압축해제 로드 | Store 설치 1회 + 확장 로드 1회 | 비권장(아래) |
| C. Chrome 웹 스토어 미등록(unlisted)/비공개 | 1회 US$5 | 해당 없음(브라우저 내부 설치) | Chrome 공식 자동 업데이트 | 링크에서 "추가" 1회 | **권장(결제 승인 필요)** |
| D. Edge 부가 기능 스토어 | 무료 | 해당 없음 | Edge 공식 자동 업데이트 | Edge 사용자만 | Edge용 보조안 |

### B(MSIX)를 권장하지 않는 이유
- Store 개인 개발자 등록과 MSIX 서명은 무료(https://blogs.windows.com/windowsdeveloper/2025/09/10/free-developer-registration-for-individual-developers-on-microsoft-store/).
- 하지만 도구가 Node 런타임을 포함해야 하고, MSIX 앱의 AppData 쓰기는 기본 가상화되어 Chrome이 볼 수 없다. 해제하려면 제한 기능 `unvirtualizedResources`가 필요해 심사 부담이 크다(https://learn.microsoft.com/en-us/windows/msix/desktop/flexible-virtualization).
- "다른 프로그램(Chrome)이 실행할 코드를 내려받아 설치"하는 앱은 Store 정책(코드 다운로드·실행 관련 조항) 심사에서 거절 위험이 있다. 확정 판단은 정책 원문 확인 필요.
- 무엇보다 Chrome은 프로그램이 확장을 로드하게 두지 않으므로, 압축해제 로드 1회와 개발자 모드 경고가 그대로 남는다. 결국 C보다 개입이 많다.

### C(Chrome 웹 스토어) 세부
- 등록비: 계정당 1회 US$5, 연회비·항목당 비용 없음(https://developer.chrome.com/docs/webstore/register).
- 공개 범위: Public / Unlisted(링크 아는 사람만) / Private(지정한 Google 계정·그룹만)(https://developer.chrome.com/webstore/cws-dashboard-distribution). 개인 사용은 Private 또는 Unlisted.
- 자동 업데이트: Chrome이 스토어 버전을 주기적으로 받아 적용. 로컬 업데이트 도구가 필요 없어진다.
- 심사: 공개 저장소의 코드·권한 설명, 개인정보 처리 고지 필요. 권한은 지금과 동일(확대 없음).

## 확장 ID·데이터 이전 (C 선택 시)
- 스토어 ID는 스토어가 정한다. 현재 `key`로 고정한 개발용 ID(`nhpklcbloldfeobacdhhokdiokoolfce`)는 스토어에서 유지할 수 없다. 공식 문서는 반대로 "스토어 항목의 공개키를 개발용 manifest에 넣어" 같은 ID를 쓰는 방법만 안내한다(https://developer.chrome.com/docs/extensions/reference/manifest/key).
- 스토어 업로드 ZIP에는 `key` 필드를 넣으면 안 되므로 스토어용 빌드에서 제거한다.
- 따라서 **첫 업로드 후 그 공개키로 저장소 `key`를 교체**하면 이후 개발판·스토어판·업데이트 도구가 모두 같은 새 ID를 쓴다.
- `chrome.storage`는 ID별로 분리되어 자동으로 넘어가지 않는다. 이전 방법 두 가지:
  1. (이미 있음) v0.10.0 백업 파일 내보내기 → 스토어판에서 복원(병합). 이미지 포함 선택 가능.
  2. (추가 구현안) 기존판이 `chrome.runtime.sendMessage(<스토어 ID>)`로 백업 데이터를 넘기고, 스토어판은 `onMessageExternal`에서 **발신자 ID가 기존 개발판 ID일 때만** 받아 같은 검증(parseBackup)으로 병합. 같은 PC·같은 브라우저 안의 확장 간 메시지라 네트워크 전송·권한 추가 없음. 끝나면 기존판 제거 안내.
- SnapPrompt: 반환 허용 목록에 스토어 ID를 **추가**(기존 ID는 이전 기간 동안 유지). ack v1 프로토콜은 그대로.
- IdeaDock 등 다른 로컬 연동도 확장 ID를 쓰는 곳은 같은 방식으로 추가.

## 권장 구조(사용자 개입 최소)
1. 지금(무료): `.cmd` 없이 `node agentdock-update.mjs setup` 한 줄로 설치. 예약 작업도 `node.exe`가 `.mjs`를 직접 실행(이번 변경). Windows에서 SAC 통과 여부 확인 필요.
2. 승인 후: Chrome 웹 스토어 Private 등록(US$5 1회) → 새 ID로 `key` 교체 → 확장 간 1회 자동 이전 → SnapPrompt 허용 목록 추가 → 이후 설치·업데이트는 Chrome이 담당, 로컬 도구는 개발용으로만 유지.
3. Edge 사용자는 Edge 부가 기능 스토어(무료) 병행 가능(별도 승인).
