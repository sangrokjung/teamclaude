# 메뉴바 사용량 집계: ccusage 한 번으로 줄이기 (2026-12-22)

Status: APPROVED (작성 세션 판단. 방향은 Intent의 관제 지시 "ccusage 3번→1번, 주기 15분 이상"으로 이미 정해짐)
Intent: [docs/intents/2026-12-22-menubar-ccusage-single-run.md](../intents/2026-12-22-menubar-ccusage-single-run.md)
등급: M (7파일, 화면 값의 출처 변경). 독립 적대 검토 1개 레인.

## 문제

메뉴바는 5분마다 `npx --yes ccusage <daily|weekly|monthly> --json --offline`을 차례로 세 번 돌렸다. 세 명령은 같은 기록(`~/.claude/projects`, 2026-12-22 기준 47GB)을 처음부터 읽고 묶는 기간만 다르다. 본체 과부하 진단에서 이 세 실행이 끝난 자식 CPU 기준 코어 2.1개분을 계속 썼다(한 번 18초, 최고 CPU 900~1,289%).

## 변경

- 사용량 로더(`loadUsageInBackground`·`loadUsageQuickInBackground`)는 `daily`만 부른다. `weekly`·`monthly` 호출과 그 결과를 따로 검증·보관하던 코드(`resolveCcusageAux` 계열, 주·월 직전 원문 보관, 부분 실패 꼬리말)를 지운다.
- `parseUsageData(daily:rate:now:)`가 화면 값 전부를 daily에서 만든다.
  - 이번 주: 이번 주 월요일부터 오늘까지 daily 항목 합. 종전에도 화면은 weekly 출력에서 이번 주 월요일 날짜 항목을 골라 썼으므로 주의 경계는 같다.
  - 이번 달: `period`가 이번 달(`YYYY-MM`)로 시작하는 항목 합.
  - 누적: daily `totals` 블록의 칸(`totalCost`·`totalTokens`)이 있으면 그 값, 없는 칸은 항목 합. 빈 `totals`(`{}`)를 0으로 읽지 않는다.
  - 모델별 분해: 이번 달 daily 항목의 `modelBreakdowns`를 모델 이름으로 합산.
  - 토큰 수: 주·월·누적 토큰은 날짜별 `totalTokens` 칸을 더한다(칸이 없는 항목만 입력·출력·캐시 쓰기·캐시 읽기 네 칸의 합). ccusage의 `totalTokens`는 네 칸 합보다 큰 날이 있고, weekly·monthly가 내던 값은 이 칸의 합과 같다.
- daily 출력 형식 검사(`ccusageDailyOutputMatchesSchema`)를 통과해야 화면에 올린다. 항목마다 `period`가 실제 있는 날짜(`YYYY-MM-DD`)이고, `totalCost`·토큰 칸(`totalTokens` 포함)·모델 분해가 숫자 형식에 맞아야 하고, `totals`는 객체이며 들어 있는 칸이 숫자 형식에 맞아야 한다(기록이 없을 때의 빈 `totals`는 정상이다). 하나라도 어긋나면 출력 전체를 버리고 "해석 실패"로 판정해 직전 값을 유지한다(틀린 합계를 올리지 않는다).
- 정기 갱신 주기를 300초에서 900초(`ccusageRefreshInterval`)로 늘린다. 그 사이에는 사람이 새로 고침을 누를 때만 다시 읽는다(패널을 여는 것만으로는 읽지 않는다. 종전과 같다).
- 전체 갱신과 새로 고침(quick)이 겹치면 끝난 순서가 아니라 시작한 순서로 최신을 가린다(`usageRequestSeq`·`claimUsageResult`). 두 경로가 이제 같은 daily 스냅샷을 내므로 나중에 시작한 요청의 결과 전체를 반영하고, 먼저 시작한 요청이 늦게 끝나면 버린다. 종전의 완료 시각 비교와 오늘 값만 이어 붙이던 처리(`replacingToday`)는 지운다.

## 하지 않는 것

- ccusage 자체의 속도 개선, 기록 폴더 정리.
- 30분 이상으로 주기를 더 늘리는 일(배포 뒤 측정값으로 따로 판단).
- 프록시·TUI 변경.

## 수용 기준

1. 한 번의 갱신(전체·빠른 갱신 모두)에서 npx는 `daily`로만 불린다.
2. 여러 날에 걸친 daily 출력에서 이번 주·이번 달·누적·가장 많이 쓴 모델과 그 비용·모델 수가 따로 계산한 기대값과 같다(주·월 경계는 시험이 파이썬으로 독립 계산).
3. 형식이 어긋난 daily 출력은 "해석 실패"로 판정되고, 직전 값이 화면에 남으며 "갱신 실패(출력 해석 실패) · 이전 값" 꼬리말이 붙는다.
4. 정기 갱신 주기가 900초 이상이다.
5. 실제 ccusage 출력에서 daily 합산이 `weekly`·`monthly`의 직접 값과 같다(배포 전 한 번, 배포 뒤 로그 한 번).
6. 전체 갱신 도중에 새로 고침을 눌러 두 실행이 겹치면, 어느 쪽이 먼저 끝나든 나중에 시작한 실행의 값이 화면에 남는다.

