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

### R3. 식별표별 최근 상류 실패 기록

서버(워커)는 `handle → 실패 목록 [{ accountUuid, status, at }]`를 기록한다. 상류 응답을 받은 지점(`fetch`가 응답을 돌려준 직후)에서 그 시도가 401·402·403·429면 실패 한 건을 더하고, 그 시도에서 오류가 나면(네트워크 오류 등) `status: 0`인 실패를 더한다. 성공은 기록하지 않는다. 실패 계정에 걸려 있던 다른 요청이 나중에 성공해도 그 실패가 지워지면 안 되기 때문이다(검토 2라운드 지적). 식별표당 실패는 최근 16건, 10분 안의 것만 남기고(16건을 넘겨 버린 실패가 있으면 그 가장 새 시각을 기억한다), 식별표는 최대 10,000개(가장 오래된 것부터 버림). 디스크에 남기지 않는다. 계정 이름·토큰은 넣지 않는다.

### R4. `/rotate`의 v2 처리 (`rotateForHandle`)

- 가장 새 실패에서 30초 안에 든 실패가 모두 같은 계정이고, 그중 오류(`0`)가 없고, 가장 새 실패가 10분 안이면 그 계정을 실패 계정으로 `rotateActiveAccount(null, true, 그 UUID)`를 부른다.
- 같은 자식의 병렬 요청(서브에이전트·백그라운드 확인)이 30초 안에 다른 계정에서도 실패했거나, 오류가 겹쳤거나, 상한 때문에 버린 실패가 가장 새 실패의 30초 안이었거나, 기록이 없거나 오래됐으면 409 `attribution_unknown`. 어느 계정인지 추측하지 않고 교체하지 않는다.
- 성공하면 그 식별표를 닫는다(10분 묘비: 멈추는 중인 자식의 늦은 응답이 기록을 되살리지 못한다). 응답에 기존 필드와 함께 `handle`을 돌려준다.
- v1 표지는 지금 동작 그대로.

### R5. 실행기

- 식별표는 Claude 자식 하나에 하나다. 회전 재개는 새 계정·새 식별표의 표지를 받고, 새 표지 없이 재개하면(시간 초과·연결 복구·fleet 대기) 띄우기 직전에 `withFreshRecoveryHandle`로 같은 계정의 새 식별표를 발급한다. 물려받은 v2 표지(중첩 `run`)는 계정만 두고, 이 실행의 프록시가 v2를 지원하면 새 식별표, 아니면 v1으로 다시 정한다(실행 시작 때라 아직 실패 증거가 없다). 그대로 두는 것은 v1 표지와 외부 OAuth 토큰뿐이다. 연결 복구는 URL과 함께 복구된 프록시의 v2 지원 여부(`v2`·`v1`·`unknown`)만 알려 주고 표지는 바꾸지 않는다(사용 한도 회전은 실패한 자식의 v2 식별표로만 귀속). 복구기는 `v1`이 **확인된** 경우에만 다음 자식을 띄울 때 같은 계정의 v1 표지를 주고(`withV1RecoveryMarker`, 네트워크 대기 없음), 그 뒤 `v2`가 확인되면 자기가 낮춘 표지만 새 식별표의 v2로 되돌린다(`withV2RecoveryMarker`, 물려받거나 처음부터 v1인 표지는 그대로). 판정은 복구 때 다시 읽은 설정의 키로 조회한 **신원 포함 응답**(`currentAccountUuid` 필드가 있는 응답, 값은 UUID 없는 API 키 계정이면 `null`일 수 있음)만 믿고, 조회 실패나 신원 없는 200은 `unknown`(아무것도 바꾸지 않음)이다(검토 4~8라운드).
- 표지처럼 보이지만 해석되지 않는 토큰이면 `/rotate`를 부르지 않는다(표지 없는 회전으로 전역 계정을 바꾸지 않게).
- `seedClaudeRecoveryAccount`: status 본문의 `recoveryHandles: 1`(워커)과 응답 헤더 `x-teamclaude-recovery-handles: 1`(supervisor)이 **둘 다** 있을 때만 v2 표지를 심는다. 하나라도 없으면 v1 그대로. supervisor도 표지 형식을 검사하므로, 워커만 교체된 옛 supervisor에 v2를 보내면 403이 난다. 새 실행기가 옛 서버에 붙어도 403이 나지 않는다.
- `recoverExpiredClaudeLogin`: v2 표지면 응답의 `handle`이 자기 handle과 같은지 확인하고, `previousAccountUuid`는 서버가 귀속한 값을 받아들인다(표지 UUID와 같을 필요 없음). 새 자식 환경은 새 계정 UUID와 **새 handle**의 v2 표지. 409 `attribution_unknown`은 `rotation-unavailable`(재개 안 함).
- `confirmedAccountRotation`: v2면 이전 표지의 handle과 `recovery.handle`이 같고, 새 표지 UUID가 `currentAccountUuid`이며 새 handle이 이전과 다를 때만 인정. v1은 지금 조건 그대로.
- `refreshLaunchModelOptions`는 v2 표지의 UUID를 그대로 쓴다.

- (2026-12-02 추가) 현재 계정에 UUID가 없으면(구독이 모두 소진돼 UUID 없는 API 키 계정만 남은 경우) v1 표지를 만들 수 없어 자식이 자격 증명 없이 떠 "Not logged in"으로 끝났다(02시 실측: usable 1/41, 현재 계정 API 키). v2를 지원하는 프록시면 표지는 고정하지 않으므로, UUID가 있는 켜진 계정 하나(active 우선)로 v2 표지를 심는다(`seedAccountUuid`). v1 전용 프록시에서는 소진 계정에 고정될 뿐이라 지금처럼 심지 않는다.

