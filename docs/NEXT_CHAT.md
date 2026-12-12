# NEXT_CHAT — 다음 스레드 인수인계

- 목표: Phase 0 마무리 → Phase 1(실사용 핵심)
- 현재: v0.4.0 릴리스(작업 공간). v0.5.0 IdeaDock 백업 가져오기 PR. main 룰셋(check+guard). 실사용 통과 항목은 detection-log.md.
- 핵심: 사이드바 감지(sidebar.ts)로 탭 하나에서 모든 프로젝트 감시.
- 다음 작업: SnapPrompt 수신(사용자 등록 확장 ID만, agentdock.handoff.v0) → 작업 공간 저장·복원 → 생산성 분석. 실사용 결과로 rules.ts 보정.
- 관련 파일: `src/adapters/claude-code-web/*`, `src/background/sw.ts`, `src/core/reducer.ts`, `scripts/e2e.mjs`
- 열린 결정(사용자): 라이선스, `tabs` 권한(사용자가 연 ChatGPT 탭 재사용), 레포 훅 기반 보조 신호(외부 전송) 여부
