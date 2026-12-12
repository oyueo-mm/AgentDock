# 워크플로 엔진 (P1 기본) — `packages/harness`

결정론적 상태 머신 + DAG. 네트워크·LLM 호출 없음. 입력은 사용자 명령과 이벤트, 출력은 실행 명령(DispatchCommand)과 알림이다.

## 상태와 전이

`pending → ready → running → verifying → passed → completed` 가 기본 경로. 전체 표는 `src/state-machine.ts`의 `TRANSITIONS`이며 표에 없는 전이는 예외.

| 상태 | 의미 / 나가는 조건 |
| --- | --- |
| pending | 선행 작업 미완료. 모두 `completed`면 ready. 선행이 failed/cancelled면 `dependency_failed`로 막힘 |
| ready | 실행 가능. 정책·동시성·잠금·예산·긴급 정지 확인 후 running |
| awaiting_approval | 정책상 사용자 승인 필요. **`user` 출처만** 승인/거절 |
| running | 실행 중(리스 보유). 완료 보고 → verifying, 오류 → failed, 입력 요청 → awaiting_input, 하트비트 끊김·시간 초과 → unknown |
| awaiting_input | 사용자 입력 후 running |
| verifying | 보고된 커밋 SHA에 대한 독립 검증 대기. 모든 requiredChecks pass → passed |
| passed → completed | 정책 충족 시 완료. 후속 작업 해제 |
| failed | 재시도 가능이면 retrying → ready, 아니면 종료 상태로 남고 알림 |
| retrying | 재시도 예약(실패 요약 첨부) |
| paused | 사용자 일시 정지. 실행 중 외부 작업은 일시 정지 불가(명시) |
| cancelled / completed | 종료 |
| unknown | 상태 확인 불가. **절대 자동 성공 처리 안 함.** 재조정 결과로만 이동 |

## 중복 실행 방지

- **runId = `${taskId}#${attempt}`** 를 멱등 키로 Executor에 전달. Executor는 같은 키를 두 번 받으면 무시해야 한다.
- 이벤트는 `eventId`로 중복 제거(최근 5,000개, 스냅샷에 저장되어 재시작 후에도 유지). 거부된 이벤트도 기록해 재전송으로 통과하지 않게 한다.
- 현재 runId가 아닌 이벤트(늦게 도착한 이전 시도)는 `stale_or_unknown_run`으로 무시.
- running/verifying/awaiting_input/unknown 작업은 자원 잠금과 동시성 슬롯을 유지한다. 그래서 재시작 후 `unknown`이 된 작업은 재조정 전까지 같은 브랜치·파일에 새 실행을 허용하지 않는다.

## 재시작·연결 끊김 복구

1. 상태는 JSON 스냅샷(`snapshot()`)으로 저장(확장에선 `chrome.storage.local`, 전이마다 저장).
2. `WorkflowEngine.restore()`가 running/awaiting_input을 `unknown`으로 바꾸고 재조정을 요청한다.
3. 재조정(`reconcile.result`, Executor/CI 출처만): `running` → running, `finished`+SHA → verifying(검증은 여전히 필요), `not_found` → 실패(`run_lost`)로 재시도 경로, `unknowable` → unknown 유지 + 사용자 확인 알림.
4. 리스(`leaseMs`) 동안 하트비트가 없거나 `runTimeoutMs` 초과 → unknown.

## 재시도·루프 방지

- 같은 오류 서명당 기본 3회 재시도(`maxRetriesPerError`), 서명과 무관한 총 시도 상한(`maxAttemptsTotal`, 기본 8).
- `security`/`budget`/`permission`/`policy` 실패는 재시도하지 않고 **프로젝트 자동화를 정지**. 해제는 사용자만(`clearHalt`).

## 검증 규칙

- 완료 보고에는 커밋 SHA가 있어야 한다. 없으면 unknown.
- 검증 결과는 `ci`/`evaluator` 출처만 인정(구현 Executor 자기 검증 불가), SHA 불일치 증거는 거부.
- 체크 일부만 도착하면 계속 verifying. 하나라도 fail이면 실패 → 자동 수정 재시도.
- `merge`/`deploy`는 모든 선행 작업이 completed이고 그 requiredChecks가 전부 pass일 때만 실행(defense in depth). 선행이 없으면 거부.

## 신뢰 경계

- 승인, 입력 제공, 정책 변경, 재개, 정지 해제, 작업·프로젝트 등록은 `user` 출처만.
- 실행 이벤트는 executor/ci/evaluator 출처만. `external`(페이지·문서·PR 코멘트·모델 출력)은 어떤 상태도 바꾸지 못한다.
- 모델 출력은 `untrustedLog`에 데이터로만 저장. 다음 프롬프트에 넣을 땐 `fenceUntrusted()`로 감싼다.
- 긴급 정지는 누구나 걸 수 있고(안전 방향), 해제는 사용자만.

## 사용 예

```ts
const engine = new WorkflowEngine({ clock: Date.now, executors, globalMaxConcurrency: 3 });
engine.addProject({ id: 'p', name: 'AgentDock', repo: 'owner/repo', mode: 'supervised',
  automationConfirmed: false, autoMerge: false, autoDeploy: false, allowedExecutors: ['gh-actions'] }, 'user');
engine.addTasks(plan.tasks, 'user');
const { dispatch } = engine.tick();          // 결정론적, LLM 호출 없음
for (const cmd of dispatch) adapter.run(cmd); // 어댑터는 assertDispatchTarget 후 실행
engine.handleEvent(eventFromAdapterOrCI);     // 중복·출처·SHA 검사
await storage.set({ harness: engine.snapshot() });
```

## 한계 (현재)

- 우선순위 필드 없음(등록 순서 = 우선순위). 작업별 예산, 동적 병렬도 조절, 체크포인트 데이터 형식은 P2.
- 단일 인스턴스 가정. 여러 확장 인스턴스·여러 브라우저 간 분산 잠금은 다루지 않는다(실행 평면의 GitHub 상태가 최종 기준).
