# 보안 및 개인정보 정책

- 수집하지 않음: 대화 본문, 인증 토큰·쿠키, 계정 정보. 페이지 알림 문구는 분류에만 쓰고 즉시 폐기.
- 로컬 저장(`chrome.storage.local`): 세션 URL·탭 제목(세션 이름)·상태·알림 기록(최대 200건, 스레드 이름과 알림 근거 포함. 근거는 규칙·신호 이름과 개수뿐이며 대화 본문은 없음)·프로젝트별 신호 세대(대기 스레드 수, 읽지 않음 여부). 사이드 패널에서 세션별 삭제 가능.
- SnapPrompt 결과: 지시문은 대기열(`chrome.storage.local`), 이미지는 확장 전용 IndexedDB(`agentdock-snap`)에 대기열 항목과 함께 로컬 보관. 항목 삭제 시 이미지도 삭제, 남은 고아 이미지는 패널 열 때 정리. 처리한 메시지 id(최대 200건, 7일)만 중복 방지용으로 저장. 외부 전송 없음.
- 생산성 통계: 일별 합계(알림 종류·시간대·프로젝트 이름별 개수, 응답 시간 합과 구간)만 `chrome.storage.local`에 90일 보관. 대화 내용·URL 없음, 외부 전송 없음.
- 백업 파일: 사용자가 누를 때만 내 PC에 JSON으로 저장(설정·대기열 지시문·프로젝트 링크·작업 공간 URL, 선택 시 이미지). 패널이 파일에 프로젝트 이름과 지시문이 있음을 안내. 복원 시 파일 내용은 형식 검증과 허용 값만 받음(claude.ai 이외 작업 공간 URL, http(s) 이외 링크 거부).
- 세션 저장(`chrome.storage.session`, 브라우저 종료 시 삭제): 열린 프로젝트 페이지의 스레드 목록(이름·링크·그룹·읽지 않음 여부, 최대 200개). 응답 식별은 마지막 응답 제목의 해시와 개수만 메모리에서 비교하며 저장·전송하지 않음.
- 확장 자기 폴더 읽기(2026-12-13 사용자 승인): 서비스 워커가 `chrome.runtime.getURL('manifest.json' | 'updater-status.json')`을 읽어 업데이트 도구가 교체한 파일을 알아챕니다. 네트워크 요청이 아니며, `check-permissions.mjs`가 이 형태만 예외로 허용합니다.
- 업데이트 도구(tools/updater)는 사용자 PC에서 실행되며, GitHub 공개 릴리스만 토큰 없이 받습니다(github.com·githubusercontent.com 외 리디렉션 거부). 사용자 정보는 보내지 않고, Chrome 프로필·쿠키·로그인 정보에 접근하지 않으며, 받은 파일을 실행하지 않습니다.
- 빌드 출처 증명(2026-12-15 사용자 승인): 업데이트 도구가 GitHub 공개 attestations API(`/repos/oyueo-mm/AgentDock/attestations/sha256:<해시>`)를 토큰 없이 읽고, 설치된 GitHub CLI로 `gh attestation verify --bundle`(공식 검증, Sigstore 신뢰 루트는 gh가 GitHub/Sigstore TUF 저장소에서 받음)을 실행. gh에는 토큰 환경변수를 지우고 빈 설정 폴더를 줘 저장된 로그인도 쓰지 않음. 저장소·워크플로(release.yml)·GitHub 호스트 실행기·main 또는 해당 버전 태그가 모두 맞아야 설치. 실패·미확인이면 설치하지 않음.
- 외부 요청은 **단 하나**(2026-12-12 사용자 승인): 이 저장소의 공개 릴리스 목록 조회 `GET https://api.github.com/repos/oyueo-mm/AgentDock/releases?per_page=10`. 6시간마다 + 수동 확인. 토큰·쿠키·리퍼러·요청 본문 없음, 사용자/프로젝트/대화/방문 기록 미전송. 자동 다운로드·실행 없음(사용자가 릴리스 페이지에서 직접 받음).
- CI 권한 검사가 위 URL의 `fetch` 한 곳 외의 모든 네트워크 API(`fetch/XMLHttpRequest/WebSocket/sendBeacon/EventSource`)를 차단. 다른 외부 연동은 사용자 승인 후 옵트인으로만.
- 진단 정보 복사 시 URL·세션 이름 제외.
- 공개 저장소: 실제 대화·스크린샷·비공개 URL·계정 정보를 커밋/이슈/CI 로그/릴리스에 포함 금지. 테스트는 가상 데이터만.
- 사용자를 대신한 승인·입력 자동화 없음.