## 검증

- `menubar/Tests/test_usage_load_outcome.py`(가짜 npx + `UsageLoadOutcomeTests.swift`): 기준 1~4.
- `menubar/Tests/ToolNoticeTests.swift`: 날짜 형식 검사와 꼬리말.
- `menubar/Tests/test_tool_notice_wiring.py`: 두 로더 본문에 `weekly`·`monthly` 호출이 없음.
- 기준 5와 배포 전후 CPU는 Verification 절에 기록한다.

## 운영 반영과 되돌리기

- 메뉴바 앱만 다시 빌드·설치한다(fleet 배포 경로). 프록시는 재시작하지 않는다.
- 되돌리기는 이 PR을 revert한 뒤 같은 경로로 다시 배포한다. 저장 형식이나 설정 파일을 바꾸지 않으므로 데이터 되돌리기는 없다.

## Verification

- 2026-12-22 워커(studio2)에서 대상 시험만 실행. 1회차는 `test_usage_load_outcome.py`가 실패했다(기록이 없을 때의 빈 `totals`를 새 형식 검사가 "해석 실패"로 걸러 "사용량 데이터 없음" 안내가 나오지 않음, `UsageLoadOutcomeTests.swift:116`). 빈 `totals` 허용과 칸별 누적 계산으로 고친 뒤 2회차에 전부 통과: `ToolNoticeTests`, `test_usage_load_outcome.py`(1), `test_tool_notice_wiring.py`(9), `test_teamcodex_dashboard_source.py`(2), `test_usage_regressions.py`(7).
- 독립 검토 1회차 지적(먼저 시작해 먼저 끝난 전체 갱신이 나중에 시작한 새로 고침 결과를 버림)을 시험으로 먼저 재현했다: 고치기 전 판본에서 `overlapOrderChecks`가 `racefull: 나중에 시작한 갱신의 값(2.0)이 남지 않았다: 1.0`으로 실패. 시작 순번 판정으로 고친 뒤 통과(기준 6).
- 기준 5 사전 대조(2026-12-22 12:54, 본체의 실제 `daily`·`weekly`·`monthly` 출력 253일·40주·12개월): 비용은 지난 39주·11개월 전부 daily 합과 weekly·monthly 직접 값이 같았다(부동소수 오차 범위). weekly의 주 시작은 전부 월요일이고 형식 검사에 어긋나는 daily 항목은 0개였다. 이번 주·이번 달·누적의 차이(주 1.14달러, 월 2.10달러)는 세 명령을 차례로 돌린 약 95초 사이에 늘어난 사용량이다.
- 같은 대조에서 결함 하나를 찾았다: 토큰을 네 칸 합으로 더하면 지난 39주 중 20주, 11개월 중 10개월의 토큰 수가 직접 값보다 작다(`totalTokens`가 네 칸 합과 다른 날이 253일 중 74일, 차이는 약 0.01%). 고정 자료의 `totalTokens`를 네 칸 합보다 크게 바꿔 먼저 실패를 확인하고(`UsageLoadOutcomeTests.swift:499 이번 주 토큰`), 날짜별 `totalTokens` 칸을 더하도록 고친 뒤 통과했다. 실제 자료로도 지난 39주·11개월·누적 토큰이 전부 직접 값과 같다. 합계 블록이 없는 출력의 누적 계산 시험도 추가했다.
- 배포(2026-12-22 14:17): PR #123 머지 커밋 `974c874a`와 내용이 같은 판(tree `4e8f671a`)을 워커에서 `build.sh`로 빌드했다(전체 시험 73개 실패 0, 기존 known-red 1, 스냅샷 6종 통과). 본체 설치본 해시 `acd47dc0…`, `--selftest` 통과. 워커 5대(studio3·air 14:18, studio2·macmini·sangrok-worker 14:59)도 같은 해시로 전파됐다. 프록시는 건드리지 않았다.
- 배포 뒤 숫자 대조(기준 5): 새 판 로그 4줄(14:18~15:02)에서 `daily`만 한 번 실행됐고, (이번 주 - 오늘)·(이번 달 - 오늘)·(누적 - 오늘)이 12:54에 받아 둔 실제 daily 자료의 오늘 제외 합(6,996.0137 / 105,395.7427 / 230,819.1677달러)과 네 줄 모두 소수 넷째 자리까지 같았다. 지난 날짜의 합이 weekly·monthly 직접 값과 같다는 것은 위 사전 대조에서 확인했다. 토큰 수는 로그에 찍히지 않아 화면 값으로는 대조하지 못했고, 시험과 사전 대조로 갈음한다.
- 배포 전후 CPU(메뉴바 앱이 띄웠다 끝난 자식 프로세스의 CPU 누적 차이, `proc_pid_rusage`): 배포 전 13:11~14:16(66분) 1,757초로 코어 하나의 44.5%, 배포 뒤 14:22~15:04(43분, 집계 3회 포함) 202초로 7.9%. 약 82% 줄었다. 앱 자체 CPU는 12.8% → 15.0%로 비슷하다. 본체 전체(코어 30, load 100~150)에서는 코어 0.4개 분량이라 load 숫자는 눈에 띄게 달라지지 않았다.
