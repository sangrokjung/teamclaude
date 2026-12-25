# 큰 대화 계정 고정 — 2단계 실제 대기(on) (2026-12-11)

Status: APPROVED (작성 세션 판단. 대표 결정은 Intent의 11a85cf42921로 끝남)
Intent: [docs/intents/2026-12-09-large-conversation-pin.md](../intents/2026-12-09-large-conversation-pin.md)
앞 단계: [2026-12-09-large-conversation-pin.md](2026-12-09-large-conversation-pin.md) (1단계 shadow)
등급: M (배정 경로 동작 변경, 기본값은 그대로 shadow). 독립 적대 검토 1개 레인.

## 1단계 기록 결과 (운영 24시간, 2026-12-10 02:30 ~ 12-11 02:30)

spill 7,798건 중 큰 대화(10만 토큰 이상) 6,760건(87%). 큰 대화가 home 자리를 기다렸다면 대기 중간값 3.0초, p90 18.0초, 60초 안에 자리가 난 비율 99.6%, 120초 초과 2건, home 사용 불가 3건. 기준(60초 안 비율 절반 이상)을 넘어 2단계로 간다. 이 추정은 넘어간 요청이 home 자리를 차지하지 않는다고 가정하므로 낙관적이다.

## 변경

### P1. 모드 `on`

- `resolveLargeConversationPin`이 `on`을 받아들인다(설정 `largeConversationPin.mode` 또는 `TEAMCLAUDE_PIN_LARGE=on`). 기본값은 계속 `shadow`이고 `routeLog: false`면 `off`.
- `maxWaitMs`는 1초 이상 5분 이하로 자른다(1단계 후속 Minor: 큰 값이 타이머 상한을 넘거나 요청을 무한정 붙잡지 않게). `minTokens`는 지금처럼 양수만.

### P2. 큰 대화는 home 자리를 기다린다

`on`일 때 `_acquire`가 계정을 고르기 전에 아래를 모두 만족하면 **home 전용 대기**에 들어간다.

- 연결 친화(affinity)가 이 요청에 적용된다(`_affinityApplies`: 객체 키, byok 범위 아님, 워밍업 대상 없음). `preferredAccountUuid`가 없다.
- home이 등록돼 있고, 측정됐거나 API 키 계정이고, 이 요청 모델에 사용 가능(`_isAvailable`)하고, 회피 중이 아니고, 이번 요청 `exclude`에 없다.
- home이 동시 한도에 닿아 있다(`!_hasCapacity(home)`).
- 이 키의 직전 프롬프트 크기가 `minTokens` 이상이다. (2026-12-25 변경: 크기는 "기억한 크기"이고 본문이 작은 요청은 기다리지 않는다. [2026-12-25-large-conversation-pin-size-memory.md](2026-12-25-large-conversation-pin-size-memory.md))
- 대기열이 가득 차지 않았다(`isQueueFull()`이 false). 가득 찼으면 기다리지 않고 지금처럼 넘긴다.

home 전용 대기는 기존 대기열(`_waiters`)에 들어가는 대기자 하나다(대기열 깊이·서버 입장 상한·클라이언트 끊김 취소를 그대로 쓴다). 표시만 `pinHome`(계정 객체)으로 구분한다.

- `_drainWaiters`에서 pin 대기자는 home 하나만 시도한다: home이 위 조건(한도 제외)을 여전히 만족하고 자리가 있으면 `inflight++`, `via=pinned`로 끝낸다.
- home이 더는 조건을 만족하지 않으면(비활성·삭제·한도 소진·회피·사용 불가) 그 자리에서 **일반 배정으로 바꾼다**: 일반 `_tryAcquire`를 한 번 시도해 되면 그 계정으로 끝내고(이때 `via`는 일반 경로 값), 안 되면 남은 원래 `timeoutMs`가 있는 일반 대기자로 바뀌어 대기열의 같은 자리를 지킨다. 남은 시간이 없거나 일반 대기 조건(`anyCapped`)이 없으면 `null`.
- `maxWaitMs`가 지나면 같은 방식으로 일반 배정으로 바뀐다(일반 `_tryAcquire` 시도 → 실패 시 원래 `timeoutMs` 기준 일반 대기, 0이면 `null`). 대기 시간은 pin 대기 시간 + 일반 대기 시간이 될 수 있다.
- 클라이언트가 끊기면(abort) 지금처럼 `null`로 끝낸다.
- 일반 대기자는 pin 대기자의 home이라도 FIFO 순서대로 자리를 가져갈 수 있다(새 우선권을 만들지 않는다). 새 요청보다는 대기자가 먼저다(release → drain 순서 그대로).
- 서버의 연속성 마감 계산(`acquireTimeoutMs`)은 바꾸지 않는다. pin 대기는 그 앞에 붙는 최대 `maxWaitMs`의 추가 대기다.

