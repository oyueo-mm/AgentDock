# 릴리스 출처 증명 (build provenance)

v0.16.1 이후 릴리스부터 `release.yml`이 `actions/attest-build-provenance`로 확장 zip과 업데이트 도구 zip에 **빌드 출처 증명**을 붙인다.
- 서명은 GitHub Actions OIDC + Sigstore(키 없음)로 이루어지며 공개 저장소는 무료. 저장소 설정 변경·비밀 키 없음.
- 증명 내용: 어떤 저장소·워크플로·커밋이 이 파일을 빌드했는지.

## 확인 방법 (선택, 사용자 PC에서)
```
gh attestation verify agentdock-X.Y.Z.zip --repo oyueo-mm/AgentDock
gh attestation verify agentdock-updater.zip --repo oyueo-mm/AgentDock
```
GitHub 웹: 저장소 → Actions → Attestations 에서도 확인 가능.

## 업데이트 도구와의 관계 (v0.16.2~, 2026-12-15 사용자 승인)
- digest + SHA256SUMS 검증(D28) 후, 공개 attestations API에서 번들을 받아 `gh attestation verify --bundle --repo --signer-workflow --deny-self-hosted-runners`로 검증하고, 결과의 저장소·워크플로·실행기·ref(main 또는 vX.Y.Z)를 도구가 다시 확인(D43).
- 증명 없음·실패·gh 없음/2.60 미만이면 설치하지 않음. `verify` 명령은 설치 없이 확인만.
- CI: `provenance` 잡(필수 아님)과 release.yml 게시 후 단계가 실제 릴리스를 같은 방식으로 검증.

## 확인 기록
- 2026-12-15 v0.16.1: 두 zip 모두 digest 일치, GitHub attestations API에 증명 1건씩(in-toto) 존재 확인. 작업 환경 네트워크 제한(Sigstore TUF 호스트 차단)으로 `gh attestation verify` 전체 서명 검증은 여기서 실행하지 못함 → 체크리스트 N(선택)으로 사용자 PC에서 확인.
- 2026-12-15 v0.17.0: 게시 후 검증 단계가 익명 API 한도(러너 IP 403)로 실패(릴리스 자체는 정상, 증명 1건 확인). 게시 전 job 토큰으로 gh attestation verify 하도록 변경.
