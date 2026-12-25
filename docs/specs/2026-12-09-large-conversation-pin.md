# 큰 대화 계정 고정 — 1단계 기록(shadow) (2026-12-09)

Status: APPROVED (작성 세션 판단. 대표 결정은 Intent의 11a85cf42921로 끝남)
Intent: [docs/intents/2026-12-09-large-conversation-pin.md](../intents/2026-12-09-large-conversation-pin.md)
등급: M (배정 경로에 기록 추가, 동작 불변). 독립 적대 검토 1개 레인.

## 현재 구조 (코드 확인)

- `AccountManager._tryAcquire`: 세션 키의 home이 측정됨·사용 가능·자리 있음·제외 아님·회피 아님이면 `via=home`. 아니면 일반 선택으로 내려가고, home이 여전히 쓸 만한데(사용 가능·회피 아님) 다른 계정이 골라지면 `via=spill`. 즉 home이 **동시 한도에 닿았거나 이번 요청의 실패 제외 목록에 있을 때** 곧바로 넘긴다.
- `server.js logRoute`: `Route s=<대화 해시> g=<갈래> acct=#<번호> via=<사유> held=<ms>`. `held`는 `acquireAccountRouted`를 부른 뒤 계정을 받기까지 걸린 시간(대기열 대기 포함)이고 home과는 관계없다.
- 응답 usage는 `parseSSEUsage`(message_start)·`extractUsageFromBody`가 계정 사용량에만 더하고 대화별로는 남기지 않는다.

## 변경

### S1. 대화 크기 기록

- `AccountManager.notePromptTokens(affinityKey, tokens)`: 객체 키에 대해 직전 요청의 프롬프트 크기(`input_tokens + cache_creation_input_tokens + cache_read_input_tokens`)를 `WeakMap`에 둔다(키가 사라지면 같이 사라짐). 0·음수·숫자 아님은 무시. (2026-12-25 변경: 본문이 작은 요청의 응답은 이 값을 내리지 못한다. [2026-12-25-large-conversation-pin-size-memory.md](2026-12-25-large-conversation-pin-size-memory.md))
- `server.js`: Anthropic 추론 요청의 스트림 message_start와 비스트림 본문 usage에서 이 값을 `ctx.affinityKey`로 넘긴다. Codex 모드는 넘기지 않는다.

### S2. spill 기록 (shadow)

- `_tryAcquire`가 `via=spill`로 끝나고, home이 이번 요청의 `exclude`에 없고, home이 자리가 없어서(`!_hasCapacity(home)`) 넘어간 경우에만 기록 하나를 만든다: `{ t0, home, key, tokens, big }`. `big = tokens >= minTokens`(기본 100,000).
- home마다 대기 목록을 둔다(`Map<account, records[]>`). `releaseAccount(home)` 때:
  - big 기록은 먼저 들어온 것부터 **한 번의 release에 하나씩** 꺼낸다(새 규칙이면 큰 대화끼리 자리를 다투므로).
  - 작은 기록은 첫 release에 모두 꺼낸다(새 규칙에서도 기다리지 않으므로 경쟁 대상이 아님. 참고용).
  - 꺼낸 기록의 대기 시간 = 지금 − t0 (결과 `freed`).
  - release 시점에 home이 그 기록을 받을 수 없으면(삭제됨·비활성·한도 소진·회피 중, 기록의 모델 기준 `_isAvailable` 읽기 전용 판정) 대기 표본이 아니므로 `unavailable`로 끝낸다.
- 상한(`maxWaitMs × 2`, 기본 120초) 안에 꺼내지지 않으면 `timeout`으로 끝낸다(`unref` 타이머). 그때 home이 그 기록을 받을 수 없으면 `unavailable`(release 경로와 같은 판정). 기록 수는 home당 1,000개로 자르고 넘친 가장 오래된 것은 `evicted`로 끝낸다(타임아웃과 구별).
- 계정 번호는 기록을 만든 순간의 번호를 저장한다(이후 계정 삭제로 번호가 밀려도 Route 줄과 맞음).
- 한계: 실제로는 넘어간 요청이 home 자리를 차지하지 않으므로 이 추정은 낙관적이다. big끼리의 경쟁만 흉내 낸다.

### S3. 기록 줄

`[TeamClaude] PinShadow s=<해시> g=<갈래> home=#<번호> acct=#<넘어간 번호> tok=<토큰|-1> big=<0|1> wait=<ms|timeout|unavailable|evicted>`. 해시 라벨은 Route 줄과 같은 함수. 계정 이름·원문 ID·토큰 값 없음.

### S4. 설정·스위치

- 설정 `largeConversationPin: { mode: 'off'|'shadow', minTokens, maxWaitMs }`. 기본 `mode: 'shadow'`, `minTokens: 100000`, `maxWaitMs: 60000`.
- 환경변수 `TEAMCLAUDE_PIN_LARGE=off|shadow`가 설정보다 우선. `off`면 기록·크기 저장을 전혀 하지 않는다.
- `routeLog: false`면 기록 줄도 내지 않는다(shadow 계산도 하지 않음).
- `on`(실제 대기)은 2단계 PR에서 추가한다. 지금 `on`을 주면 `shadow`로 취급하고 시작 로그에 한 번 알린다.

## 수용 기준

1. home이 한도에 닿아 spill된 큰 대화 요청은 home의 다음 release 때 `wait=<ms>` 줄을 남긴다.
2. 큰 대화 기록 2개가 같은 home에 쌓이면 release 두 번에 하나씩 끝난다. 작은 기록은 첫 release에 모두 끝난다.
3. 120초(설정값×2) 안에 release가 없으면 `wait=timeout`.
4. 실패 제외 때문에 생긴 spill, rehome·new·home·bypass는 기록하지 않는다.
5. `mode=off`·`TEAMCLAUDE_PIN_LARGE=off`·`routeLog:false`에서는 기록 0줄.
6. 배정 결과(`via`·계정)는 shadow 유무와 관계없이 같다(기존 테스트 전부 통과).
7. 줄에 원문 세션 ID·에이전트 ID·토큰 값이 없다.
8. release 전에 home이 비활성·삭제되면 `unavailable`, home당 상한을 넘겨 버린 기록은 `evicted`, 계정 번호는 기록 시점 값.
9. 비스트리밍 응답 usage도 대화 크기로 기록된다.

## 테스트

`test/large-conversation-pin.test.js`: 수용 기준 1~5·7은 `AccountManager` 단위 + 서버 경로(usage가 담긴 SSE 응답으로 크기 기록 → spill → release) 1건. 6은 기존 `npm test`.

## 되돌리기

운영에서는 `TEAMCLAUDE_PIN_LARGE=off` 또는 설정 `mode: 'off'` 후 워커 교체. 코드 되돌리기는 이전 파일로 교체(배포 스크립트의 백업).

## 2단계 메모 (이번 범위 아님)

big 요청이 spill 조건에 걸리면 home 전용 대기(최대 `maxWaitMs`)를 건 뒤 자리가 나면 home, 아니면 지금처럼 넘김. 기존 대기열(`_waiters`)과 연속성 마감의 상호작용은 2단계 spec에서 따로 정한다.
