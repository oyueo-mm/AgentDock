# NEXT_CHAT — 다음 스레드 인수인계

- 목표: Phase 0 마무리 → Phase 1(실사용 핵심)
- 현재: v0.8.0 SnapPrompt ack v1(저장 확인 후 ACK, id 중복 방지, 전체 거부, 이미지 로컬 보관). v0.6.x 알림 정확도·잘못된 알림 신고, v0.7.0 SnapPrompt 수신 릴리스. main 룰셋(check+guard).
- 핵심: 사이드바 감지(sidebar.ts)로 탭 하나에서 모든 프로젝트 감시.
- 다음 작업: 안전한 업데이트 자동화 도구(BACKLOG, 자동 다운로드·실행 금지) → 작업 공간 저장·복원 → 생산성 분석. 실사용 신고(잘못된 알림 근거)로 감지 보정. SnapPrompt 쪽 REASONS에 'storage' 문구 추가 권장(SnapPrompt 프로젝트).
- 관련 파일: `src/adapters/claude-code-web/*`, `src/background/sw.ts`, `src/core/reducer.ts`, `scripts/e2e.mjs`
- 열린 결정(사용자): 라이선스, `tabs` 권한(사용자가 연 ChatGPT 탭 재사용), 레포 훅 기반 보조 신호(외부 전송) 여부
