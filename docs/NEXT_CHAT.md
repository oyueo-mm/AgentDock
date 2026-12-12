# NEXT_CHAT — 다음 스레드 인수인계

- 목표: Phase 0 마무리 → Phase 1(실사용 핵심)
- 현재: v0.6.0 P0 알림 정확도(신호 세대, 새 응답 확인, 스레드 패널 범위, 사용자 전송 인정) PR. v0.5.0 IdeaDock 릴리스. main 룰셋(check+guard).
- 핵심: 사이드바 감지(sidebar.ts)로 탭 하나에서 모든 프로젝트 감시.
- 다음 작업: 실사용 결과(manual-checklist H)로 감지 보정 → SnapPrompt 수신 → 작업 공간 저장·복원. 미확인: 단독 세션 사이드바의 읽지 않음 표시, 스레드 입력창 placeholder 속성.
- 관련 파일: `src/adapters/claude-code-web/*`, `src/background/sw.ts`, `src/core/reducer.ts`, `scripts/e2e.mjs`
- 열린 결정(사용자): 라이선스, `tabs` 권한(사용자가 연 ChatGPT 탭 재사용), 레포 훅 기반 보조 신호(외부 전송) 여부
