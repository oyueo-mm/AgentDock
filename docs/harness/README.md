# AgentDock Harness

하네스 엔지니어링 기반 자율 개발 오케스트레이션의 설계와 코어 구현. 기존 P0 확장 개발과 독립적으로 진행한다.

| 문서 | 내용 |
| --- | --- |
| [research.md](research.md) | 기술·공식 인터페이스 비교(비용·인증·구독·약관·보안), 핵심 결론 |
| [architecture.md](architecture.md) | 실행 모드, 모듈, Executor 어댑터, 파이프라인, UI, Claude in Chrome, IdeaDock |
| [workflow-engine.md](workflow-engine.md) | 상태 머신·DAG·중복 실행 방지·복구·검증 규칙 |
| [policies.md](policies.md) | 자동화 경계, 신뢰되지 않은 데이터, 승인, 실패 처리, 토큰 최적화 |
| [verification.md](verification.md) | 가상 검증 vs 실제 연동 검증 기록 |
| [hybrid-harness.md](hybrid-harness.md) | 예약 작업(실행) + GitHub(상태·증거) 하이브리드 구조, 실행 방식 비교, 보안·설정 |
| [routine-prompt.md](routine-prompt.md) | 예약 작업에 저장할 작업자 프롬프트 |
| [roadmap.md](roadmap.md) | P1~P3 단계와 사용자 결정 필요 항목 |

코드: [`packages/harness`](../../packages/harness) — 의존성 없는 순수 TS 엔진(자체 `package.json`·Vitest). CI: `.github/workflows/harness.yml`. 클라우드 스케줄러: `.github/workflows/harness-dispatch.yml`(기본 Dry Run), 경계 검사: `harness-guard.yml`. 큐·정책: [`.harness/`](../../.harness).

PR #1(phase0/prototype) 병합 후 할 일: `docs/MASTER-ROADMAP.md`·`docs/DECISIONS.md`·`CLAUDE.md` 문서 위치 목록에 이 폴더를 연결하고, 엔진을 서비스 워커에 탑재한다. (충돌을 피하려고 이번 변경에서는 해당 파일을 수정하지 않았다.)
