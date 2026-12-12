# Harness 선행 연구 — 적용 가능성 비교

조사일: 2026-12-12. 출처는 공식 문서·Anthropic 엔지니어링 글 위주. 가격·한도·약관은 자주 바뀌므로 구현 직전에 다시 확인한다.
**원칙: 공식 API나 별도 과금 기능을 Claude Max 구독으로 무료 실행할 수 있다고 가정하지 않는다.**

## 1. 핵심 결론 (요약)

1. **Claude Code 웹 세션에 지시문을 보내는 공식 API는 없다.** AgentDock이 claude.ai 입력창에 자동 입력·전송하는 방식은 Executor로 채택하지 않는다(비공식 인터페이스, P0 정책의 "사용자 대신 승인 클릭 금지"와 같은 선). 웹 세션 대상은 **Assisted(지시문 준비 → 사용자가 전송)** 까지만 지원한다.
2. 공식적으로 "Claude Code 웹 세션을 자동으로 시작"하는 경로는 **Claude Code 예약 작업(구 Routines)** 이다. 일정·API(`/fire`)·GitHub 이벤트 트리거로 클라우드 세션을 새로 만든다. 구독 사용량을 소모하고, research preview이며 시간당 실행 한도가 있다.
3. CI 쪽 자동 실행은 **Claude Code GitHub Action**(API 키 또는 `claude setup-token` 구독 토큰)과 **Codex `codex exec` / Codex GitHub Action**(CI는 API 키 권장)이 공식 경로다. 둘 다 GitHub Actions 분 + 모델 사용량(API 종량 또는 구독)이 든다.
4. **Agent SDK로 제품/서비스를 만들면 API 키 인증이 원칙**이다. 제3자 앱이 Free/Pro/Max 자격증명을 대신 쓰거나 claude.ai 로그인/세션 토큰을 수집·중계하는 것은 금지된다. → AgentDock은 Claude 자격증명을 수집·저장하지 않는다. Agent SDK 기반 Executor는 "API 키 별도 과금" 기능으로만 표시한다.
5. 독립 검증은 Anthropic 연구 모두에서 효과가 컸다(Planner–Generator–Evaluator, Playwright 기반 평가자, 거의 완벽한 테스트 오라클). 하지만 비용이 크다(아래 수치). 모델이 혼자 안정적으로 하는 작업엔 Evaluator를 생략할 수 있게 설계한다.
6. 따라서 권장 구조는 **하이브리드**: 확장 프로그램 = 제어판(상태·승인·예산·긴급 정지·결정론적 스케줄러), GitHub(Actions·필수 체크) + 예약 작업 = 브라우저가 꺼져도 도는 실행 평면. 구체안은 [hybrid-harness.md](hybrid-harness.md) (2026-12-12 갱신: API 트리거를 주 경로로, GitHub 트리거·정기 실행은 보조/미사용).

## 2. 연구 자료

