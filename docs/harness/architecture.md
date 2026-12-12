# Harness 아키텍처

AgentDock의 기존 방향(Claude Code 웹 Projects 중심, 간결한 사이드 패널)을 유지하고, 자동화는 별도 "워크플로/설정" 화면과 독립 모듈로 추가한다. 터미널 IDE로 바꾸지 않는다.

## 1. 실행 모드

| 모드 | 동작 | 사용 가능 Executor |
| --- | --- | --- |
| Manual | 세션 관리·상태 감지·알림만. 스케줄러는 작업을 `manual_mode`로 막는다 | 없음 |
| Assisted | 다음 작업과 지시문을 자동 준비. 모든 실행은 사용자가 시작(승인 대기) | 웹 세션 핸드오프(복사·탭 열기) 포함 전부 |
| **Supervised (기본)** | 사전 허용된 저위험 작업 자동 실행. 고위험·병합·배포는 승인 | 공식 인터페이스만 |
| Autonomous | 승인된 프로젝트·워크플로 범위에서 계획→검증→병합(→배포) 자동. `critical`·`requiresApproval` 작업과 미허용 병합/배포는 여전히 승인 | 공식 인터페이스만 |

- 새 프로젝트 기본값은 Supervised지만 `automationConfirmed=false`로 시작한다. 사용자가 허용 범위·자원 한도를 화면에서 확인(confirmAutomation)하기 전에는 Assisted처럼 동작한다. 모드를 올리거나 한도를 바꾸면 다시 확인해야 한다.
- 지원되지 않는 Executor는 작업을 `executor_unsupported:<이유>`로 막고 UI에 이유를 표시한다.

## 2. 배치

```
┌──────────── 브라우저 확장 (제어 평면) ─────────────┐      ┌──────── 실행 평면 (공식 인터페이스) ────────┐
│ Side panel (P0 UI 유지)   Workflow/설정 화면 (신규) │      │ Claude Code 예약 작업 (/fire, GitHub 트리거) │
│ Event Bus ─ Workflow Engine(Scheduler+State) ─ Audit│─────▶│ GitHub Actions (claude-code-action, codex)  │
│ Policy · Budget · Recovery · Context Manager        │◀─────│ CI 필수 체크, PR, Preview 배포               │
│ 감지기(P0): claude.ai 탭 상태                        │      │ Claude in Chrome (Claude Code 세션이 사용)   │
└───────────────────────────────────────────────────────┘      └──────────────────────────────────────────────┘
         ▲ 상태: chrome.storage.local 스냅샷(JSON)                 ▲ 증거: 커밋 SHA별 체크 결과
```

- 엔진은 순수 TS(`packages/harness`)라 서비스 워커·테스트·향후 GitHub Action 어디서나 같은 코드로 돈다.
- 확장이 꺼져 있어도 진행되어야 하는 Autonomous 흐름은 GitHub 이벤트 + 예약 작업 GitHub 트리거로 이어진다. 확장은 다시 켜질 때 스냅샷 복구 후 GitHub 상태로 재조정(reconcile)한다.

## 3. 모듈 (최소 구현 → 필요 시 확장)

| 모듈 | 책임 | 현재 상태 |
| --- | --- | --- |
| Planner | 요구사항 → 작업 그래프(TaskSpec[]) + 완료 조건(requiredChecks). LLM 사용은 계획 단계 1회, 결과는 JSON 스키마로 고정 | 설계. 엔진 입력 형식 확정 |
| Scheduler | 의존성·우선순위·동시성·자원 잠금. **결정론적, LLM 호출 없음** | ✅ `WorkflowEngine.tick()` |
| Executor | 공식 인터페이스 어댑터. `DispatchCommand`(runId=멱등 키) 수신, 실행 직전 `assertDispatchTarget`로 대상 확인 | 인터페이스·가드 ✅, 어댑터 미구현 |
| Evaluator | 구현자와 분리된 검증. 커밋 SHA에 묶인 체크 결과만 인정(`ci`/`evaluator` 출처) | ✅ 엔진 규칙 |
| Browser Tester | Preview URL 실제 브라우저 검증(Playwright CI, Claude in Chrome). 결과를 `verification.result`로 | 설계 |
| Context Manager | 작업별 최소 맥락 패키지, 체크포인트, 인수인계 노트(기능 목록 JSON + 진행 기록) | 설계 |
| Budget Manager | 프로젝트 토큰·비용 상한, 측정 불가 실행 수 표시, 초과 시 프로젝트 정지 | ✅ 기본 |
| Policy Engine | 모드별 승인, 사용자 전용 행위(승인·정책 변경·재개), 비우회 실패 분류 | ✅ 기본 |
| Recovery Manager | 리스(heartbeat)·타임아웃 → `unknown`, 재조정, 재시도 한도, 루프 방지 | ✅ 기본 |
| Release Manager | PR·CI·병합·Preview·배포. 병합/배포는 검증된 선행 작업 없이는 차단 | ✅ 게이트, 어댑터 미구현 |
| Event Bus | 감지기·어댑터·CI → 엔진 이벤트, 엔진 → 알림 | 엔진 쪽 계약 ✅ |
| Audit Log | 실행 주체·전이·거부 이벤트·결정 기록 | ✅ |

