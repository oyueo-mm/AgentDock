# SnapPrompt 연동 규격 (초안 v0)

AgentDock은 SnapPrompt 없이 동작한다. 연동은 선택이며, 데이터는 기본적으로 로컬에서만 주고받는다.

## 흐름
프로젝트 선택 → Preview 열기 → 캡처 → SnapPrompt 편집 → 지시문 작성 → AgentDock이 **대상 세션 확인 후** 클립보드/전달 → 완료 알림 → 결과 확인

## 메시지 형식 (`chrome.runtime.sendMessage(AGENTDOCK_ID, msg)` 또는 파일 가져오기)
```json
{
  "kind": "agentdock.handoff.v0",
  "projectId": "string (AgentDock 프로젝트 ID)",
  "targetSessionKey": "claude-code-web:session_xxx | null",
  "previewUrl": "https://...",
  "createdAt": "ISO-8601",
  "instruction": "수정 지시사항 텍스트",
  "annotations": [{ "x": 0, "y": 0, "w": 0, "h": 0, "note": "string" }],
  "image": { "mime": "image/png", "dataUrl": "data:... (선택, 로컬 전달 시에만)" }
}
```
- `targetSessionKey`가 현재 활성 세션과 다르거나 비어 있으면 AgentDock은 전달 전에 경고/차단(스펙 §11).
- 확장 간 메시징(`onMessageExternal`)은 추가 권한 없이 가능하지만, 사용자 설정에 등록한 SnapPrompt 확장 ID에서 온 메시지만 받는다. 초기 구현은 JSON 파일 가져오기·클립보드 방식.
