# .harness — 자동 개발 큐와 정책

이 폴더는 **사용자만** 바꿀 수 있습니다(PR 리뷰). 하네스 작업 브랜치(`harness/*`)가 이 폴더나 `.github/`를 바꾸면 `Harness Guard`가 실패합니다.

- `config.json`: 마스터 스위치(`enabled`), `mode`(`dry_run`/`live`), 자동화 수준, 동시 작업·일일 디스패치·재시도·수정 라운드 상한, 자동 병합 정책(`autoMergeRisks`·`autoMergeKinds`·`requireReview`), 보호 경로(`protectedPaths`), 모델 등급과 배정(`models` — 새 모델이 나오면 `tiers`의 ID만 바꾼다).
- `queue.json`: 작업 목록(의존성·자원 잠금·위험도·종류 `kind`·허용 경로 `allowedPaths`·필수 체크). 템플릿은 `templates/`.
- 긴급 정지: 이 폴더에 `STOP` 파일을 추가하거나 저장소 변수 `HARNESS_STOP`을 아무 값으로 설정(`false`·`0`도 정지로 취급됨, 해제하려면 변수를 삭제). 실행 중인 클라우드 세션은 claude.ai/code에서 직접 중지해야 합니다.

자세한 구조: `docs/harness/hybrid-harness.md`
