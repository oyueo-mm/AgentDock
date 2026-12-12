# NEXT_CHAT — 다음 스레드 인수인계

- 목표: Phase 0 마무리 → Phase 1(실사용 핵심)
- 현재: v0.1.0 시제품 PR. 단위 39 + E2E 10 통과(가상 페이지). 실제 claude.ai 미검증.
- 다음 작업: 사용자의 manual-checklist 결과(특히 진단 정보의 rules 값)로 `src/adapters/claude-code-web/rules.ts` 보정 → Phase 1 프로젝트 등록/빠른 전환.
- 관련 파일: `src/adapters/claude-code-web/*`, `src/background/sw.ts`, `src/core/reducer.ts`, `scripts/e2e.mjs`
- 열린 결정(사용자): 라이선스, main 보호 규칙, 레포 훅 기반 보조 신호(외부 전송) 여부
