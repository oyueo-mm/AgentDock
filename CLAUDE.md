# AgentDock — Claude 작업 지침

Claude Code 웹 세션의 완료/승인 요청을 감지·알림하는 MV3 Chrome/Edge 확장. 핵심 가치는 **알림의 정확성과 낮은 지연**이다.

## 필수 규칙
- 작업은 브랜치 + PR. main 직접 푸시 금지. 커밋 전 `npm run check`.
- **사용자 승인 필요**: 권한·호스트 권한 확대(`scripts/check-permissions.mjs` 허용목록 변경), 외부 데이터 전송/원격 동기화, 라이선스, 유료 서비스, 스토어 배포, 저장소 설정 변경.
- 금지: 인증 토큰/쿠키 수집, 비공개 API 호출, 이용 제한 우회, 사용자 대신 승인 클릭, 페이지 알림 권한 위조.
- 공개 저장소: 실제 대화·계정·비공개 URL·스크린샷을 커밋/테스트 자료/로그에 넣지 않는다. 테스트는 `tests/fixtures`의 가상 페이지만 사용.
- 검증 안 된 기능을 동작한다고 쓰지 않는다. 로그인 환경이 필요한 확인은 `docs/verification/manual-checklist.md`에 모아 사용자에게 한 번에 전달.
- 불확실하면 `unknown`. 탭 닫힘/절전은 `disconnected`이며 절대 `completed`가 아니다.

## 구조
- `src/core/` 순수 로직(상태 타입, 세션 키, 알림 문구 분류, 리듀서) — 단위 테스트 대상
- `src/adapters/claude-code-web/` 사이트별 DOM 규칙·감지기. **claude.ai UI가 바뀌면 여기만 수정**
- `src/content/` MAIN(알림 관찰) / ISOLATED(DOM 감지) 콘텐츠 스크립트
- `src/background/` 서비스 워커(상태 저장, 알림, 재알림, 탭 이동), `src/offscreen/` 효과음, `src/sidepanel/` UI

## 토큰·작업 효율 (상세: docs/policies/token-optimization.md)
- 필요한 문서·코드 구간만 읽는다. 전체 저장소 반복 탐색, dist/node_modules/대용량 로그 로딩 금지.
- 테스트는 실패 요약만 확인, 변경 범위 우선 실행. 동일 커밋의 통과 결과는 재사용. 필수 테스트는 생략 금지.
- PR/CI 상태 확인은 이벤트·CI로 처리하고 반복 조회하지 않는다. 같은 오류 자동 수정은 3회까지.
- 단순 조회는 가벼운 모델, 구현은 중간, 브라우저 연동·보안·감지 연구만 고성능 모델.

## 브라우저 검증·자율 수정 루프 (상세: docs/policies/browser-verification.md)
- 사용자에게 브라우저 테스트를 요청하기 전에 자동화로 대신할 수 있는지 먼저 확인: ① Playwright/Vitest/CI(정형 검증) ② Claude in Chrome(시각 판단·탐색·실서비스 확인).
- 루프: 구현 → `npm run check` → `npm run test:e2e` → (필요 시) Claude in Chrome 확인 → 수정 → 재검증. 같은 원인 재시도 3회 후 근본 원인 분석.
- 자동화 가능한 반복 확인을 AI가 매번 클릭하지 않는다. 같은 페이지 반복 조회·전체 DOM/스크린샷 반복 로딩 금지, 필요한 요소만.
- 실제로 접근·실행하지 못한 검증을 완료라고 쓰지 않는다. 결과는 `docs/verification/detection-log.md`에 기록.
- Claude in Chrome 사용 시: 새 탭 그룹 사용, 승인 버튼 클릭·메시지 전송·필수 승인 화면 우회 금지, 대화 본문·계정 정보는 저장소에 남기지 않음.
- 사용자 작업은 한 번에 묶어 전달하고, 그동안 독립 작업은 계속 진행.

## 문서 위치
`docs/MASTER-ROADMAP.md`(단계) · `docs/BACKLOG.md` · `docs/DECISIONS.md` · `docs/NEXT_CHAT.md`(다음 스레드 인수인계) · `docs/LESSONS.md` · `docs/research/` · `docs/policies/`(보안·권한·토큰·브라우저 검증) · `docs/verification/` · `docs/integrations/`
작업 종료 시 `NEXT_CHAT.md`를 갱신하고, 결정은 `DECISIONS.md`, 교훈은 `LESSONS.md`에 한 줄씩 추가.
끝내기 전에 `docs/policies/session-end-checklist.md` 점검: 승인 범위 안에서 진행 가능한 백로그가 남아 있으면 이어서 진행한다(실행 정지 ≠ 개발 정지).