### R6. status 능력 표시

워커는 `/teamclaude/status` 신원 포함 응답(실행기가 쓰는 것)에 `recoveryHandles: 1`을 넣고, supervisor는 인증을 통과한 status 응답에 헤더 `x-teamclaude-recovery-handles: 1`을 붙인다. 화면 소비자(CLI·TUI·메뉴바)는 읽지 않는다.

## 받아들이는 위험

- 같은 자식의 병렬 요청이 30초 안에 서로 다른 계정에서 실패하면 귀속 불가로 재개하지 않는다(보수적). 30초보다 떨어진 실패는 겹친 것으로 보지 않는다.
- 회전 재개 자식은 보통 배정을 탄다. 실패 계정이 로그인 만료·한도 소진이면 서버가 이미 "쓸 수 없음"으로 빼지만, 일시적 실패(비소진 429·격리하지 않는 403) 뒤 그 계정이 다시 멀쩡하면 세션 고정 때문에 그 계정으로 돌아갈 수 있다. 그때 다시 실패하면 자동 재개 횟수 한도(`claudeAutoResumeMaxRetries`)가 막는다(아래 범위 밖 참고).
- v2 세션이 살아 있는 동안 허브 서버만 옛 버전으로 되돌리면, 그 자식의 남은 요청은 403을 받는다. 연결 복구로 다시 띄운 자식은 v1을 받아 정상 동작하지만, 연결이 끊기지 않은 채 403만 받는 자식은 사용자가 다시 시작해야 한다. 되돌릴 때 노드 실행기를 먼저 되돌리는 순서를 지킨다.
- 상류 응답 헤더 시각으로 기록하므로, 한 요청의 오류 본문이 30초 넘게 늦게 끝나는 사이 다른 계정 실패가 오면 그 순서를 구분하지 못한다(드묾).
- 서버 재시작으로 기록이 사라지면 그 사이 실패는 귀속 불가다. 재개 대신 사용자가 직접 이어 간다.
- 프록시가 상류에 보내지 않고 만든 오류(전체 소진 429 등)는 기록을 바꾸지 않는다. 그 직전 상류 실패가 남아 있으면 그 계정 기준으로 교체한다. 교체가 무의미해도 재시도 한도(`claudeAutoResumeMaxRetries`)가 막는다.

## 범위 밖

- 토큰 갱신 대기 중 비활성화된 계정으로 전송하는 일반 경로의 빈틈(표지 없는 요청과 같음). 이 변경으로 새로 생기지 않으므로 손대지 않는다.
- **회전 뒤 재개 자식의 첫 요청에서 실패 계정 피하기(범위에서 뺌).** 독립 검토 1~3라운드가 같은 부위에서 매번 다른 경합을 지적했다(세션 고정 → 대체 계정 만석 → 병렬 후속 요청·제외 만료). review-loop "수렴하지 않는 부위는 범위에서 뺀다"(대표 결정 0ab6784cebab)에 따라, 대표 요청 기능이 아닌 구현 장치라 묻지 않고 뺐다(60초 전역 회피, `x-teamclaude-next-recovery-handle` 첫 전송 제외 모두 제거). 남는 영향은 위 "받아들이는 위험"의 일시적 실패 경우뿐이다. 처리 주체: 이 계보 다음 세션. 근거 데이터는 배포 뒤 Route 기록의 회전 직후 배정 계정이고, 필요하면 대기열 waiter가 제외를 함께 들고 다니는 구조로 다시 설계한다.
- 계정 용량(주간 한도 소진 37개). 비용 결정이라 별도.
- 구독 계정이 모두 동시 처리 한도에 찼을 때 유료 API 키로 넘기기. 대표 결정 e25ddcb3d5a1(2026-12-01 21:05) "지금대로": 넘기지 않는다. 다음 고갈 대비 설계 메모로만 남긴다(구현 착수 금지): 구독 자리를 N초 넘게 기다린 요청만 API 키로 보내고, 하루 금액 상한(위임 한도 5만 원 이하)을 두며, 상한에 닿으면 다시 구독 대기로 돌아간다. 지금 규칙은 `_anySubscriptionServable`이 한도에만 찬 구독도 "쓸 수 있음"으로 세어 키를 잠근다.

## Acceptance

1. v2 표지 요청은 표지 계정 A가 한도에 차 있고 B가 비어 있으면 B로 바로 간다(대기 0, `via`는 보통 사유).
2. A·B가 다 차서 대기열에 들어간 v2 요청은 B만 풀려도 B를 받는다.
3. v2 요청이 B에서 429(소진)로 실패한 뒤 `/rotate`는 B를 실패 계정으로 교체하고, 응답의 `previousAccountUuid`가 B다. A가 표지 UUID여도 마찬가지다.
4. 기록 없음·같은 계정의 뒤 성공·오류·30초 안 두 계정 실패 뒤의 `/rotate`는 409 `attribution_unknown`이고 현재 계정이 바뀌지 않는다. A 실패 뒤 B 성공이면 A로 교체한다.
4-2. 시간 초과 재개의 두 자식, 중첩 실행의 자식은 서로 다른 식별표를 갖는다. 깨진 표지로는 `/rotate`를 부르지 않는다.
4-4. 상한을 넘겨 버린 실패가 모두 만료된 뒤의 새 실패는 빈 장부와 똑같이 귀속된다.
4-3. A/401 → B/429 → A/200 순서에서도 귀속 불가(409)다. 회전 뒤 늦게 온 실패는 닫힌 식별표를 되살리지 못한다.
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
