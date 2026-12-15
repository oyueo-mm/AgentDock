# 다른 저장소로 확장: 설치 도구·템플릿·프로젝트별 권한/예산

대상 후보: YachtLab, MJU Find(명지대 분실물 센터), SnapPrompt. **실제 자동 실행은 저장소마다 사용자 승인을 따로 받는다.** 현재 실험은 AgentDock만.

## 1. 구성 원칙
- **저장소마다 독립**: 상태(브랜치·PR·검사)와 정책(`.harness/`)은 각 저장소에 있다. 중앙 서버나 공유 상태 없음.
- **예약 작업도 저장소마다 하나**: 지침·토큰·연결 저장소가 그 저장소 하나로 묶인다. 토큰 하나가 새도 다른 저장소에는 영향이 없고, 끄기도 저장소 단위.
- **설치는 꺼진 상태로**: `enabled: false`, `dry_run`, `supervised`, 자동 병합 없음, 하루 1회, 동시 1개.
- **하네스 코드 고정**: `.harness/bin/harness-cli.mjs`(의존성 없는 단일 파일)를 복사한다. `.harness/`는 보호 경로라 AI 작업이 바꿀 수 없고, 갱신은 설치 도구 재실행 PR로만.

## 2. 설치 도구
```
cd packages/harness && npm ci && npm run build:cli
node dist/harness-install.mjs --target ../YachtLab --repo <owner>/YachtLab \
  --check <CI job 이름> [--check ...] [--protect supabase/] [--per-day 1] [--active 1] [--base main]
```
- 쓰는 파일: `.github/workflows/harness-dispatch.yml`(대상 저장소 이름으로 고정), `harness-guard.yml`, `.harness/{bin/harness-cli.mjs, config.json, queue.json(빈 큐), templates/docs-task.json, routine-prompt.md, README.md}`.
- 네트워크·비밀값·저장소 설정을 건드리지 않는다. 기존 파일은 덮어쓰지 않는다(`--force` 필요). 결과는 사람이 검토하고 브랜치·PR로 올린다.
- 템플릿은 AgentDock 자체 워크플로와 안전 속성(포크 PR 경로 없음, base 코드만 실행, sha 고정 병합, 검증·병합 실패 표시)이 같은지 테스트로 확인한다.

## 3. 프로젝트별 권한·예산
| 항목 | 위치 | 기본값 | 상한(설치 도구) |
| --- | --- | --- | --- |
| 하루 AI 실행(start·fix·review) | `config.maxDispatchPerDay` | 1 | 4 |
| 동시 작업 | `config.maxActiveTasks` | 1 | 2 |
| 자동 병합 위험도·종류 | `autoMergeRisks`·`autoMergeKinds` | 없음 | 저장소별 승인 PR로만 |
| 보호 경로 | `protectedPaths` | `.github/ .harness/ CLAUDE.md AGENTS.md` 패키지·잠금 파일 `scripts/ docs/policies/` | `--protect`로 추가(인증·DB 마이그레이션·결제 등) |
| 필수 검사 | 작업 `requiredChecks` | `guard` + `--check` | `guard` 없으면 자동 병합 불가 |
| 켜기 | 저장소 변수 `HARNESS_LIVE` | 없음 | 사용자만 |

**계정 전체 예산**: 모든 저장소의 예약 작업 실행은 같은 구독 사용량과 계정 한도(예약·API 실행 시간당 100회)를 나눠 쓴다. 저장소별 `maxDispatchPerDay` 합계를 사용자가 정한 계정 일일 예산 이하로 유지하고, 그 표를 이 문서 아래에 기록한다. 추가 사용 크레딧·별도 유료 API는 계속 사용하지 않는다.

현황 표는 `node packages/harness/dist/harness-cli.mjs fleet --repos oyueo-mm/AgentDock=.,owner/repo=../repo --budget 4`로 만든다(읽기 전용, 각 저장소의 `.harness/` 파일 기준). 실행 가능한 저장소의 하루 상한 합계가 계정 예산을 넘거나 정책 파일이 잘못되면 종료 코드 1. 이 도구는 아무 저장소도 켜거나 한도를 바꾸지 않는다.

