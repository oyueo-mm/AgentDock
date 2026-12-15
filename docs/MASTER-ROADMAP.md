# MASTER ROADMAP

상태: ✅ 완료 · 🟡 진행/부분 · ⬜ 예정 · 🔎 실사용 검증 대기

## Phase 0 — 핵심 기술 검증
- ✅ 저장소·운영 문서·CI 초기화
- ✅ 감지 방법 조사 ([research/phase0-detection.md](research/phase0-detection.md))
- 🔎 Claude Code 웹 완료/승인 감지 (가상 페이지 통과, 실제 DOM 미검증)
- 🔎 백그라운드 감지·시스템 알림·효과음
- ✅ 설치 가능한 시제품 v0.1.0 (사이드 패널, 알림, 재알림, 방해 금지, 진단)

## Phase 1 — 실사용 핵심
- ⬜ 실사용 결과로 DOM 규칙 보정 (최우선)
- ✅ 프로젝트 등록·세션 연결(링크, v0.4.0) · 표시 이름·집중 모드 (v0.11.0)
- ✅ ChatGPT·Codex 빠른 전환 (v0.4.0, AgentDock이 연 탭만) · 간단히 보기·테마 수동 선택 (v0.16.0)
- 🔎 릴리스 빌드 출처 증명(attestation, v0.16.1 생성 확인, 서명 검증은 사용자 PC 선택 확인) · 업데이트 도구 내 자동 검증은 승인 필요([verification/release-provenance.md](verification/release-provenance.md))

## Phase 2 — 멀티 바이브코딩
- ✅ 다음 지시문 대기열 · 잘못된 프로젝트 전송 방지 · 스마트 추천 · 명령 팔레트 (v0.4.0)
- ✅ 작업 공간 저장/복원 (v0.10.0) · 창 나란히 배치 (v0.11.0) · ✅ 정체/연결 진단 (v0.13.0)

## Phase 3 — 생태계
- ✅ 생산성 분석 (v0.10.0) · ✅ IdeaDock (v0.5.0) · ✅ SnapPrompt (v0.7~0.8) · ⬜ 사용량(수동/공식 방식) · ✅ GitHub PR/CI (v0.15.0, 공개 저장소) ([integrations/snapprompt.md](integrations/snapprompt.md))
