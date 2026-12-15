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

## 확인 응답 `snapprompt/ack` v1 (AgentDock v0.8.0 구현)
SnapPrompt docs/AGENTDOCK.md 규격을 따릅니다.
- 보낸 창(`ev.source`)으로 `{ type: 'snapprompt/ack', version: 1, id, ok }`를 targetOrigin `https://oyueo-mm.github.io`로 보냅니다.
- `ok: true`는 이미지(IndexedDB)와 대기열 항목(`chrome.storage.local`)을 저장하고 **다시 읽어 확인한 뒤에만** 보냅니다.
- 거부: `format`(PNG 아님, 이미지 항목 이상, id 형식 오류), `unknown-project`(창을 연 프로젝트와 다름), `empty`, `too-large`(20,000자·20장·장당 10MiB·합계 50MiB 초과). 일부만 버리거나 자르지 않고 **전체 거부**합니다.
- `storage`: 저장이나 확인에 실패하면 쓴 것을 되돌리고 보냅니다. SnapPrompt `REASONS`에 `storage`가 없으면 원문 코드가 표시되므로 SnapPrompt 쪽에 문구 추가를 권장합니다.
- 같은 `id`를 다시 보내면 다시 저장하지 않고 같은 `ok: true`를 돌려줍니다. 동시에 두 번 와도 한 번만 저장합니다(원장 200건, 7일). 거부되었거나 저장에 실패한 id는 원장에 없으므로 같은 id로 재시도할 수 있습니다.
- `origin`이 다르면 ACK을 보내지 않습니다(targetOrigin이 고정이라 닿지 않음). AgentDock이 열지 않은 창의 메시지는 무시합니다.
- `id` 없는 v0.7.0 형식도 계속 받습니다(ACK 없음).

## 수정 지시 확인 확장 (AgentDock v0.18.0, v1과 호환되는 선택 필드)
`snapprompt/result` v1에 아래 필드를 **선택적으로** 더할 수 있습니다. 없으면 기존과 같습니다. 형식이 틀리면 메시지 전체를 `format`으로 거부합니다(일부만 버리지 않음).
```ts
checks?: Array<{ id: string /* [A-Za-z0-9-]{1,64}, 메시지 안에서 유일 */, text: string /* ≤2000자, 공백만 불가 */ }> // 최대 50개
compare?: { before: number, after: number } // images 배열의 서로 다른 두 위치. composite와 함께 쓰면 거부
followsUp?: string // 이전에 보낸 result의 id ("이전과 비교" 새 캡처)
```
AgentDock 대기열 항목에 수정 지시 체크리스트(해결 n/m), "수정 전/후 이미지 복사" 버튼, "미해결만 복사"(대상 확인 후 복사, 자동 전송 없음), 후속 확인 표시가 생깁니다. 사용자는 AgentDock에서도 직접 체크할 수 있습니다.

해결 표시 동기화 `snapprompt/resolve` v1 (AgentDock이 연 창에서만, origin·프로젝트 토큰 검사 동일):
```ts
opener.postMessage({ type: 'snapprompt/resolve', version: 1, id /* 새 메시지 id */, ref /* 원래 result의 id */, project, resolved: string[] /* 해결된 check id 전체 목록 */ }, returnOrigin)
```
응답은 같은 `snapprompt/ack` v1(`id` = resolve 메시지 id). `ok:true`는 대기열에 저장·재확인 후. 원래 result를 모르거나(원장 7일)·항목이 삭제됐거나·모르는 check id가 있으면 `format`(재시도 무의미), 다른 프로젝트 항목이면 `unknown-project`, 저장 실패만 `storage`.
SnapPrompt 쪽 작업 요약: /mnt/project-files/agentdock/snapprompt-checks-handoff.md
