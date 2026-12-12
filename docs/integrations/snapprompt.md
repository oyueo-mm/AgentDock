# SnapPrompt 연동 (v0.7.0)

SnapPrompt(https://oyueo-mm.github.io/SnapPrompt/, 정적 웹앱)의 `docs/AGENTDOCK.md` 1~3단계에 맞춘 AgentDock 쪽 구현. 서버 없음, 자동 전송 없음.

## AgentDock → SnapPrompt (딥링크, 구현됨)
세션 줄의 **SnapPrompt** 버튼 또는 명령 팔레트 "SnapPrompt 열기 · 프로젝트":
```
https://oyueo-mm.github.io/SnapPrompt/?target=claude&project=p-xxxxxxxx&return=chrome-extension://nhpklcbloldfeobacdhhokdiokoolfce
```
- `project`: 프로젝트 키의 해시 토큰 `p-` + 8자(영소문자·숫자). claude.ai 프로젝트 ID·이름은 URL에 넣지 않는다(정적 호스트 로그에 남을 수 있음). 같은 프로젝트는 항상 같은 토큰 → SnapPrompt의 프로젝트별 복사 설정이 유지됨.
- `return`: 결과를 받을 AgentDock origin. 확장 ID는 manifest `key`로 고정.

## SnapPrompt → AgentDock (postMessage, AgentDock 수신 구현됨)
AgentDock 패널이 `window.open`으로 연 창에서만 받는다.
```ts
opener.postMessage({ type: 'snapprompt/result', version: 1, project, target, markdown, images: [{ name, png: Blob, width, height }], composite?: Blob }, returnOrigin)
```
수신 검증: `event.source`가 AgentDock이 연 창 / `event.origin === 'https://oyueo-mm.github.io'` / type·version 일치 / `project` 토큰이 등록된 프로젝트 / 지시문 비어 있지 않음 / PNG만.
- 지시문은 그 프로젝트의 **지시문 대기열**에 추가(복사 전 대상 확인은 기존 규칙 그대로).
- 이미지는 패널 메모리에만 두고 "이미지 복사" 버튼 제공(저장·전송 없음). 패널을 닫으면 사라짐.

## SnapPrompt 쪽에 필요한 작업 (SnapPrompt 프로젝트 담당)
1. `return` 허용 목록에 `chrome-extension://nhpklcbloldfeobacdhhokdiokoolfce` 추가(정확히 일치).
2. `window.opener`와 허용된 `return`이 있을 때 "AgentDock으로 보내기" 버튼 표시 → 위 형식으로 `postMessage(…, return)`.
3. `project` 토큰 형식 `p-[a-z0-9]{8}` (이미 허용 문자 범위 안).

## 보안 메모 (독립 검토 반영)
- origin 검사는 `https://oyueo-mm.github.io` 단위라 같은 계정의 다른 GitHub Pages도 같은 origin입니다. 그래서 AgentDock이 연 창 핸들과, 그 창을 열 때 지정한 프로젝트 토큰이 모두 일치해야만 받습니다.
- 이미지는 PNG만, 장당 10MB·합계 50MB·최대 20장까지 받습니다. 텍스트는 20,000자에서 자릅니다.
