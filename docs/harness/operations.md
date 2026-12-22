# 하네스 운영 안내서

사람이 하네스를 켜고 끄고 상태를 읽는 방법을 정리한다. 사실 근거는 `.harness/README.md`, `docs/harness/hybrid-harness.md`, `.github/workflows/harness-dispatch.yml`, `packages/harness/src/github/`이다. 실제 비밀값·계정 정보·비공개 URL은 이 문서에 적지 않는다.

## 1. 켜기

Dispatch가 실제로 작업을 시작·검증·병합하려면 **두 조건이 모두** 필요하다.

1. `.harness/config.json`의 `enabled: true`, `mode: "live"` (이 폴더는 사용자 PR로만 바꾼다).
2. 저장소 Actions 변수 `HARNESS_LIVE=true`.

예약 작업 호출용 Secrets(`HARNESS_ROUTINE_FIRE_URL`, `HARNESS_ROUTINE_TOKEN`)도 설정되어 있어야 한다. 둘 중 하나라도 빠지면 Dry Run 요약만 표시되고 실행되지 않는다.

## 2. 끄기

- 저장소 변수 `HARNESS_LIVE`를 **삭제**한다. 그러면 plan 잡은 계속 돌지만 Dry Run으로만 동작한다.
- 이미 실행 중인 클라우드 세션은 claude.ai/code에서 직접 중지해야 한다.

## 3. 긴급 정지

| 방법 | 설명 |
| --- | --- |
| `.harness/STOP` 파일 | base 브랜치(main)에 이 파일이 있으면 정지. |
| `HARNESS_STOP` 변수 | 저장소 변수를 **값이 무엇이든**(`false`, `0` 포함) 설정하면 정지로 취급한다. 해제하려면 변수를 삭제한다. |

정지 중에는 새 디스패치가 없고 요약의 결정이 `실행 없음 — emergency stop is set`으로 나온다. Dispatch를 수동 실행할 때 `simulate_stop` 입력으로 정지 상태를 가정한 검증도 할 수 있다.

## 4. Dispatch 실행 요약 읽기

Actions의 Harness Dispatch 실행 요약은 위에서부터 다음 순서다.

- 제목: `Harness LIVE` 또는 `Harness Dry Run`.
- **결정**: 이번 실행의 한 가지 행동 — 실행 없음(사유 포함), 시작(작업·브랜치), 수정(PR·라운드·실패한 검사), 독립 검증(PR·커밋), 병합(PR·커밋).
- 최근 24시간 디스패치 수(하루 상한 `maxDispatchPerDay`와 비교, `null`이면 제한 없음).
- **상태 표**: 작업 / 상태 / 근거 세 열.
- **확인 필요**: 사용자가 봐야 할 항목이 있을 때만 나오는 목록.
- 시작 등 호출이 있을 때는 접힌 "예약 작업 전달 내용"에 작업자에게 보낸 `HARNESS_TASK`가 들어 있다.

### 상태 이름

| 상태 | 의미 |
| --- | --- |
| `pending` | 선행 작업이 아직 완료되지 않아 대기 중. |
| `blocked` | 선행 작업이 실패·불명 등으로 막혀 진행 불가. |
| `awaiting_approval` | 위험도가 높아 `queue.json`에 `approved: true`가 필요. |
| `ready` | 선행 작업 완료, 시작 가능. |
| `running` | 작업자 세션이 시작되어 브랜치를 점유하고 PR을 만드는 중(또는 수정 라운드 진행 중). |
| `verifying` | PR의 필수 검사(`check`, `guard`)가 진행 중이거나 결과 대기. |
| `reviewing` | 필수 검사 통과 후 독립 검증 세션이 진행 중이거나 판정을 기다리는 중. |
| `needs_fix` | 필수 검사나 독립 검증이 실패해 fix 라운드가 필요. `maxFixRounds`까지 반복. |
| `awaiting_merge` | 검증은 끝났고 병합만 남음. 자동 병합 대상이 아니면 사용자 병합을 기다린다. |
| `completed` | 병합되었고 필수 검사 통과 증거가 있음. 의존 작업이 시작될 수 있다. |
| `failed` | 시도·수정 라운드 한도 초과, 또는 허용 범위 밖 변경 등으로 중단. |
| `unknown` | 상태를 확인할 수 없음(변경 파일 미수집, 병합 실패, 판정 없음, 증거 없는 병합 등). **성공으로 취급하지 않으며** 사용자 확인이 필요하다. |

각 행의 "근거"에 구체적 이유(PR 번호, 실패한 검사 이름 등)가 적힌다.

## 5. 자동 병합 조건

아래를 **모두** 만족해야 하네스가 병합한다. 하나라도 어긋나면 검증 후 사용자 병합 대기다.

1. `config.json`의 `automation`이 `autonomous`.
2. 작업의 위험도가 `autoMergeRisks`(현재 `low`)에 포함되고, 종류 `kind`가 `autoMergeKinds`(`docs`, `tests`, `improvement`)에 포함.
3. 작업에 `allowedPaths`가 선언되어 있고, 변경 파일이 모두 그 안에 있으며 보호 경로(`protectedPaths`, 항상 `.github/`·`.harness/`) 밖.
4. 작업의 필수 검사(`requiredChecks`, 예: `guard`·`check`)가 통과하고, `requireReview`에 따라 **독립 검증**도 통과.
5. 검사와 독립 검증 판정이 모두 **같은 head 커밋**에 대한 것. head가 바뀌면 다시 검증하고, 병합은 그 sha를 고정해 요청하므로 head가 움직였으면 거부된다.

병합이 실패하면 `harness/merge` 실패 상태가 남아 재시도 반복을 막고 `unknown`으로 표시된다. 병합은 AI를 쓰지 않아 하루 디스패치 수에 포함되지 않는다.