### P3. 기록 줄

- Route 줄: pin 대기 뒤 home에 붙으면 `via=pinned`, `held=`는 지금처럼 acquire 전체 대기 ms.
- pin 대기가 끝날 때마다 한 줄: `[TeamClaude] Pin s=<해시> g=<갈래> home=#<번호> tok=<토큰> wait=<ms> result=<home|timeout|unavailable|aborted|queue-full>`. `queue-full`은 조건은 맞았지만 대기열이 가득 차 기다리지 않은 경우(wait=0). 해시 라벨은 Route 줄과 같은 함수. 계정 이름·원문 ID·토큰 값 없음. 계정 번호는 대기를 시작한 순간 값.
- `on`에서는 PinShadow 기록을 만들지 않는다(실제 대기가 그 자리를 대신한다). `shadow`는 1단계와 똑같이 동작한다.

### P4. 모듈 분리 (1단계 후속 Minor)

pin 관련 상태·판정·기록(1단계 shadow 포함)을 `src/large-conversation-pin.js`로 옮기고 `AccountManager`는 얇게 부른다. `resolveLargeConversationPin`도 그 모듈로 옮기고 `server.js`는 다시 내보낸다(기존 import 호환). 동작은 바뀌지 않는다. `test/test_model_recovery_gate.py`의 `src/account-manager.js` sha256 고정값을 새 해시로 갱신한다.

## 수용 기준

1. `on` + 큰 대화 + home 한도 도달: release 전에는 다른 계정으로 가지 않고, home이 release하면 그 요청이 home에 붙는다(`via=pinned`, Pin 줄 `result=home`).
2. `maxWaitMs` 안에 release가 없으면 일반 배정으로 넘어가 다른 계정에 붙는다(Pin 줄 `result=timeout`). 다른 계정도 모두 한도면 원래 `timeoutMs` 기준 일반 대기로 이어진다.
3. 작은 대화(`minTokens` 미만)·크기 모름·home 없음·home 회피·home이 `exclude`에 있음·preferred 지정·byok·워밍업 중에는 기다리지 않는다(지금과 같은 via).
4. 대기 중 home이 비활성·삭제·한도 소진되면 즉시 일반 배정(`result=unavailable`). 클라이언트가 끊기면 `null`(`result=aborted`)이고 슬롯이 새지 않는다.
5. 대기열이 가득 차면 기다리지 않는다(`result=queue-full`).
6. `shadow`·`off`의 동작과 기록은 1단계와 같다(기존 `test/large-conversation-pin.test.js` 전부 통과). 기본값은 `shadow`.
7. `maxWaitMs`는 1초~5분으로 잘린다.
8. 줄에 원문 세션 ID·에이전트 ID·토큰 값이 없다.
9. 기존 `npm test`·`npm run lint` 전부 통과.

## 테스트

`test/large-conversation-pin.test.js`에 `on` 묶음을 더한다: 기준 1~5·7은 `AccountManager` 단위(가짜 타이머 또는 짧은 `maxWaitMs`), 1·3은 서버 경로 1건씩(usage가 담긴 SSE 응답으로 크기 기록 → 동시 한도 → 대기 → release). 8은 줄 문자열 검사.

## 운영 반영과 되돌리기

- 이 PR을 반영해도 기본은 `shadow`라 동작이 바뀌지 않는다. 운영에서 켜는 것은 별도 단계: 설정 `largeConversationPin.mode: "on"` 또는 데몬 환경변수 `TEAMCLAUDE_PIN_LARGE=on` 후 워커 교체.
- 끄기: `TEAMCLAUDE_PIN_LARGE=shadow`(또는 `off`) 후 워커 교체. 코드 되돌리기는 배포 스크립트 백업으로 이전 파일 교체.
- 효과 측정: 켜기 전후 24시간 비교(계정 전환(spill) 비율, 통째 다시 쓰기(캐시 쓰기 큰 요청) 횟수와 그중 계정 전환 비율, `No eligible capacity` 횟수·대기 시간). 켠 뒤 `result=timeout` 비율이 높거나 `No eligible capacity`가 늘면 끈다.
