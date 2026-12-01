# 복구 표지를 고정 장치에서 실행 식별표로 (2026-12-01)

Status: APPROVED (작성 세션 판단. 대표 결정은 Intent의 6d0397728436로 끝남)
Intent: [docs/intents/2026-12-01-recovery-handle-attribution.md](../intents/2026-12-01-recovery-handle-attribution.md)
등급: L (인증 표지 해석·계정 배정). 독립 검토 2개 레인 이상 + 되돌리기 확인.

## 현재 구조

1. 실행기(`seedClaudeRecoveryAccount`)가 `/teamclaude/status`의 `currentAccountUuid`를 받아 `teamclaude-local-recovery:<base64url(uuid)>`(이하 v1 표지)를 자식 Claude Code의 `CLAUDE_CODE_OAUTH_TOKEN`으로 심는다.
2. 서버는 v1 표지의 계정만 고른다(`_tryAcquire` preferred 분기, 대기열 `canQueue`/`canWait`, 전송 직전 409 재검사). 그 계정이 한도에 차면 기다리고, 쓸 수 없으면 409로 끊는다.
3. 복구기(`recoverExpiredClaudeLogin`)는 v1 표지를 실어 `/teamclaude/rotate`를 부르고, 서버는 표지 계정을 실패 계정으로 보고 다른 계정으로 바꾼다. 실행기는 새 계정의 v1 표지로 재개하고, `confirmedAccountRotation`은 이전·현재 UUID가 표지와 맞을 때만 재개를 인정한다.

## 변경

### R1. v2 표지 형식

`teamclaude-local-recovery:<base64url(uuid)>.<handle>`. `handle`은 실행마다 새로 만드는 무작위 16바이트의 base64url(22자). `parseClaudeRecoveryMarker(authorization)`가 `{ accountUuid, handle }`을 돌려주고 v1은 `handle: null`. 기존 `parseClaudeRecoveryAccount`는 UUID만 돌려주는 얇은 래퍼로 남긴다. 형식이 어긋나면 지금처럼 403. `.`은 v1 정규식(`[A-Za-z0-9_-]`)에 없으므로 v1 파서와 섞이지 않는다.

### R2. 서버 배정: v2 표지는 고정하지 않는다

v2 표지 요청은 `ctx.preferredAccountUuid = null`, `ctx.recoveryHandle = handle`로 시작한다. 즉 표지 없는 요청과 똑같이 보통 배정(세션 고정·대기열·연속성)을 탄다. 고정 해제·대기열 재평가·전송 직전 재검사의 특수 분기가 필요 없다(1차 시도 검토 지적 1·3의 원인 분기를 아예 쓰지 않음). v1 표지는 지금 동작 그대로다(1차 시도의 `via=unpin` 분기는 되돌린다).

### R3. 실행 식별표별 마지막 상류 결과 기록

서버(워커)는 `handle → { accountUuid, status, at }`를 기록한다. 상류 응답을 받은 지점(`fetch`가 응답을 돌려준 직후) 한 곳에서 그 시도의 계정과 HTTP 상태를 덮어쓴다. 상류 전송 자체가 실패하면(네트워크 오류) `status: 0`으로 덮어써 귀속 불가로 만든다. 기록은 최대 10,000개, 24시간이 지나면 버린다(가장 오래된 것부터). 디스크에 남기지 않는다. 계정 이름·토큰은 넣지 않는다.

### R4. `/rotate`의 v2 처리

- v2 표지로 `/rotate`가 오면 기록을 본다. 마지막 결과가 실패 상태(401·402·403·429)이고 그 계정이 아직 풀에 있으면 그 계정을 실패 계정으로 `rotateActiveAccount(null, true, 그 UUID)`를 부른다.
- 기록이 없거나, 마지막 결과가 실패가 아니거나(같은 세션의 다른 요청이 뒤에 성공했거나 네트워크 오류), 계정이 사라졌으면 409 `attribution_unknown`. 교체하지 않는다.
- 성공하면 기록을 지운다(같은 실패로 두 번 교체하지 않게). 응답에 기존 필드와 함께 `handle`(요청 표지의 handle)을 돌려준다.
- v1 표지는 지금 동작 그대로.

### R5. 실행기

- `seedClaudeRecoveryAccount`: status 본문의 `recoveryHandles: 1`(워커)과 응답 헤더 `x-teamclaude-recovery-handles: 1`(supervisor)이 **둘 다** 있을 때만 v2 표지를 심는다. 하나라도 없으면 v1 그대로. supervisor도 표지 형식을 검사하므로, 워커만 교체된 옛 supervisor에 v2를 보내면 403이 난다. 새 실행기가 옛 서버에 붙어도 403이 나지 않는다.
- `recoverExpiredClaudeLogin`: v2 표지면 응답의 `handle`이 자기 handle과 같은지 확인하고, `previousAccountUuid`는 서버가 귀속한 값을 받아들인다(표지 UUID와 같을 필요 없음). 새 자식 환경은 새 계정 UUID와 **새 handle**의 v2 표지. 409 `attribution_unknown`은 `rotation-unavailable`(재개 안 함).
- `confirmedAccountRotation`: v2면 이전 표지의 handle과 `recovery.handle`이 같고, 새 표지 UUID가 `currentAccountUuid`이며 새 handle이 이전과 다를 때만 인정. v1은 지금 조건 그대로.
- `refreshLaunchModelOptions`는 v2 표지의 UUID를 그대로 쓴다.

