# AGENTS.md

모든 AI 에이전트(Codex 포함)는 [CLAUDE.md](CLAUDE.md)의 규칙을 동일하게 따른다.
독립 검증 시: `npm ci && npm run check && npm run test:e2e` 결과와 함께, 실제 로그인 환경이 필요한 항목은 [docs/verification/manual-checklist.md](docs/verification/manual-checklist.md) 기준으로 보고한다.

브라우저 검증: 사용자에게 요청하기 전 Playwright(`npm run test:e2e`) 또는 Claude in Chrome으로 대신할 수 있는지 먼저 확인한다. 실행하지 못한 검증은 완료로 보고하지 않는다. 구현자와 검증자는 가능한 한 분리한다. 상세: [docs/policies/browser-verification.md](docs/policies/browser-verification.md)