## 4. Executor 어댑터 계획

| 어댑터 | 모드 | 실행 | 상태 추적 | 중단 가능 |
| --- | --- | --- | --- | --- |
| `claude-web-handoff` | Assisted | 지시문 클립보드 복사 + 대상 프로젝트 탭 활성화. 전송은 사용자 | P0 감지기(완료/승인 대기) | 사용자 |
| `cc-routine` | Supervised+ | 예약 작업 `/fire`(사용자가 만든 작업·토큰). 토큰 저장은 사용자 승인 후 `chrome.storage.local`만(동기화 금지) | PR/커밋/체크 이벤트 | 아니오(세션은 사용자가 중지) |
| `gh-actions` | Supervised+ | `workflow_dispatch` 또는 라벨/코멘트 트리거 → claude-code-action / codex | Actions run + 체크 | 예(run cancel) |
| `codex-exec` | P3 | CI에서 `codex exec --json --output-schema` | JSON 이벤트 | 예 |
| `agent-sdk` | P3, API 키 | 사용자 API 키(별도 과금 명시) | SDK 이벤트 | 예 |
| `claude-web-dom` | — | **지원 안 함**(공식 인터페이스 없음) | — | — |

## 5. 기본 개발 파이프라인 (템플릿)

요구사항 → 계획/분해 → 구현 → 정적 검사 → 자동 테스트 → 독립 코드 검증 → Preview → 실제 브라우저 검증 → (실패 시 자동 수정 → 재검증) → 정책 확인 → 병합 → 배포 → 완료 기록 → 다음 작업 준비.

- 각 단계는 TaskKind로 표현(`plan`, `implement`, `static_check`, `test`, `review`, `preview`, `browser_verify`, `fix`, `merge`, `deploy`, `record`).
- 유형별로 단계 생략 가능(예: 문서 변경은 preview/browser_verify 생략). 단, `implement`/`fix`는 최소 1개 requiredCheck가 강제되고, `merge`/`deploy`는 선행 작업이 모두 증거와 함께 완료되어야 실행된다.
- 자동 수정은 같은 작업을 실패 요약(`previousFailure`, 신뢰되지 않은 데이터로 펜싱)과 함께 재실행. 같은 오류 3회 재시도 후 중단, 서명이 바뀌어도 총 시도 상한.

## 6. 워크플로·설정 UI (P2~P3, 사이드 패널과 분리)

프로젝트별 자동화 수준, 최대 동시 작업, 작업별 실행 담당 AI, 허용 도구·서비스, 토큰·비용 한도, 재시도·실행 시간 한도, 자동 병합/배포 범위, 단계 추가·삭제·순서 변경, 의존성, 템플릿, Dry Run(엔진 `tick()`을 가짜 Executor로 돌려 실행 계획만 표시), 실행 기록(Audit), **전체 긴급 정지**(이후 실행 차단 + 진행 중 외부 작업별 중단 가능 여부 표시).

## 7. Claude in Chrome 역할 구분

- AgentDock 브라우저 자동화: 사용자의 claude.ai 탭 **상태 관찰**만(P0). 클릭·전송 대행 없음.
- Claude in Chrome: Claude Code 세션이 실제 UI 검증·오류 재현·서비스 연결 확인에 사용. AgentDock은 검증 요청서(대상 URL, 시나리오, 기대 결과, 금지 행위)를 준비하고 결과를 `verification.result`로 받는다.
- 다른 확장(Claude in Chrome 포함)의 비공개 메시지 채널·저장소·인증정보에 접근하지 않는다.

## 8. IdeaDock 연동 (P3)

아이디어 선택 → 요구사항 초안 → Planner 분해 → 사용자 허용 범위 확인 → 착수 → 검증 → 결과 기록. 개발 완료만으로 IdeaDock 상태를 바꾸지 않고, 정해진 검증 기준 통과 + 사용자 확인 정책에 따라 반영한다(예: `구현됨(검증 대기)` → 사용자 확인 후 `구현 완료`).