| 자료 | 핵심 내용 | AgentDock 적용 |
| --- | --- | --- |
| [Effective harnesses for long-running agents](https://anthropic.com/engineering/effective-harnesses-for-long-running-agents) (2025-11-26) | 초기화 에이전트가 기능 목록 JSON(전부 failing으로 시작)·`claude-progress.txt`·`init.sh`·첫 커밋을 만들고, 이후 코딩 에이전트는 세션당 기능 1개씩 진행 후 커밋+진행 기록. 조기 완료 선언·미검증 완료 표시가 주요 실패. 브라우저 자동화로 사용자처럼 테스트하자 크게 개선 | 작업 = 명시적 완료 조건(requiredChecks). 완료 메시지로 완료 처리 금지. 인수인계 파일(Context Manager) 형식 채택 |
| [Harness design for long-running application development](https://anthropic.com/engineering/harness-design-long-running-apps) (2026-03-24) | Planner→Generator→Evaluator. 스프린트 계약(완료 기준을 구현 전에 합의). Evaluator는 Playwright MCP로 실제 앱 클릭, 하드 임계값. 기본 Claude는 관대한 QA라 프롬프트 튜닝 필요. 솔로 20분/$9(핵심 기능 미동작) vs 하네스 6시간/$200, Opus 4.6에선 스프린트 제거·평가 1회로 단순화 | Evaluator·Browser Tester 분리. 작업 유형별 단계 생략 허용하되 필수 검증 유지. 모델이 바뀌면 하네스 구성요소를 하나씩 빼 보며 재평가 |
| [Building a C compiler with a team of parallel Claudes](https://anthropic.com/engineering/building-c-compiler) (2026-02-05) | 16 에이전트, 오케스트레이터 없이 `current_tasks/` 잠금 파일 + git 동기화로 작업 선점. 약 2,000 세션·2주·약 $20,000. 검증기가 거의 완벽해야 함, 출력은 짧게(로그 파일로), 큰 단일 작업엔 병렬이 무력 → 오라클(GCC)로 분할. 에이전트가 `pkill -9 bash`로 자기 루프를 죽인 사례 | 자원 잠금(브랜치·파일), 결정론적 작업 선택, 테스트 출력 요약. 병렬은 독립 작업에만. 실행 환경 격리 |
| [Agent harness design: 3 patterns](https://claude.com/resources/articles/harnessing-claudes-intelligence) | 하네스 설계 패턴 소개(Anthropic) | 참고 |
| Context Engineering(일반) | 작업별 최소 맥락, 압축 vs 리셋+구조화된 인수인계 | Context Manager: 작업별 맥락 패키지, 체크포인트, 새 세션 인수인계 |

## 3. 실행 인터페이스 비교

| 기술 | 공식 여부 | 인증 | 비용 | 구독 지원 | 약관·보안 포인트 | AgentDock 용도 |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code 웹(claude.ai/code) 세션 | 공식 제품, **외부 제어 API 없음** | 사용자 로그인 | 구독 사용량 | Pro/Max 등 | DOM 자동 입력·전송은 비공식 → 사용 안 함 | 상태 감지(P0), 지시문 준비·복사(Assisted) |
| [Claude Code 예약 작업(Routines)](https://code.claude.com/docs/en/routines) | 공식, **research preview** | 작업별 bearer 토큰(`/fire`, beta 헤더 `experimental-cc-routine-2026-04-01`) | 구독 사용량 차감. 시간당: 예약 실행 100/계정, Run now+API 30/작업, API 100/계정. 초과 시 대기/실패, 사용 크레딧 켜면 종량 | Pro/Max/Ultra/Team/Enterprise | 토큰 소지자는 누구나 실행 가능 → 비밀 보관. fire `text`는 프롬프트가 명시적으로 참조해야만 사용 | **P2 Executor 1순위**: 준비된 작업을 새 클라우드 세션으로 시작. GitHub 트리거로 PR 이벤트 연동 |
| [Claude Code GitHub Action](https://code.claude.com/docs/en/github-actions) | 공식 | `ANTHROPIC_API_KEY`(API 종량), `CLAUDE_CODE_OAUTH_TOKEN`(구독, `claude setup-token`), OIDC 연동, Bedrock/Vertex/Foundry | GitHub Actions 분 + 토큰(API 또는 구독) | 예(OAuth 토큰) | 앱 권한 범위 넓음. 쓰기 권한 사용자·봇 루프 방지 검사 내장. 조직 공유 비밀엔 API 키 권장 | CI 내 구현·리뷰·자동 수정. `--max-turns`, 워크플로 timeout, concurrency로 상한 |
| Claude Agent SDK | 공식 | **제품/서비스는 API 키**(Console/클라우드) | API 종량 | 개인 Claude Code 사용 외 구독 OAuth 사용 불가 | [법적 고지](https://code.claude.com/docs/en/legal-and-compliance): 제3자 앱이 구독 자격증명 경유 금지, 세션 토큰 수집 금지 | P3 선택 기능(사용자 API 키, 별도 과금 명시) |
| Claude Code Hooks / Skills / MCP / Subagents | 공식(Claude Code 구성) | 세션 내부 | 세션 사용량 | 예 | 훅은 셸 명령 실행 → 저장소에 넣으면 모든 세션에 적용 | Hooks: Stop/PreToolUse로 상태 신호·정책 차단. Skills: Planner/Evaluator 지시문 재사용. Subagents: 세션 내 독립 검증 |
| [Claude in Chrome](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome) | 공식 확장 | 사용자 로그인 | 구독 사용량 | 유료 플랜, Chrome만 | 자체도 "여전히 위험" 명시. 다른 확장이 호출할 공개 API 없음 | Browser Tester: Claude Code 세션이 Chrome 연동으로 사용. AgentDock은 검증 요청서만 준비, 내부 인터페이스 접근 금지 |
| [Codex `codex exec`](https://learn.chatgpt.com/docs/non-interactive-mode) / [Codex GitHub Action](https://developers.openai.com/codex/github-action) | 공식 | CI는 `CODEX_API_KEY` 권장(해당 단계에만). ChatGPT 관리 인증은 신뢰된 러너 한정 | API 종량 또는 ChatGPT 플랜 | 제한적 | 기본 read-only 샌드박스, `--output-schema`로 구조화 결과, `--json` 이벤트 스트림, `resume` | 교차 검증자(Evaluator) 또는 대체 Executor. 결과는 JSON 스키마로 받아 엔진 이벤트로 변환 |
| GitHub Actions | 공식 | GITHUB_TOKEN/App | 공개 저장소 무료 분, 비공개는 한도 | — | 브랜치 보호·필수 체크는 저장소 설정 변경(사용자 승인 필요) | 검증 증거의 기준(커밋 SHA별 체크 결과), 이벤트 기반 오케스트레이션 |
| DAG 엔진(Temporal·Inngest·Airflow 등) | 외부 서비스/서버 | — | 인프라 비용 | — | 외부 전송·운영 부담 | 채택 안 함. 확장 내 최소 결정론 엔진(`packages/harness`) + GitHub를 영속 실행 평면으로 |
| Git worktree | git 기능 | — | 무료 | — | 로컬 전용 | 확장은 git 실행 불가. 클라우드 세션은 세션별 컨테이너로 이미 격리 → 엔진은 브랜치·파일 잠금 키로 충돌 방지. 로컬 RC 세션에서만 worktree 사용 |

## 4. 비용 감각 (공개 수치, 참고용)

- 하네스 1회 앱 개발: 약 6시간·$200(Opus 4.5), 약 3시간 50분·$124.70(Opus 4.6). 솔로 에이전트 20분·$9.
- 16 에이전트 2주: 약 20억 입력·1.4억 출력 토큰, 약 $20,000.
- 결론: Autonomous는 작업별 예산·자동 중지가 필수다. 구독 사용량은 외부에서 정확히 측정할 수 없으므로 **측정 불가로 표시**하고, 측정 가능한 경로(API 응답 usage, Codex `--json`의 turn usage)만 수치로 기록한다.

## 5. 남은 확인 항목 (실사용 필요)

- 예약 작업 `/fire` 응답 형식과 세션 URL로 실행 상태를 조회할 공식 수단이 있는지(없으면 GitHub 이벤트·PR 상태로 추적).
- Claude in Chrome을 Claude Code **웹** 세션에서 쓸 수 있는 범위(공식 문서는 Claude Code 로컬·데스크톱 연동 위주).
- Codex SDK 문서 세부(이번 조사에서 상세 미확인).
