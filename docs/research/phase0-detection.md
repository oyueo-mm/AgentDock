# Phase 0 기술 조사 — Claude Code 웹 상태 감지 (2026-12-12)

## 결론 요약
- **공식 API 없음**: Claude Code 웹 세션 상태(작업 중/완료/승인 대기)를 외부에 알려주는 공개 API·웹훅·확장 연동 방식은 확인되지 않았다. 관련 기능 요청이 Anthropic 이슈 트래커에 열려 있다(완료 알림, 탭에 상태 표시 등).
- 기존 "Claude Code Notifier", "Okan" 등 확장은 **CLI 훅 + 로컬 서버(localhost)** 방식으로 CLI 세션만 다룬다. 웹 세션(클라우드 컨테이너)에는 적용 불가.
- 따라서 허용 범위 내 현실적 방법은 **사용자 본인 탭 안에서의 관찰**이다:
  1. **페이지 자체 웹 알림 관찰** — claude.ai 설정에 "알림" 토글이 있다. 페이지가 `Notification`/`showNotification`을 호출할 때 MAIN world에서 호출을 그대로 통과시키며 제목/본문만 로컬 분류. 가장 신뢰도 높은 신호(페이지가 스스로 "사용자에게 알릴 일"이라고 판단한 시점). 알림 권한을 위조하지 않으므로, 사용자가 claude.ai 알림을 허용해야 동작.
  2. **DOM 규칙** — 중지 버튼 존재=작업 중, 승인/거부 버튼=승인 대기, 한도/오류 배너. 버튼 라벨/역할만 보고 대화 본문은 읽지 않는다. 실제 DOM은 로그인 환경에서 확인 필요(규칙은 진단 패널로 튜닝).
  3. **탭 수명주기** — `tabs.onRemoved`, `discarded`, 페이지 `freeze`, 하트비트 소실 → `disconnected`/`unknown`.
- 범위 밖으로 둔 방법: 인증 쿠키로 내부 API 폴링(비공개 API·토큰 사용 → 금지), 레포 `.claude/settings.json` 훅으로 외부 서버 호출(외부 전송·서버 필요 → 사용자 승인 필요, 대안으로 보류), 화면 캡처/OCR(과도).

## 실제 claude.ai 화면 관찰 (Claude in Chrome, 2026-12-12)
- **사이드바가 모든 프로젝트 상태를 노출**: 프로젝트 링크 접근 이름에 `실행 중` / `N개 스레드가 내 응답을 기다리고 있습니다`가 붙는다. claude.ai/code 탭 하나만 열려 있으면 백그라운드 프로젝트까지 감시 가능 → `src/adapters/claude-code-web/sidebar.ts`로 구현(신호 중 가장 실용적).
- 작업 중 스레드 패널의 중지 버튼 라벨은 `중지`(기존 DOM 규칙과 일치).
- 사용량 버튼 라벨에 주간 사용률과 초기화 시각이 표시된다 → 그대로 표시만 하고 토큰 수로 환산하지 않는다.
- Claude 자체 사이트에서는 Claude in Chrome의 JavaScript 실행이 자동 모드에서 차단된다. 접근성 트리 읽기·스크린샷만 사용했다.
- 주의: 프로젝트 스레드 화면에는 본문(프로젝트 채팅)과 우측 스레드 패널 두 개의 입력창이 있다. 페이지 감지기의 중지 버튼이 어느 쪽 것인지 구분 필요(사용자 검증 항목).

## 브라우저 API 검증 결과 (Chrome for Testing 158, headless, 가상 페이지 E2E)
| 항목 | 결과 |
| --- | --- |
| MV3 서비스 워커 + `storage.local` 상태 영속 | 동작. 모든 쓰기를 직렬화해 SW 재시작에도 유실 없음 |
| `chrome.notifications` (requireInteraction, 클릭→탭 이동) | 동작 (생성 확인). Windows 알림 센터 표시는 실기기 확인 필요 |
| Offscreen 문서(AUDIO_PLAYBACK) + WebAudio 합성음 | 문서 생성 확인. 실제 소리 출력은 실기기 확인 필요 |
| Side Panel | 동작 (Chrome 114+/Edge 지원) |
| DOM 변화 → 상태 반영 지연 | 약 0.2초(측정 폴링 간격 포함) |
| 탭 닫힘 → `disconnected` | 약 0.2초, 완료 알림 없음 |
| SPA 세션 전환 | 세션 분리, 이전 세션은 `disconnected` |
| 같은 세션 열기 시 중복 탭 | 기존 탭 활성화, 새 탭 없음 |

### 중요 발견: 백그라운드 타이머 스로틀링
E2E 중 디바운스용 `setTimeout(800ms)`이 수 초 지연되는 것을 측정. 숨겨진 탭의 타이머는 크게 지연될 수 있으므로 **MutationObserver 콜백 안에서 즉시 평가**하도록 변경(콜백은 스로틀링되지 않음). 깜빡임 방지는 타이머가 아닌 상태 추적기(최소 작업 시간)로 처리.

### 알려진 한계
- 브라우저가 꺼져 있거나 PC 절전 중에는 감지 불가 → 복구 후 `확인 불가`에서 다시 동기화.
- Chrome 메모리 절약 모드로 탭이 discard되면 감지 불가 → `연결 끊김` 표시. 사용자에게 claude.ai를 "항상 활성 상태 유지" 사이트로 등록 권장.
- 사용량/한도 초기화 시각: 공식 조회 API 미확인 → 한도 배너 DOM 감지만. 수치 표시는 Phase 3에서 수동 입력 방식 검토.

## 출처
- Anthropic claude-code 이슈: https://github.com/anthropics/claude-code/issues/30766
- 웹 완료 알림 요청: https://claudeissues.com/issue/21014-feature-request-add-task-completion-notifications-for-claude-code-web-version
- claude.ai 알림 설정 안내: https://www.guideflow.com/tutorial/how-to-manage-notifications-for-completed-responses-in-claudeai
- Claude Code Notifier(로컬 서버 방식): https://chromewebstore.google.com/detail/claude-code-notifier/miilhdemgekhbjjdfjdkfoooifgpmgde
