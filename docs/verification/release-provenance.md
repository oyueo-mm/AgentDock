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

## 업데이트 도구와의 관계
- 업데이트 도구는 기존대로 GitHub 릴리스 digest + SHA256SUMS를 검증한다(D28).
- 도구 안에서 출처 증명까지 자동 검증하려면 새 API 엔드포인트(attestations 조회)와 Sigstore 번들 검증이 필요해 **승인 범위 밖**이다. 필요해지면 사용자 승인 후 별도 작업.

## 확인 기록
- 2026-12-15 v0.16.1: 두 zip 모두 digest 일치, GitHub attestations API에 증명 1건씩(in-toto) 존재 확인. 작업 환경 네트워크 제한(Sigstore TUF 호스트 차단)으로 `gh attestation verify` 전체 서명 검증은 여기서 실행하지 못함 → 체크리스트 N(선택)으로 사용자 PC에서 확인.