| 저장소 | 상태 | 하루 | 동시 | 자동 병합 |
| --- | --- | --- | --- | --- |
| AgentDock | 정지(STOP, 승인 없음) | 4 | 1 | docs·tests·improvement, low |
| YachtLab | 미설치 | – | – | – |
| MJU Find | 미설치 | – | – | – |
| SnapPrompt | 미설치 | – | – | – |

### 공유 예산 강제 제어 (설계·가상 검증 완료, 실제 연결은 두 번째 저장소 활성화 때)
- `.harness/fleet.json`: `{ "version": 1, "accountDailyBudget": 4, "repos": [{ "repo": "owner/a" }, { "repo": "owner/b", "maxShare": 1 }] }` — 사용자 PR로만 변경. 계정 예산 상한 8.
- 각 저장소의 plan 단계가 `collect --fleet .harness/fleet.json`으로 목록의 모든 저장소에서 최근 24시간 AI 실행(선점·수정·리뷰)을 읽기 전용으로 센다.
- `fleetGate`: 목록에 없음, 한 저장소라도 못 읽음, 파일 오류 → 실행 안 함(fail closed). 합계 ≥ 예산 또는 저장소 몫(`maxShare`) 소진 → 실행 안 함. 검증 끝난 병합은 AI를 쓰지 않으므로 계속한다.
- 게이트는 거부만 한다. 예산이나 한도를 스스로 늘리지 않는다.
- 저장소마다 `baseBranch`·`branchPrefix`가 다르면 fleet.json 항목에 적는다(없으면 읽는 저장소의 값을 쓴다). `--fleet` 파일이 없으면 실행 안 함.
- **한계**: 각 저장소의 실행은 서로 잠그지 않으므로 두 저장소가 같은 순간에 계획하면 같은 남은 예산을 보고 둘 다 실행할 수 있다. 최악의 초과는 24시간당 (저장소 수 − 1)회. 설치 도구가 저장소별로 실행 분(minute)을 흩어 놓아(`scheduleFor`) 겹칠 가능성을 줄인다. 정확한 상한이 필요하면 예산을 그만큼 낮게 잡는다.
- 워크플로 기본 토큰으로 읽으므로 **공개 저장소만** 셀 수 있다. 비공개 저장소는 읽지 못해 항상 실행 안 함(새 토큰은 별도 승인 필요).
- 가상 검증: 저장소 둘(각 하루 4회)이 예산 4를 나눠 쓰는 시뮬레이션(실행 시각이 겹치지 않는 경우)에서 게이트 없으면 하루 4회 초과, 있으면 4회, 병합은 계속(`tests/fleet-budget.test.ts`).
- 연결 시 할 일: 두 저장소 workflow의 collect에 `--fleet` 추가, 각 저장소에 같은 fleet.json. 모든 저장소가 같은 `branchPrefix`를 써야 한다.

## 4. 저장소 하나 켜는 순서 (각 단계 사용자 승인)
1. 설치 도구 실행 → PR(꺼진 상태) → 그 저장소 CI 통과 후 병합. Dry Run 요약 확인.
2. 그 저장소용 예약 작업 생성(API 트리거만, 그 저장소만 연결), Secrets 등록.
3. 저위험 문서·테스트 작업 1개로 첫 실행(하루 1회, supervised). 결과 기록.
4. 연속 실행·자동 병합은 AgentDock 실험 결과를 본 뒤 저장소별로 승인받아 설정 PR.

## 5. 남은 설계 과제
- 저장소마다 CI job 이름이 달라 `--check`를 정확히 넣어야 한다(없는 이름이면 영원히 `pending` → 병합 안 됨, 안전 쪽 실패).
- 설치본 갱신: 버전 표시 주석(template v1)을 보고 재설치 PR. 자동 갱신 없음.
- 여러 저장소 상태를 한눈에 보는 화면은 AgentDock 확장의 하네스 패널 후보(읽기 전용, 공개 저장소면 토큰 불필요).
