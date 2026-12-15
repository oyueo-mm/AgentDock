# 브라우저 권한 정책

| 권한 | 용도 |
| --- | --- |
| `notifications` | 완료/승인 시스템 알림 |
| `storage` | 세션 상태·설정·알림 기록 로컬 저장 |
| `offscreen` | 효과음 재생(오디오는 SW에서 불가) |
| `alarms` | 재알림·하트비트 점검(1분 주기) |
| `sidePanel` | 사이드 패널 UI |
| `scripting` | 설치/업데이트 직후 이미 열린 claude.ai/code 탭에 감지 스크립트 주입 |
| 호스트 `https://claude.ai/*` | 콘텐츠 스크립트(`/code*`에만 주입), claude.ai 탭 URL 조회 |

- 업데이트 확인은 GitHub API가 CORS를 허용하므로 **추가 호스트 권한 없이** 수행한다(설치 경고 늘지 않음).
- 선택 호스트 `https://api.github.com/*` (2026-12-15 사용자 승인, `optional_host_permissions`): 프로젝트 링크에서 "상태 보기"를 켤 때만 요청. 사용자가 등록·허용한 **공개 저장소**의 PR·CI·릴리스·배포를 인증 없이 읽기 전용 GET(credentials omit, no-referrer, ETag). 토큰·쿠키·비공개 저장소 조회 금지. 저장소 최대 5개, 남은 한도 15 이하·403/429 시 재설정 시각까지 정지, 오류는 2~60분 지수 백오프. 패널의 "GitHub 조회 권한 해제"로 즉시 회수. check-permissions가 호출 위치 1곳·`credentials: "omit"`·Authorization 부재를 강제.
- 사용하지 않음: `tabs`, `<all_urls>`, `history`, `cookies`, `webRequest`, `debugger`.
- 확대 절차: 사용자 승인 → `scripts/check-permissions.mjs` 허용목록과 이 문서를 같은 PR에서 수정. ChatGPT/Codex 연동 시 해당 호스트는 `optional_host_permissions`로 사용자가 켤 때만 요청하는 방식 우선.
