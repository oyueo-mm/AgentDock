# 하네스 보고서 형식 (대시보드·타임라인 공유 데이터)

`harness-cli report`가 만드는 읽기 전용 JSON(`HarnessReport`, version 1)이다. 정의: `packages/harness/src/github/report.ts`.
**모든 값은 GitHub 기록에서 추론한 것**(`source: "github"`)이다. 실제 Claude 세션이 지금 무엇을 하는지는 알 수 없으므로, 확장 대시보드는 이 데이터를 확장이 직접 감지한 Claude 상태와 구분해 표시한다(예: "GitHub 기준").

## 어디서 얻나
- Dispatch 워크플로가 실행될 때마다 `report.json`을 만들고 일일 보고서를 실행 요약(Actions 실행 페이지)에 붙인다. 산출물 `harness-decision`에 `report.json`이 같이 7일 보관된다.
- 산출물 다운로드는 인증이 필요하므로, 확장(인증 없음)은 작은 요약 파일 **`.harness/status.json`(브랜치 `harness-status`)** 을 읽는다: `GET repos/{owner}/{repo}/contents/.harness/status.json?ref=harness-status`. Dispatch의 `status` 작업이 updatedAt 외 내용이 바뀐 경우에만 커밋한다(main은 건드리지 않음, 실패해도 계획·실행에 영향 없음). 없으면(404) STOP·experiment.json 유무만 표시한다.
- 로컬: `node packages/harness/dist/harness-cli.mjs report --config .harness/config.json --queue .harness/queue.json --facts facts.json --out report.json --markdown weekly --md weekly.md`

## 필드
| 필드 | 내용 |
| --- | --- |
| `run.state` | `stopped`·`disabled`·`dry_run`·`not_approved`·`approval_ended`·`live` + `reason` |
| `decision` | 스케줄러가 다음에 할 일(계산만, 실행 아님) |
| `experiment` | 승인 id, 상태, 사용 횟수/한도, 만료 |
| `budget` | 최근 24시간 실행 수, 저장소 하루 상한, 공유 예산 판정(`fleet`) |
| `tasks[]` | 작업 상태(12가지), 사유, PR·브랜치·head sha, 수정 횟수, 의존 작업, 마지막 기록 시각 |
| `recommendation` | 다음 작업 1개 + 이유 + 함께 시작 가능한 작업. 의존 작업을 가장 많이 풀어 주는 준비 작업 우선, 같으면 대기열 순서 |
| `stalls[]` | 정체: 작업, 상태, 경과 시간, 원인, 담당(`user`·`harness`·`ci`·`worker`), 조치 |
| `timeline[]` | `claimed`·`pr_opened`·`fix_dispatched`·`review_dispatched`·`merge_failed`·`merged`·`closed_unmerged` 사건(시각순) |
| `graph` | 의존 관계 Mermaid 흐름도(상태별 색, 추천 작업 ★) |

## status.json (schema 1, `HarnessStatusFile`)
id·상태·숫자·시각만 담는다(제목·본문·로그·토큰·사용자 정보 없음).
`schema`, `source: "github"`, `updatedAt`, `mode`(stopped|dry_run|live — `live`는 실제로 실행 가능할 때만, 승인 없음·종료는 `stopped`), `run`(위 6가지), `experiment {id, expiresAt, maxDispatches, used, state} | null`,
`tasks[{id, state(queued|running|awaiting_review|awaiting_merge|done|failed|blocked|unknown), pr, dependsOn, updatedAt}]`(최대 50),
`budget {dayLimit, usedToday(롤링 24시간), windowResetAt}`, `stalls[{taskId, reason(≤200자), since, owner}]`(최대 50), `next`.
상태 대응: pending·ready→queued, awaiting_approval·blocked→blocked, running·verifying·needs_fix→running, reviewing→awaiting_review, completed→done.

## 정체 기준(`STALL_HOURS`)
진행 중(PR 없음) 2시간, 검사 대기 1시간, 리뷰 대기 2시간, 수정 필요 1시간, 병합 대기 12시간, 승인 대기 24시간. `unknown`·`failed`·`blocked`는 즉시. 하네스가 멈춰 있으면 준비된 작업이 "사용자 대기"로 나온다.

## 호환성
필드 추가는 version 유지, 의미 변경·삭제는 version 올림. 소비자는 모르는 필드를 무시한다.
