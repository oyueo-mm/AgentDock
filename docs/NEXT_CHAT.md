# NEXT_CHAT — 다음 스레드 인수인계

- 목표: Phase 0 마무리 → Phase 1(실사용 핵심)
- 현재: v0.9.0 로컬 업데이트 도구(tools/updater)·확장 자동 재로드·E2E(npm run test:e2e:update). v0.8.0 SnapPrompt ack v1. main 룰셋(check+guard).
- 핵심: 사이드바 감지(sidebar.ts)로 탭 하나에서 모든 프로젝트 감시.
- 다음 작업: 사용자 실사용(업데이트 도구 Windows 실행) 결과 반영 → 설정·대기열 내보내기/가져오기 → 작업 공간 저장·복원 → 생산성 분석. 스토어 비공개 등록은 사용자 승인 후.
- 관련 파일: `src/adapters/claude-code-web/*`, `src/background/sw.ts`, `src/core/reducer.ts`, `scripts/e2e.mjs`
- 열린 결정(사용자): 라이선스, `tabs` 권한(사용자가 연 ChatGPT 탭 재사용), 레포 훅 기반 보조 신호(외부 전송) 여부
