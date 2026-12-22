# 하이브리드 하네스: 예약 작업(실행) + GitHub(상태·증거)

조사일 2026-12-12. 출처: [예약 작업 문서](https://code.claude.com/docs/en/routines), [Claude Code GitHub Actions](https://code.claude.com/docs/en/github-actions), [법적 고지](https://code.claude.com/docs/en/legal-and-compliance), [codex exec](https://learn.chatgpt.com/docs/non-interactive-mode), [Codex GitHub 리뷰](https://learn.chatgpt.com/docs/third-party/github.md).

## 1. 실행 방식 비교

| 방식 | 인증·과금 | 장점 | 한계 | 판단 |
| --- | --- | --- | --- | --- |
| 예약 작업 **API 트리거** (`/fire`) | 작업별 bearer 토큰. **구독 사용량**(추가 크레딧 꺼두면 한도에서 거절). claude.ai 사용자 전용, research preview(beta 헤더) | 실행 시점·대상 작업을 **결정론 코드가 고른다**. `text`로 작업 JSON 전달. 응답에 세션 URL | 시간당 30회/작업, 100회/계정. 토큰 소지자는 누구나 실행 가능 → 비밀 보관 필수 | **주 경로** |
| 예약 작업 **GitHub 트리거** | Claude GitHub App 설치 필요, 구독 사용량 | 토큰 보관 불필요 | 이벤트마다 새 세션(중복 가능), 시간당 상한 초과 이벤트는 **버려짐**, 다음 작업 선택을 AI가 하게 됨 | 보조(검토용 세션 등). 작업 착수엔 미사용 |
| 예약 작업 **정기 실행** | 구독 사용량, 시간당 100회/계정 | 단순 | 할 일이 없어도 세션 소비(토큰 낭비) | 사용 안 함. 정기 확인은 Actions cron(무료·결정론)이 대신 |
| **Claude Code GitHub Actions** | `ANTHROPIC_API_KEY`(별도 과금) 또는 `CLAUDE_CODE_OAUTH_TOKEN`(구독, 발급자 개인에 묶임) + Actions 분 | CI 안에서 완결 | 구독 토큰을 공개 저장소 비밀에 두는 위험, 조직 공유엔 API 키 권장 | 대체 경로. 기본 비활성 |
| **Codex** (`codex exec`, Codex GitHub 리뷰) | CI는 API 키 권장(별도 과금). `@codex review`는 ChatGPT 계정 연동 | 다른 모델의 독립 리뷰 | ChatGPT 관리 인증은 신뢰된 러너만, 플랜별 범위 문서 미확인 | 독립 검증 보조(수동/자동 리뷰). 실행 경로로는 미채택 |

**별도 유료 API는 기본으로 쓰지 않는다.** API 키 경로와 예약 작업 추가 사용 크레딧은 사용자가 명시적으로 승인하기 전까지 꺼 둔다.

## 2. 구조

```
.harness/queue.json (사용자만 수정)          GitHub = 상태·증거 계층
        │                                     ├ claim 브랜치 harness/<task>/a<n>
        ▼                                     ├ PR + 필수 체크(check, guard) on head SHA
Harness Dispatch (Actions, cron 30분 + main push + 수동)
  plan  : GITHUB_TOKEN 읽기 전용 → 사실 수집 → 결정론 스케줄러 → Dry Run 요약
  merge : 검증된 head SHA만 REST 병합(sha 가드) → 디스패치 재실행
  dispatch (live일 때만): 원자적 claim(ref 생성) / 수정 라운드 표시(status) → /fire
        │
        ▼
Claude Code 예약 작업 (새 클라우드 세션, 구독 사용량)
  지정 브랜치에서 그 작업 하나만 구현 → PR → CI·Guard가 검증 → 다음 디스패치가 판정
```

- 다음 작업은 **AI 완료 메시지가 아니라** GitHub의 병합 여부 + 해당 커밋의 필수 체크로 결정한다.
- 중복 방지: 디스패치 워크플로는 `concurrency`로 직렬화, 새 작업은 git ref 생성(이미 있으면 422로 실패)으로 원자적 선점, 수정 라운드는 커밋 상태 `harness/dispatch`로 한 번만.
- 실패 복구: 체크 실패 → 같은 PR에 수정 라운드(최대 3), 리스(6시간) 안에 PR이 없으면 시도 실패, 작업당 시도 3회 후 중단·알림.
- 병합: `automation=autonomous`이고 위험도가 `autoMergeRisks`에 있을 때만 워크플로가 병합. 그 외엔 "사용자 병합 대기". 브랜치 보호의 필수 체크가 최종 관문.
- 긴급 정지: `.harness/STOP` 파일 또는 저장소 변수 `HARNESS_STOP`. 이후 디스패치·병합 모두 차단. 이미 실행 중인 클라우드 세션은 AgentDock이 중지할 수 없으며 claude.ai/code에서 사용자가 중지(요약에 명시).
- 사용량: 구독 사용량은 외부에서 측정할 수 없으므로 "확인 불가"로 두고, **일일 디스패치 수**(`maxDispatchPerDay`)로 센다. 숫자면 상한, `null`이면 제한 없음(AgentDock은 사용자 결정으로 `null`, D49).

## 3. 보안·권한

| 항목 | 정책 |
| --- | --- |
| GitHub 토큰 | 기본 `GITHUB_TOKEN`. plan 잡은 읽기 전용, 쓰기는 merge/dispatch 잡에만 최소 범위(`contents`, `statuses`, `pull-requests`, `actions`) |
| 예약 작업 토큰 | GitHub Actions Secrets(`HARNESS_ROUTINE_TOKEN`, `HARNESS_ROUTINE_FIRE_URL`)에만. 브라우저 확장에 저장하지 않음 |
| 외부 PR | 디스패치 워크플로엔 PR 트리거가 없음. 스케줄러는 포크 PR을 무시. Guard는 비밀 없이 실행, 포크의 `harness/*` 브랜치 거부 |
| AI 세션의 경계 | `harness/*` PR이 `.harness/`·`.github/`를 바꾸면 Guard 실패. 큐·정책은 사용자 PR로만 변경 |
| 신뢰되지 않은 데이터 | `/fire` 텍스트엔 큐의 작업 정의와 실패한 체크 **이름**만. CI 로그·PR 코멘트·이슈 본문은 넣지 않음. 세션 프롬프트가 그 외 텍스트를 데이터로 취급하도록 명시 |
| Claude 자격증명 | 로그인 토큰·쿠키·세션 정보 수집·재사용 금지(공식 고지 준수) |

## 4. 사용자가 해야 하는 설정 (한 번)

1. claude.ai/code/routines에서 예약 작업 생성: 저장소 `oyueo-mm/AgentDock`, 프롬프트는 [routine-prompt.md](routine-prompt.md), 트리거는 **API만**. 생성 후 Fire URL과 토큰 복사.
2. 저장소 Settings → Secrets and variables → Actions:
   - Secrets: `HARNESS_ROUTINE_FIRE_URL`, `HARNESS_ROUTINE_TOKEN`
   - Variables: `HARNESS_LIVE=true` (끄려면 삭제)
3. claude.ai 설정에서 추가 사용 크레딧(usage credits)이 꺼져 있는지 확인.
4. 첫 작업을 `.harness/queue.json`에 넣고 `config.json`을 `enabled: true`, `mode: "live"`로 바꾸는 PR 병합. 그 전까지는 Dry Run 요약만 Actions에 표시된다.
5. (권장) main 브랜치 보호의 필수 체크에 `check`(확장 CI)와 `guard`(Harness Guard) 추가.

## 5. 연속 실행과 자동 병합 (2단계)

작업 하나의 흐름: `start`(작업자 세션이 PR 생성) → 필수 검사 + Guard → 실패 시 `fix`(최대 `maxFixRounds`) → 통과하면 `review`(새 세션이 같은 head 커밋을 독립 검증) → 통과 판정이면 `merge`(sha 고정 병합) → 병합이 Dispatch를 다시 실행해 의존 작업 `start`.

- **자동 병합 대상**: `automation: autonomous`, 위험도가 `autoMergeRisks`, 종류(`kind`)가 `autoMergeKinds`(docs·tests·improvement), `allowedPaths`가 선언된 작업만. 그 밖은 검증 통과 후 사용자 병합 대기.
- **변경 범위 검사**: Harness Guard가 base 커밋의 코드·설정으로만 실행해, 바뀐 파일(이름 변경 전 경로 포함)이 `allowedPaths` 안이고 `protectedPaths`(+ 항상 `.github/`, `.harness/`) 밖인지 본다. 보안 정책·권한(manifest)·스크립트·하네스 제어 코드·패키지 파일은 보호 경로다.
- **독립 검증 판정**: 검증 세션은 코드를 바꾸지 않고 `harness-review/<task>/<head sha>-pass|fail` 브랜치 ref를 그 커밋에 만든다. 스케줄러는 워크플로가 `harness/review-dispatch` 상태를 남긴 그 커밋의 판정만 인정한다(작업자가 스스로 통과 판정을 만들어도 무시). head가 바뀌면 다시 검증한다. 불합격은 실패한 검사 `review`로 보고 fix 라운드로 간다.
- **예산**: start·fix·review가 모두 하루 디스패치 수에 포함된다. 병합은 AI를 쓰지 않으므로 포함하지 않는다.
- **계획 단계 재확인**: PR의 워크플로 파일 변경은 Guard·CI 결과 자체를 바꿀 수 있으므로, main 코드로 도는 Dispatch plan이 PR 변경 파일 목록을 직접 받아 범위 검사를 다시 한다. 위반이면 `failed`(병합·검증 없음), 목록을 못 받으면 `unknown`.
- **멈춤 장치**: 병합 실패는 `harness/merge` 실패 상태로 남겨 재시도 반복을 막고(`unknown` + 사용자 안내), 호출 실패한 fix·review 표시는 `error`로 무효화한다. 열린 하네스 PR은 상태와 관계없이 동시 작업 1개 자리를 차지한다. 검증 호출 직전에 그 커밋의 기존 판정 ref를 지운다.
- **시작 승인**: autonomous는 자동 병합 범위만 넓힌다. high·critical 작업 시작은 항상 `approved: true`가 필요하다.
- **한계**: 작업자와 검증자는 같은 예약 작업(같은 GitHub 권한)이라 권한 분리가 아니라 맥락 분리다. 판정 위조는 위 상태 표시 조건으로 줄였지만 완전히 막지는 못한다. 그래서 자동 병합은 보호 경로 밖의 저위험 변경으로 한정한다.

## 6. 실험 승인 수명주기

자동 실행은 사용자가 승인한 **실험** 안에서만 돈다. 승인은 `.harness/experiment.json`(사용자 PR로만 변경)이다.

```json
{ "version": 1, "id": "exp-2026-12-14", "approvedAt": "2026-12-14T00:00:00Z", "expiresAt": "2026-12-15T00:00:00Z",
  "maxDispatches": 4, "goalTasks": ["task-a", "task-b"] }
```

- 파일이 없거나 형식이 틀리면 아무것도 실행·병합하지 않는다(`not_approved`/`invalid`).
- `approvedAt` 이후의 디스패치(start·fix·review)만 센다. `maxDispatches`에 닿으면 `exhausted`. GitHub 기록에서 계산하므로 24시간 한도가 풀려도 다시 켜지지 않는다. 이미 검증된 PR의 병합(AI 없음)만 허용.
- `expiresAt`이 지나면 `expired`, `goalTasks`가 모두 완료되면 `goal_reached`: 디스패치와 병합 모두 멈춘다.
- 재개는 새 `id`·`approvedAt`의 experiment.json 병합으로만. 종료가 기록된 id(`harness-state/<id>/*`)는 기한·횟수를 늘려도 다시 켜지지 않는다.
- 사용 횟수는 하네스 브랜치·PR·상태 표시에서 센다. PR 없는 하네스 브랜치를 손으로 지우면 횟수가 줄어드니 지우지 않는다.
- 디스패치·병합 직전에 워크플로가 main의 STOP·config.json·experiment.json을 다시 읽어 정지 여부, `enabled`·`live`, 같은 실험 id, 만료 전인지 재검사한다(실패 시 아무것도 안 함).
- 종료 상태와 사유는 Dispatch 요약에 표시되고, live일 때 `harness-state/<id>/<state>` ref로 남는다.
- 일일 한도(`maxDispatchPerDay`)는 별도 상한이다. `maxDispatches`와 `maxDispatchPerDay`는 `null`로 적으면 제한 없음이고, 값이 빠지면 잘못된 파일로 본다. 제한이 없어도 작업당 시도·수정 라운드 상한, 커밋당 리뷰 1회, 만료, STOP은 그대로다.
- 승인 파일 만들기: `node packages/harness/dist/harness-cli.mjs experiment-new --queue .harness/queue.json --id exp-2 --hours 48 --max 4 --goal task-a --out .harness/experiment.json`. 파일만 만들고 아무것도 켜지 않는다(기존 파일은 `--force` 없이는 덮어쓰지 않음). 시작 조건: 사용자가 PR로 검토·병합, STOP 삭제, config `enabled`·`live`, 저장소 변수 `HARNESS_LIVE=true`.
- 승인 상한: 한 실험은 최대 168시간, 횟수는 20회 이하 또는 `null`(제한 없음). config 상한: 하루 4회 이하 또는 `null`(제한 없음), 동시 2개, 자동 병합은 `low` 위험의 docs/tests/improvement만, 독립 리뷰 필수. CI(`harness` 작업)의 `validate`가 config·queue·experiment를 PR 단계에서 검사하고, 스케줄러도 계획 시점에 같은 상한을 다시 검사해 넘으면 아무것도 하지 않는다(`harness`가 필수 체크가 아니어도 실행 전에 막힘).

## 7. 모델 등급

어떤 실행에 어떤 모델을 쓸지는 `.harness/config.json`의 `models`가 정한다. 코드에는 모델 이름이 없다.

- `tiers`: 등급 이름 → 모델 ID. `routes`: 위에서부터 처음 맞는 규칙의 등급을 쓴다(조건: `action`, `risk`, `kind`, `minRound`=수정 라운드). 맞는 규칙이 없으면 `default`.
- 현재 배정: 구현과 첫 수정은 `standard`, 독립 검증·high/critical 위험·security/config 종류·두 번째 수정부터는 `high`.
- **모델을 실제로 정하는 것은 예약 작업 설정이다.** [`/fire`](https://code.claude.com/docs/en/routines)는 `text`만 받고 모델은 예약 작업마다 저장된다. 그래서 등급마다 예약 작업을 하나씩 두고 Dispatch가 등급에 맞는 것을 호출한다.
  - `high` 등급 전용: Secrets `HARNESS_ROUTINE_FIRE_URL_HIGH`, `HARNESS_ROUTINE_TOKEN_HIGH`(항상 한 쌍. 하나만 있으면 실행하지 않는다).
  - 전용 비밀값이 없으면 기본 예약 작업(`HARNESS_ROUTINE_FIRE_URL`)으로 실행하고, 요약에 `scheduled task: default`로 표시한다. 이때 실제 모델은 기본 예약 작업의 모델이다.
  - 전달 내용의 `model`은 원하는 모델 표시이며 세션의 모델을 바꾸지 못한다. 작업자가 PR에 적는 `Harness-Model`은 자기 보고라 참고용이다.
- 형식 오류, 없는 등급, 알 수 없는 조건은 CI의 `validate`가 막고, 스케줄러도 실행 전에 거부한다. 모델 ID가 실제로 있는지는 확인하지 않는다.

**새 모델이 나오면**
1. `.harness/config.json`의 `tiers`에서 해당 ID를 바꾸는 PR을 병합한다(코드·테스트 수정 없음).
2. 그 등급 예약 작업의 모델을 같은 모델로 바꾼다. 노력 수준(effort)도 예약 작업에서 정한다.
3. 등급을 새로 만들 때는 `tiers`·`routes`에 추가하고 `_<등급 대문자>` 비밀값 한 쌍을 등록한다.

`models`를 지우면 이전처럼 기본 예약 작업만 쓴다. 다른 저장소에 새로 설치하면 이 설정이 복사된다. 이미 설치된 저장소의 `config.json`은 유지되므로 따로 바꾼다.

## 8. 검증 현황

- 실사용 확인(2026-12-12~13): `/fire` 호출, 예약 작업의 브랜치 푸시·PR 생성, GitHub 실제 수집, 중복 선점 방지, 독립 리뷰 통과 → 같은 sha 자동 병합, 후속 작업 자동 착수, 일일 4회 상한.
- 가상 검증만: 수정 루프(CI 실패 → fix), 리뷰 실패 → 재수정, 실험 만료·소진·목표 달성·종료 기록 후 재사용 거부, STOP, 상한 초과 설정 거부는 `tests/simulation.test.ts`의 가상 GitHub 전체 수명주기로, 병합 실패 기록은 스케줄러 단위 테스트로 확인. 시뮬레이터는 작업자 실행을 한 번에 끝내므로 실행 중 상태(PR 생성 전, 결과 대기)는 단위 테스트에만 있다. 결과는 [verification.md](verification.md).