### R6. status 능력 표시

워커는 `/teamclaude/status` 신원 포함 응답(실행기가 쓰는 것)에 `recoveryHandles: 1`을 넣고, supervisor는 인증을 통과한 status 응답에 헤더 `x-teamclaude-recovery-handles: 1`을 붙인다. 화면 소비자(CLI·TUI·메뉴바)는 읽지 않는다.

## 받아들이는 위험

- 같은 세션의 동시 요청이 다른 계정에서 섞이면 마지막 결과만 본다. 실패 뒤 다른 요청이 성공하면 귀속 불가로 재개하지 않는다(보수적).
- 서버 재시작으로 기록이 사라지면 그 사이 실패는 귀속 불가다. 재개 대신 사용자가 직접 이어 간다.
- 프록시가 상류에 보내지 않고 만든 오류(전체 소진 429 등)는 기록을 바꾸지 않는다. 그 직전 상류 실패가 남아 있으면 그 계정 기준으로 교체한다. 교체가 무의미해도 재시도 한도(`claudeAutoResumeMaxRetries`)가 막는다.

## 범위 밖

- 토큰 갱신 대기 중 비활성화된 계정으로 전송하는 일반 경로의 빈틈(표지 없는 요청과 같음). 이 변경으로 새로 생기지 않으므로 손대지 않는다.
- 계정 용량(주간 한도 소진 37개). 비용 결정이라 별도.

## Acceptance

1. v2 표지 요청은 표지 계정 A가 한도에 차 있고 B가 비어 있으면 B로 바로 간다(대기 0, `via`는 보통 사유).
2. A·B가 다 차서 대기열에 들어간 v2 요청은 B만 풀려도 B를 받는다.
3. v2 요청이 B에서 429(소진)로 실패한 뒤 `/rotate`는 B를 실패 계정으로 교체하고, 응답의 `previousAccountUuid`가 B다. A가 표지 UUID여도 마찬가지다.
4. 기록 없음·마지막 성공·네트워크 오류 뒤의 `/rotate`는 409 `attribution_unknown`이고 현재 계정이 바뀌지 않는다.
5. v1 표지는 기존 테스트(`test/run-recovery.test.js`의 고정 시나리오, `test/server-rotation.test.js`) 그대로 통과한다.
6. 실행기: status 본문 `recoveryHandles`와 supervisor 헤더가 둘 다 있으면 v2, 하나라도 없으면 v1을 심는다. v2 회전 성공 시 새 표지는 새 계정·새 handle이다. handle이 다르게 돌아오면 재개하지 않는다.
7. 형식이 틀린 v2 표지(`.` 뒤 길이·문자 불일치)는 supervisor와 워커 모두 403.

## 검증

- 대상 테스트: `test/claude-auth.test.js`, `test/server-rotation.test.js`, `test/run-recovery.test.js`, 새 `test/recovery-handle.test.js`. 전체 `npm test`는 qgate 경유.
- 운영: 허브 재기동 뒤 배정 기록의 `via=preferred` 60초 초과 건수(v1 노드가 남아 있는 동안은 남을 수 있음), air 배포 뒤 rehearse·`claude -p` 경과 초.

## 배포와 되돌리기

1. 머지 뒤 허브 고정 설치본의 바뀐 파일(`src/claude-auth.js`, `src/server.js`, `src/index.js`, `src/claude-recovery.js`, 새 `src/recovery-ledger.js`)을 `~/.local/share/teamclaude-install-backup/2026-12-01/`에 백업하고 교체, 22:30 뒤 진행 중 요청을 확인하고 `com.qjc.teamclaude` 재기동. supervisor까지 새로 떠야 한다(워커만 교체하면 헤더가 없어 실행기는 계속 v1, team-fleet 배포도 `hub-disk-not-live-runtime`으로 막힌다). 서버가 먼저 바뀌어도 옛 실행기는 v1만 쓰므로 동작이 같다.
2. 노드 실행기는 team-fleet 릴리스로 배포. 새 실행기는 서버가 `recoveryHandles`를 알릴 때만 v2를 쓰므로 순서가 어긋나도 깨지지 않는다.
3. 되돌리기: 백업 파일을 되돌려 놓고 재기동. 노드는 이전 릴리스로 되돌린다. 서버만 되돌리면 status에 `recoveryHandles`가 없어 새 실행기도 새로 시작하는 세션부터 v1로 돌아간다. 이미 v2 표지로 떠 있는 세션은 옛 서버에서 403을 받으므로, 서버 되돌리기 전에 그 노드 실행기를 먼저 되돌리거나 세션을 다시 시작한다.
