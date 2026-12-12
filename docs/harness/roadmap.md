# Harness 로드맵

기존 AgentDock 개발(P0 PR #1)을 멈추지 않고 병렬로 진행한다. 상태: ✅ 완료 · 🟡 부분 · ⬜ 예정 · 🔎 실사용 검증 대기

## P0 — 감지·알림 (별도 스레드 진행 중)
완료/승인 감지, 효과음, 시스템 알림, Claude·ChatGPT 전환, 세션 관리. 하네스 작업은 P0 파일을 건드리지 않는다.

## P1 — 대기열·상태 저장·기본 워크플로 엔진
- ✅ 하네스 연구(research.md), 아키텍처·정책 문서
- ✅ 엔진 코어: 13개 상태, 전이 표, DAG 검증, 결정론 스케줄러, 자원 잠금, 멱등 runId, 이벤트 중복 제거, 재시도·루프 한도, 예산 정지, 긴급 정지, 감사 기록, JSON 스냅샷 복구 (가상 검증)
- ⬜ PR #1 병합 후: `src/core`의 지시문 대기열·명령 팔레트·잘못된 프로젝트 전송 방지가 엔진 `assertDispatchTarget`·프로젝트 등록을 공유하도록 연결
- ⬜ 서비스 워커 탑재: `chrome.alarms`로 tick, 전이마다 `chrome.storage.local` 저장, P0 감지기 이벤트 → 엔진 이벤트 변환
- ⬜ Executor: `claude-web-handoff`(Assisted) 하나만. 권한 확대 없음

## P2 — 감독형 자동화
- ⬜ 워크플로/설정 화면(사이드 패널과 분리): 모드, 한도, 승인 목록, 실행 기록, Dry Run, 긴급 정지
- ⬜ 첫 자동화 활성화 시 범위·한도 확인 화면(confirmAutomation)
- ⬜ GitHub 연동(체크 결과 → `verification.result`, PR 상태) — `api.github.com` 호스트 권한 필요(사용자 승인)
- ⬜ `cc-routine` Executor(사용자가 만든 예약 작업 `/fire`) — `api.anthropic.com` 호스트 권한·토큰 저장 필요(사용자 승인)
- ⬜ Context Manager: 작업 맥락 패키지·인수인계 노트 형식, Evaluator 분리, 작업별 예산

## P3 — 자율 개발
- ⬜ `gh-actions` Executor(claude-code-action / Codex), Planner 자동 분해, 멀티 에이전트(독립 작업만 병렬, 브랜치 잠금)
- ⬜ IdeaDock 입력 연동, 고급 워크플로 편집기, 동적 병렬도
- ⬜ 선택: Agent SDK / `codex exec` Executor(사용자 API 키, 별도 과금 명시)

## 사용자 결정이 필요한 항목 (모아서 요청)
1. P2 호스트 권한 추가: `https://api.github.com/*`, `https://api.anthropic.com/*` (외부 전송 포함).
2. 예약 작업 API 토큰을 확장에 저장할지, GitHub Actions 비밀로만 둘지.
3. main 브랜치 보호·필수 체크 설정(병합 게이트의 GitHub 쪽 근거).
4. CI 자동화 인증 방식: API 키(별도 과금) vs `claude setup-token` 구독 토큰(개인 저장소 한정).
