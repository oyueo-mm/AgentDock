# AgentDock

Claude Code 웹 세션의 **작업 완료**와 **승인·응답 요청**을 감지하고, 시스템 알림과 효과음으로 알려 주는 Chrome/Edge 확장 프로그램입니다.
여러 프로젝트와 AI 세션을 오가는 1인 개발자의 대기 시간과 맥락 전환을 줄이는 것이 목표입니다.

> 현재 버전은 **v0.2.0** 입니다. Windows Chrome 실사용에서 다른 프로젝트 응답 대기 알림, 시스템 알림, 효과음, 세션 이동이 확인되었습니다. 검증 항목은 [docs/verification/manual-checklist.md](docs/verification/manual-checklist.md)를 참고하세요.

## 설치 (Windows Chrome / Edge, 개발자 모드)

1. [Releases](https://github.com/oyueo-mm/AgentDock/releases) 또는 PR의 CI 아티팩트에서 `agentdock-x.y.z.zip`을 내려받아 압축을 풉니다.
2. `chrome://extensions` (Edge: `edge://extensions`) → **개발자 모드** 켜기 → **압축해제된 확장 프로그램 로드** → 압축을 푼 폴더 선택.
3. claude.ai/code 탭을 하나 열어 두세요(다른 탭을 보고 있어도 됩니다).
4. 툴바의 AgentDock 아이콘을 누르면 사이드 패널이 열립니다. **알림·소리 → 완료음/승인음/알림 테스트**로 소리와 Windows 알림을 확인하세요.
5. (권장) claude.ai 설정 → 일반 → 알림을 켜 두면, claude.ai가 직접 보내는 알림 신호도 함께 활용해 더 정확해집니다.

## 작업 공간 (v0.4.0)

- **지금 할 일**: 승인·응답 대기(오래 기다린 순) → 오류 → 미확인 완료 → 대기열이 준비된 프로젝트 순으로 패널 상단에 추천합니다. 모두 정상 작업 중이면 아무것도 띄우지 않습니다.
- **명령 팔레트**: 패널에서 `Ctrl+K`. 프로젝트별 Claude·ChatGPT·Codex·GitHub·Preview 열기, 다음 확인할 작업, 알림 일시 중지 등을 검색해 실행합니다.
- **빠른 전환**: '프로젝트 링크'에 ChatGPT 대화·GitHub·Preview 주소를 등록하면 세션 줄에 버튼이 생깁니다. AgentDock이 연 탭이 있으면 새 탭 대신 그 탭으로 이동합니다(추가 권한 없이 동작하도록 AgentDock이 연 탭만 기억).
- **지시문 대기열**: AI가 작업하는 동안 다음 지시를 프로젝트별로 준비합니다. '복사'를 누르면 현재 Claude 탭이 대상 프로젝트인지 먼저 확인하고, 다르면 경고만 하고 복사하지 않습니다. 자동 전송은 하지 않습니다. 완료 알림에 "다음 지시문 N개 준비"가 표시됩니다.
- **단축키**: `Alt+Shift+A` 패널 열기, `Alt+Shift+N` 지금 확인할 세션으로 이동 (`chrome://extensions/shortcuts`에서 변경).

## 업데이트 (설정 유지)

새 ZIP을 **기존 폴더에 덮어쓰고** 확장 페이지에서 AgentDock의 새로고침(↻)을 누르세요. 확장 ID가 고정(`nhpklcbloldfeobacdhhokdiokoolfce`)되어 있어 다른 폴더에 다시 설치해도 설정과 기록이 유지됩니다. (v0.1.0에서 올릴 때만 한 번 초기화됩니다.)

**새 버전 알림**: 6시간마다 이 저장소의 공개 릴리스 목록을 확인해(토큰 없음, 개인정보 전송 없음) 새 버전이 있으면 한 번 알리고 패널 상단에 표시합니다. 패널 하단 '업데이트 확인'으로 바로 확인할 수도 있습니다. 자동으로 내려받거나 실행하지 않습니다.

## 알림 제어

- **일시 중지**: 패널 상단 → 30분 / 1시간 / 3시간 / 내일 아침까지. 감지와 기록은 계속됩니다.
- **프로젝트별 알림**: 세션 줄의 종 아이콘을 누를 때마다 🔔 전체 → ❗ 승인·응답만 → 🔕 끔 (기록만).
- **효과음 겹침 방지**: 여러 알림이 동시에 와도 소리는 하나만, 더 급한 소리(승인 > 오류 > 완료)가 우선합니다.
- **재알림**: 승인·응답 대기가 해결되지 않으면 설정 간격(기본 3분)마다 최대 5번 다시 알립니다.

## 동작 방식

| 신호 | 내용 | 신뢰도 |
| --- | --- | --- |
| 사이드바 상태 | claude.ai/code 왼쪽 사이드바의 프로젝트 `실행 중` / `응답을 기다리고 있습니다` 표시 → **탭 하나로 모든 프로젝트 감시** | 높음 (실제 화면 라벨 확인) |
| 페이지 알림 | claude.ai가 스스로 띄우는 웹 알림을 관찰(차단·변경 없음)하고 문구로 상태 분류 | 높음 |
| DOM 규칙 | 중지 버튼, 승인/거부 버튼, 한도·오류 배너의 **버튼 라벨/역할만** 확인 | 중간 |
| 탭 수명주기 | 탭 닫힘·절전(discard)·동결·하트비트 끊김 → `연결 끊김`/`확인 불가` | 높음 |

- 대화 내용은 저장하거나 전송하지 않습니다. 외부 요청은 업데이트 확인(공개 릴리스 목록 조회) 하나뿐입니다.
- 권한: `notifications, storage, offscreen, alarms, sidePanel, scripting` + 호스트 `https://claude.ai/*` 만 사용합니다. ([권한 정책](docs/policies/permissions.md))
- 확실하지 않은 상태는 `확인 불가`로 표시하고, 탭 닫힘을 `완료`로 판단하지 않습니다.

## 개발

```bash
npm ci
npm run check      # 타입 검사 + 단위 테스트 + 빌드 + 권한 검사
npm run test:e2e   # 빌드된 확장을 Chrome에 로드해 가상 페이지로 E2E (CHROME_PATH=Chrome for Testing)
npm run zip        # release/agentdock-<version>.zip
```

문서: [로드맵](docs/MASTER-ROADMAP.md) · [기술 조사](docs/research/phase0-detection.md) · [결정 기록](docs/DECISIONS.md) · [보안·개인정보](docs/policies/security-privacy.md)

라이선스: 미정 (결정 전까지 별도 라이선스 없음).
