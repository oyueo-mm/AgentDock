# NEXT_CHAT — 다음 스레드 인수인계

- 목표: Phase 0 마무리 → Phase 1(실사용 핵심)
- 현재: v0.10.0 Windows setup.cmd, 백업/복원, 작업 공간, 생산성 분석. v0.9.0 업데이트 도구·자동 재로드. main 룰셋(check+guard).
- 핵심: 사이드바 감지(sidebar.ts)로 탭 하나에서 모든 프로젝트 감시.
- 다음 작업: v0.10.1 `node agentdock-update.mjs setup`이 SAC에서 통과하는지 사용자 확인(J) → 웹 스토어 등록 승인 시 key 교체·확장 간 이전 구현(docs/research/windows-distribution-sac.md) → 창 분할 배치 → 실사용 신고 기반 감지 보정. 스토어 비공개 등록은 사용자 승인 후.
- 관련 파일: `src/adapters/claude-code-web/*`, `src/background/sw.ts`, `src/core/reducer.ts`, `scripts/e2e.mjs`
- 열린 결정(사용자): 라이선스, `tabs` 권한(사용자가 연 ChatGPT 탭 재사용), 레포 훅 기반 보조 신호(외부 전송) 여부
