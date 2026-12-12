# LESSONS

- 숨겨진 탭에서 `setTimeout` 디바운스는 수 초 지연될 수 있다 → 감지 경로에 타이머를 두지 말 것.
- 신호가 엇갈릴 때(페이지 알림 "완료" vs DOM "작업 중") 하트비트 시 실제 페이지 상태로 재동기화해야 상태가 고착되지 않는다.
- 한국어 라벨에는 정규식 `\b`가 동작하지 않는다 → `(?![a-z])` 사용.
- npm 10 + vitest/jsdom 최신 peer 조합에서 `edgesOut` 오류 → 버전을 명시하면 해결.
- 가상 페이지 fixture는 `<meta charset="utf-8">`와 `charset=utf-8` 응답 헤더가 없으면 한국어가 깨져 규칙이 실패한다.
- Claude in Chrome은 claude.ai에서 JS 실행이 막힌다(자동 모드). 접근성 트리(find/read_page)로 라벨 확인이 충분하다.
