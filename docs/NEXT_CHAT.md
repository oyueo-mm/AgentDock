# NEXT_CHAT — 다음 스레드 인수인계

- 목표: Phase 0 마무리 → Phase 1(실사용 핵심)
- 현재: v0.15.0 공개 저장소 GitHub 상태(선택 권한, 인증 없음). v0.14.0 프로젝트 묶음. v0.13.0 연결·정체 안내. v0.12.0 진단 패널 감지 문구 추가. v0.11.0 집중 모드·재알림 최대 횟수·프로젝트 표시 이름·창 나란히 배치. v0.10.1 SAC 대응(node 실행). 스토어 등록은 사용자 결정으로 보류(무료 경로).
- 핵심: 사이드바 감지(sidebar.ts)로 탭 하나에서 모든 프로젝트 감시.
- 다음 작업: 사용량 표시 개선 검토, 사용자 신고 기반 감지 조정. 종료 전 docs/policies/session-end-checklist.md(PR #31) 점검 필수. 사용자 실기기 확인(J, K)은 기다리지 않고 병행. 스레드를 끝낼 때 남은 작업이 있으면 반드시 다음 깨우기를 예약할 것.
- 관련 파일: `src/adapters/claude-code-web/*`, `src/background/sw.ts`, `src/core/reducer.ts`, `scripts/e2e.mjs`
- 열린 결정(사용자): 라이선스, `tabs` 권한(사용자가 연 ChatGPT 탭 재사용), 레포 훅 기반 보조 신호(외부 전송) 여부
