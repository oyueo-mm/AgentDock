# NEXT_CHAT — 다음 스레드 인수인계

- 목표: Phase 0 마무리 → Phase 1(실사용 핵심)
- 현재: v0.4.0 작업 공간(추천·팔레트·링크·대기열) 개발. v0.2.0 병합, v0.3.0(업데이트 확인) PR #6. main 룰셋(check+guard). 실사용 통과 항목은 detection-log.md.
- 핵심: 사이드바 감지(sidebar.ts)로 탭 하나에서 모든 프로젝트 감시.
- 다음 작업: 사용자의 manual-checklist 결과(특히 진단 정보의 rules 값)로 `src/adapters/claude-code-web/rules.ts` 보정 → Phase 1 프로젝트 등록/빠른 전환.
- 관련 파일: `src/adapters/claude-code-web/*`, `src/background/sw.ts`, `src/core/reducer.ts`, `scripts/e2e.mjs`
- 열린 결정(사용자): 라이선스, main 보호 규칙, 레포 훅 기반 보조 신호(외부 전송) 여부
