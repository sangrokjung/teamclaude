<p align="center">
  <a href="README.md">English</a> ·
  <strong>한국어</strong>
</p>

# CC Menubar

TeamClaude·TeamCodex의 macOS 메뉴바와 클릭 사용량 패널입니다.
서버·TUI와 함께 이 저장소에서 관리합니다. 별도 데스크톱 앱은 필요하지 않습니다.
Swift/AppKit 네이티브 실행 파일이며 Electron, Tauri, React, npm 런타임 패키지를 사용하지 않습니다.

**다운로드(베타):** [CC Menubar 0.1.0-beta.4](https://github.com/sangrokjung/teamclaude/releases/tag/menubar-v0.1.0-beta.4) · Apple Silicon·Intel 유니버설 · macOS 13 이상. 설치는 [외부 사용자 설치](#외부-사용자-설치)를 보세요.

<p align="center">
  <img src="../docs/assets/menubar-panel-ko.png" alt="CC Menubar 개요 탭" width="49%">
  <img src="../docs/assets/menubar-panel-ko-claude.png" alt="CC Menubar Claude 탭" width="49%">
</p>

## 패널

메뉴바 아이콘을 누르면 폭 520pt 패널이 열립니다. 맨 위에 제목과 기준 시각, 사람이 손봐야 하는 계정 수("손볼 것 N")가 있고,
그 아래 탭 여섯 개가 있습니다. 패널 높이는 개요 탭에 맞춥니다(본문 최소 400pt, 화면 높이 이하). 계정이 많은 Claude 탭처럼 더 긴 탭은
본문 안에서 스크롤합니다. 메뉴가 열려 있는 동안에는 높이가 바뀌지 않습니다.

| 탭 | 내용 |
|---|---|
| 개요 | 지금 라우팅 가능한 계정 수와 상태별 수·다음 복귀, 레인 4개(Claude Fable·Codex·Grok·agy), Claude 상태별 목록(지금 받는 계정의 세션 막대·복귀 대기·제외), 손볼 것, 주간 소진 전망 |
| Claude | 상태별로 묶은 계정 표. 리셋은 열 머리에 한 번. 계정 이름 옆 작은 기호가 구독 상태를 말하고, 해지 기록이 있으면 "해지 예약 · 11/12 종료 · 14일 남음" 같은 줄이 붙습니다. 행을 누르면 구독 기록(상태·종료일·근거·기록 시각)·동시 요청·누적 요청·창별 리셋과 재인증·측정·구독 처리 버튼이 펼쳐집니다 |
| Codex | TeamCodex 계정 풀(계정마다 5시간·7일 막대와 리셋), 플랜·결제일 줄 오른쪽의 구독 상태(누르면 구독 기록이 펼쳐짐), 되돌리기 버튼, 목록 아래 따로 묶은 해지 확정 계정, 이 맥의 Codex 사용량 |
| 소진 | 구독 지출과 서비스별 판정, 먼저 할 일, ccusage 사용량(비용) |
| CLI | 머신별 Grok·agy(아래), Higgsfield 크레딧, 값이 없을 때 쓰는 말 |
| 모델 | 에이전트 시스템이 어떤 모델을 얼마나 쓰는지(7일·14일·전체 × 호출·출력 토큰·전체 토큰): Claude 호출, Codex 수요의 주당 Pro 200 환산(추정·범위·하한 표기), 출처 5개(Claude Code·Codex CLI·Codex 적대 검증·Codex 구현 루프·Hermes, 각자 단위), 날짜별 쌓은 막대, 앞 기간 대비 모델별 목록, 계정 풀 주간 사용률, Claude 5시간 주기 소진 이력, Codex 용량 현황. 기록이 지워진 구간은 빗금 |

막대는 98% 라우팅 문턱부터 호박색이고, 하늘색 세로 눈금은 창이 지난 비율입니다. 채움이 눈금보다 앞서면 그 창은 리셋 전에 찹니다.
하단 막대에는 새로고침(R)과 동작 목록(⌘K)이 있습니다. 동작 목록에서 계정 측정, Claude Code 계정 가져오기, Claude·Codex OAuth 계정 추가,
TeamClaude 서버 재시작, 로그인 시 열기(.app 배포본만), 종료를 실행합니다. 숫자 키 1–6은 탭을 옮깁니다.
### 구독 상태

계정마다 구독 상태가 다섯 가지 중 하나로 보입니다: 구독 중(확인됨) · 확인 안 됨 · 해지 예약(종료일, 비어 있을 수 있음) · 종료일 지남 ·
해지 확정. 펼친 행에서 직접 처리합니다: 해지했다고 기록(종료일: 모름·결제일·날짜 입력 / 근거: 사용자 확인·청구 화면·확인 메일),
바로 종료로 확정, 종료일 고치기, 기록 지우기(구독 중으로 되돌리기). 확정과 지우기는 한 번 더 눌러야 실행됩니다. 처리하면 하단 막대
왼쪽에 결과와 "되돌리기"가 6초 동안 뜹니다.

- Claude 계정은 이 맥에만 기록하고, 프록시가 주는 기록과 합쳐 보입니다(나중에 기록된 쪽이 이깁니다).
- Codex 계정은 신원이 확인된 행에서만 `teamcodex codex subscription cancel|clear … --account-uuid`로 프록시 설정에 기록합니다.
  종료로 확정은 종료일 없는 `cancel`(다음 인증 실패에 프록시가 확정)이고, 패널이 바로 해지 확정으로 보이도록 이 맥에도 기록을
  남깁니다. 실행 중인 프록시가 계정 단위로 다시 읽지 못하면 결과에 "프록시 재시작 뒤 반영"이 붙습니다. 앱이 프록시를 재시작하지는
  않습니다. 명령이 실패하면 이 맥 기록은 바뀌지 않고, 이 맥 기록과 프록시 값이 다르면 펼친 행에 두 값이 함께 보입니다.
- 손볼 것: 해지 기록이 있는 인증 오류 계정은 재인증 대신 "종료로 확정", 해지 확정 계정은 빠지고, 해지한 Codex 계정에는
  "다시 켜기"를 권하지 않습니다.

화면 규칙(색·글자·간격)은 [DESIGN.md](DESIGN.md)에 있습니다.

### 본체 대시보드: 도구별 토큰·나스 저장장치

CLI 탭에 본체 대시보드(fleet-monitor)에서 읽는 두 섹션을 더할 수 있습니다. Claude Code·Codex·Grok·Antigravity의
오늘 토큰(`GET <base>/api/tokens?range=day`의 `tools[]`)과 사무실 나스(`GET <base>/api/nas`: RAID 복제 진행률·SSD 온도·
볼륨 사용량·SMART)입니다. 주소는 이 저장소에 두지 않고 `~/.config/cc-menubar/fleet-monitor.json` 또는 env
`CC_MENUBAR_FLEET_MONITOR_BASE`(env가 이기고, env 값이 틀리면 파일로 물러나지 않고 숨깁니다)에서 읽습니다.

```json
{"base": "http://100.x.y.z:8791"}
```

`http`·`https` + 호스트(+포트)만 받습니다. 경로·쿼리·사용자 정보·조각이 있거나 파일이 없으면 두 섹션을 숨깁니다.
60초마다 메인 스레드 밖에서 묻고, 5초 넘으면 실패, 응답은 1MiB까지만 받으며(받는 중에 끊음) 리다이렉트는 따르지
않습니다. 실패하면 "대시보드 연결 안 됨"과 이유(응답 없음·시간 초과·HTTP 오류·응답 손상·도구별 칸 없음)를 글자로
보이고, 앞선 값은 흐리게 남기며 "N분 전 값"이라고 씁니다.

### 대시보드 링크

하단 막대의 버튼을 누르면 정해 둔 페이지(예: AI 비용 대시보드)를 브라우저로 열고 메뉴를 닫습니다.
같은 항목이 동작 목록(⌘K, 앱 묶음)에도 있습니다. 주소는 이 저장소에 두지 않고 `~/.config/cc-menubar/links.json`에서 읽습니다.

```json
{"links": [{"title": "AI 비용 대시보드", "url": "http://100.x.y.z:8790/"}]}
```

호스트가 있는 `http`·`https` 주소만 씁니다(최대 5개, 24자를 넘는 제목은 줄입니다). 하단 막대에는 첫 항목만 보입니다.
파일이 없거나 깨졌거나 맞는 항목이 없으면 버튼을 숨깁니다. 파일은 1분마다 다시 읽습니다.

### 파일 넣기

동작 목록(⌘K, 앱 묶음)에서 파일을 이 맥의 명령에 넘길 수 있습니다. 예를 들어 은행·카드 내보내기 파일을 내 장부에 넣는
스크립트입니다. 파일을 여러 개 고르거나 메뉴바 아이콘에 끌어다 놓으면 됩니다(끌어다 놓기는 첫 항목이 받습니다).
명령과 경로는 이 저장소에 없고 앱이 `~/.config/cc-menubar/importers.json`을 읽습니다.

```json
{"importers": [{"title": "파일 넣기", "command": ["/usr/bin/python3", "/path/to/import.py"],
                "extensions": ["csv"], "timeout_seconds": 900}]}
```

- `command[0]`은 실행 가능한 절대 경로여야 합니다. 셸 없이 실행하고, 고정 인자 뒤에 파일마다 인자 하나를 붙입니다.
  파일은 이 맥 밖으로 나가지 않고 앱은 경로만 넘깁니다.
- 표준 출력 가운데 `added`·`duplicates`가 있는 마지막 JSON 객체 줄이 결과입니다.
  `{"added": 12, "duplicates": 3, "from": "2026-10-01", "to": "2026-11-27", "failed": 0, "message": "…"}`이면
  알림에 "새로 넣음 12건 · 중복 3건 · 2026-10-01 ~ 2026-11-27"이 뜨고, 실패가 있으면 실패 수와 사유가 붙습니다.
- 한 번에 하나만 돌립니다. `timeout_seconds`는 10~3600초(기본 900초)이고, 넘으면 명령을 멈춥니다.
- 항목은 셋까지, `extensions`는 파일 고르기와 끌어다 놓기를 거릅니다(비면 모든 파일). 파일이 없거나 깨졌거나
  맞는 항목이 없으면 동작과 끌어다 놓기를 숨깁니다. 파일은 1분마다 다시 읽습니다.

### 머신별 Grok·agy (CLI 탭)

CLI 탭은 Grok·agy를 머신마다 한 줄인 표로 보여 줍니다. Grok(상태 점, 사용 %와 막대, 주간 초기화까지), agy(상태 점, 주간·5시간
남은 양, 각 초기화까지), 마지막 사용, 오늘 개수(Grok 세션 / agy 대화)입니다. 두 도구 모두 한도 숫자를 주지 않아 값은 %입니다
("Grok 한도: 주간 100%"). 상태는 색과 글자로 함께 씁니다. 정상, 주의(남은 양 20% 미만·Grok 토큰 만료·확인 필요·꺼짐),
문제(미설치·로그인 필요·수집 실패·5분 넘은 머신 스냅샷은 "멈춤 N분"). 마지막 성공 조회가 5분을 넘었거나 최근 조회가 실패하면
앞선 값을 보이되 "조회 지연 N분"(주의)으로 표시합니다. 파일을 매분 새로 써도 낡은 값을 정상으로 보이지 않게 하려는 것입니다.

- 머신마다 메뉴바가 1분마다 자기 스냅샷을 `~/.cache/cc-menubar/cli-status.json`에 씁니다(임시 파일에 쓴 뒤 rename).
  상태·비율·시각·개수만 담고 토큰은 담지 않습니다. 모양은 영어 README와 같습니다. 마지막 사용과 오늘 개수는
  `~/.grok/sessions/`와 `~/.gemini/antigravity-cli/conversations/`의 수정 시각으로 셉니다. `.db-shm`은 세지 않습니다
  (메뉴바 자신의 `/usage` 호출을 포함해 agy가 실행될 때마다 모든 대화의 `.db-shm`을 건드립니다). 한 번에 2만 항목까지만
  열거하고, 상한에 걸리면 "40+"처럼 하한으로 표시합니다. 스냅샷에는 도구별 `last_ok_at`·`fetch_failed`·부분 집계 표지도 담습니다.
- 본체에서 `python3 scripts/fleet-cli-collect.py --manifest <매니페스트> --once`가 노드마다 `ssh -o BatchMode=yes`로
  스냅샷을 읽어(동시 8대, 호스트당 20초, 최대 256KiB) `~/.claude/cache/fleet-cli.json`에 씁니다:
  `{"collected_at", "hosts": [{"name", "ok", "error", "status"}]}`. 본체 자기 파일은 `hub` 줄입니다.
  `"menubarOfflineOk": true`인 노드에 닿지 않으면 꺼짐으로 보입니다. `--once` 없이 부르면 60초마다 되풀이합니다.
  LaunchAgent 등록은 하지 않습니다.
- 필드 타입이 틀리거나 agy 레인이 32개를 넘는 호스트는 `parse`입니다. 모은 파일이 2MiB를 넘으면 쓰지 않고, 메뉴바도 2MiB 넘는 파일은 읽지 않습니다.
- 표는 32대까지 그리고, 나머지는 "외 N대 · 문제 M" 한 줄과 섹션 요약에 셉니다.
- `fleet-cli.json`이 없는 맥(워커)은 이 맥 한 줄만 보입니다. 수집 파일이 3분 넘게 갱신되지 않으면 표 머리에 "수집 멈춤"이 뜹니다.

## QA 훅

QA 훅은 기본적으로 꺼져 있습니다. 로컬 QA 세션에서만 켜십시오.
앱은 현재 사용자가 소유한 이 폴더가 `0700`이고 `ENABLED` 파일이 있을 때만 요청을 처리하며, 그 밖에는 요청 파일을 무시합니다.

```sh
menubar/qa.sh enable
menubar/qa.sh run                  # 또는: menubar/qa.sh run steps.json
menubar/qa.sh disable
```

결과는 `~/Library/Application Support/cc-menubar/qa/out/<id>/` 아래에 저장됩니다. 캡처는 AppleScript·접근성 권한·화면 기록 권한 없이 실행 중인 패널을 직접 렌더합니다. PNG에 계정 정보가 담길 수 있으므로 공유할 때 주의하십시오.

## 언어

화면 문구는 한국어와 영어로 나옵니다. 시스템 설정의 선호 언어 첫 항목이 한국어면 한국어, 아니면 영어입니다.
문구는 `Sources/L10n.swift` 한 곳에 있습니다. 시험할 때는 환경변수로 고정할 수 있습니다.

```sh
CC_MENUBAR_LANG=en menubar/.build/cc-menubar --dashboard-snapshot <status.json> /tmp/panel.png
```

## 개발과 설치

Apple Silicon macOS 13+, Xcode Command Line Tools(Swift), Python 3가 필요합니다.
저장소 루트에서 실행합니다.

```sh
npm run menubar:test
npm run menubar:build
npm run menubar:install
# 이미 검증한 빌드를 설치할 때
npm run menubar:install -- --binary "$PWD/menubar/.build/cc-menubar"
```

`menubar:build`는 테스트와 스냅샷을 통과한 후보만 `menubar/.build/cc-menubar`로 저장합니다.
스냅샷은 표 렌더, 도구가 없는 빈 HOME(탭마다 미설치 안내), 언어(영어 화면 한글 0자·한국어 화면 A안 문구) 세 가지입니다.
운영 앱은 바꾸지 않습니다. 설치는 기본 `~/Applications/cc-menubar/cc-menubar`에
백업 후 원자 교체하고 `com.qjc.cc-menubar` LaunchAgent를 등록합니다.
이 경로는 개발 checkout과 독립적이므로 과거 브랜치를 빌드해도 운영 화면이 바뀌지 않습니다.
기존 계정 설정·키체인·사용량 캐시·UserDefaults는 유지합니다.

테스트 러너는 기존 단언이 한국어 문구를 보므로 `CC_MENUBAR_LANG=ko`로 고정해 돕니다.
호스트 부하가 높은 환경에서는 테스트/빌드를 조직의 qgate 또는 격리된 macOS 워커에서 실행하세요.
메뉴바 설치는 GUI 로그인 중인 해당 Mac에서 실행합니다. 프록시는 재시작하지 않습니다.

패널을 눈으로 확인할 때는 오프스크린 스냅샷을 씁니다. 탭마다 한 장씩 그리고, 그려진 글자를 `TEXT <탭>=` 줄로 출력합니다.

```sh
python3 menubar/Tests/make_dash_fixture.py /tmp/fixture.json --codex
menubar/.build/cc-menubar --dashboard-snapshot /tmp/fixture.json /tmp/panel.png            # 탭 여섯 장
menubar/.build/cc-menubar --dashboard-snapshot /tmp/fixture.json /tmp/panel.png --tab claude --expand acct-13
```

## 여러 맥을 같은 판으로 유지

허브 맥 한 대와 워커 맥 여러 대에 메뉴바가 깔려 있다면, 허브 판을 워커에 자동으로 퍼뜨릴 수 있습니다.
워커 목록을 JSON 매니페스트로 적습니다.

```json
{"menubar": "/Users/me/Applications/cc-menubar/cc-menubar",
 "nodes": [{"id": "worker1", "host": "worker1", "python": "/opt/homebrew/bin/python3"}]}
```

`host`는 비대화형으로 접속되는 ssh 대상이어야 합니다(`ssh -o BatchMode=yes <host>`). 허브에서 다음을 실행합니다.

```sh
python3 menubar/fleet-propagate.py install --manifest ~/path/to/manifest.json
```

설치된 앱 옆(`~/Applications/cc-menubar/fleet/`)에 전파 키트를 복사하고 `com.qjc.cc-menubar-fleet` LaunchAgent를 등록합니다.
허브 바이너리가 바뀌면 바로, 그 밖에는 10분마다 확인합니다. 허브 메뉴바가 새 판으로 20초 이상 실행되고 `--selftest`가 통과한 뒤에만
보내므로 허브에서 깨지는 판은 워커로 가지 않습니다. 워커는 LaunchAgent가 가리키던 폴더 그대로 `install.py`로 교체한 뒤
해시·실행 프로세스·`--selftest`로 확인합니다. 꺼져 있던 워커는 다음 회차에 다시 시도하고, 실패는 `fleet/FAILED`에,
마지막으로 깨끗이 끝난 회차는 `fleet/last-ok`에 남습니다. 건드리지 않을 노드는 `"menubarAutoUpdate": false`. 자주 꺼지는 노트북처럼 꺼져 있어도 되는 노드는 `"menubarOfflineOk": true`로 두면, 첫 ssh 접속부터 닿지 않을 때 실패로 세지 않고 건너뜁니다(접속된 뒤의 실패는 그대로 실패).
한 회차만 손으로 돌릴 때는 `fleet-propagate.py run --manifest ...`.

## 외부 사용자 설치

GitHub Releases에서 받는 배포본입니다. macOS 13 이상, Apple Silicon·Intel 공용(유니버설)입니다.
애플 개발자 서명·공증을 하지 않은 앱이라 처음 한 번은 직접 열어 줘야 합니다.

1. Releases에서 `CC-Menubar-<버전>-macos-universal.zip`과 같은 이름의 `.sha256` 파일을 받습니다.
   같은 폴더에서 `shasum -a 256 -c CC-Menubar-<버전>-macos-universal.zip.sha256`이 `OK`면 받은 파일이 맞습니다.
2. zip을 풀고 `CC Menubar.app`을 응용 프로그램(`/Applications`) 폴더로 옮깁니다.
3. 처음 실행은 Finder에서 앱을 우클릭 → 열기 → 열기를 누릅니다.
   "손상되었기 때문에 열 수 없습니다"가 뜨면 터미널에서 격리 표시를 지우고 다시 엽니다.

   ```sh
   xattr -dr com.apple.quarantine "/Applications/CC Menubar.app"
   ```

4. 패널 하단의 "동작 ⌘K" 목록에서 "로그인 시 열기"를 누르면 로그인할 때 자동으로 뜹니다.
   `~/Library/LaunchAgents/dev.teamclaude.cc-menubar.plist`를 만들고, 다시 누르면 지웁니다.
   이 항목은 `.app` 배포본에서만 보입니다. 위 `npm run menubar:install` 내부 설치와는 별개입니다.

### 도구가 없을 때

탭마다 쓰는 도구(TeamClaude, TeamCodex, Codex CLI, Higgsfield, ccusage, Grok, Antigravity CLI)가 없으면
그 카드는 오류 대신 "미설치" 또는 "데이터 없음" 안내를 그리고, 메뉴바 제목에도 올리지 않습니다.
구독 확인 수집기는 선택 기능이라 상태 파일이 없으면 소진 탭에 "수집기 미설치(선택 기능)"로 표시합니다.
TeamClaude 머리 아래 머신 줄은 `~/.claude/cache/fleet-usage.json`(외부 수집기가 1분마다 쓰는 파일: `{"collected_at", "hosts": [{"name", "ok", "load1", "cores", "mem_free_pct", "disk_free_gb"}]}`)을 읽어 머신마다 부하율(load ÷ 코어)·"끊김"을 보여 주고, 3분 넘게 갱신이 없으면 "수집 멈춤"으로 표시합니다. 파일이 없으면 줄을 숨깁니다.
사용량 카드는 15분마다 `ccusage daily`를 한 번만 실행하고, 이번 주(월요일 시작)·이번 달·누적·모델별 분해는 그 결과를 합산해 만듭니다(`ccusage weekly`·`monthly`는 실행하지 않습니다).

메뉴바 앱은 셸 PATH를 물려받지 않아 실행 파일을 직접 찾습니다. 순서는 다음과 같습니다.

1. 환경변수 재정의 `CC_MENUBAR_<도구>_BIN` (값이 틀리면 다른 위치로 넘어가지 않고 미설치로 표시)
2. 내부 설치가 쓰던 기존 후보 경로
3. 로그인 셸 `/bin/zsh -lc 'command -v <도구>'` (2초 제한, 앱 실행 동안 결과를 기억)
4. Homebrew(`/opt/homebrew/bin`, `/usr/local/bin`) → npm 전역 prefix → fnm·nvm·Volta 기본 별칭 → `~/.local/bin`

도구가 있는데 미설치로 뜨면 경로를 직접 지정합니다. 시작 로그에 도구별 탐색 결과가 `TOOL <이름>=<경로>` 한 줄씩 남습니다.

| 환경변수 | 대상 |
|---|---|
| `CC_MENUBAR_TEAMCLAUDE_BIN`, `CC_MENUBAR_TEAMCODEX_BIN` | teamclaude, teamcodex CLI |
| `CC_MENUBAR_NPX_BIN` | ccusage를 실행할 npx |
| `CC_MENUBAR_HIGGSFIELD_BIN`, `CC_MENUBAR_GROK_BIN`, `CC_MENUBAR_AGY_BIN`, `CC_MENUBAR_CLAUDE_BIN` | 각 CLI |
| `CC_MENUBAR_TEAMCLAUDE_PORT`, `CC_MENUBAR_TEAMCODEX_PORT` | 설정에 포트가 없을 때의 기본 포트(3456, 3457) |
| `CC_MENUBAR_TEAMCLAUDE_LABEL` | TeamClaude 프록시의 launchd 라벨(기본 `com.qjc.teamclaude`) |
| `CC_MENUBAR_LANG` | 화면 언어 고정(`ko` 또는 `en`, 시험용) |

Finder에서 띄운 앱은 셸 환경변수를 보지 못합니다. `launchctl setenv CC_MENUBAR_GROK_BIN /경로/grok`처럼 넣고 앱을 다시 열거나
(재부팅하면 사라짐), 로그인 항목 plist의 `EnvironmentVariables`에 적습니다.
launchd 라벨은 `defaults write dev.teamclaude.cc-menubar teamClaudeLaunchdLabel <라벨>`로도 바꿀 수 있습니다(환경변수가 우선).
라벨이 launchd에 등록돼 있지 않으면 "TeamClaude 서버 재시작"은 kickstart를 쓰지 않습니다.
서버가 꺼져 있으면 `teamclaude server`를 백그라운드로 띄워 시작만 하고, 이미 실행 중이면 건드리지 않습니다.

### 배포본 만들기(관리자)

```sh
bash menubar/package-app.sh 1.0.0
```

arm64·x86_64를 따로 컴파일해 `lipo`로 합치고 `menubar/.build/CC Menubar.app`, `menubar/.build/dist/*.zip`, `*.sha256`을 만듭니다.
ad-hoc 서명(`codesign -s -`)만 합니다. `menubar-v<버전>` 태그를 올리면 `.github/workflows/menubar-release.yml`이
테스트, 패키징, Release 초안(draft)까지 만들고, 공개 전환은 사람이 합니다.
태그 없이 Actions 화면의 workflow_dispatch로 돌리면 아티팩트만 만들고 Release는 만들지 않습니다.

## 관리 범위

- `Sources/`: 메뉴바·패널(개요·계정 풀·사용량·구독·소진 전망)·문구 표
- `DESIGN.md`: 패널 화면 규칙(시각 기준)
- `Tests/`, `run-tests.sh`: Swift/Python 회귀 검사와 스냅샷
- `../scripts/subscription-monitor.py`, `subscription-monitor-browser.js`: 선택적인 구독 확인 수집기
- `../scripts/model-usage-collector.py`: 모델 탭용 선택적 모델 사용량 수집기
- `build.sh`, `install.sh`: 독립 빌드와 설치
- `package-app.sh`: 외부 배포용 유니버설 `CC Menubar.app`(zip·sha256)

계정 데이터는 기존 `~/.config/teamclaude.json`, `~/.config/teamcodex.json`과 로컬 서버 상태를 읽습니다.
외부 CLI(Grok, Agy, Higgsfield, ccusage)는 해당 기능에만 사용되며 데스크톱 앱과 무관합니다.
구독 수집기는 기존 브라우저 도구와 qgate를 필요로 하는 선택 기능이며 메뉴바 설치가 자동 실행하지 않습니다.
모델 탭은 `~/.local/state/cc-menubar/model-usage.json` 하나만 읽습니다. 이 파일은 `python3 scripts/model-usage-collector.py`가
로컬 기록(Claude Code·Codex 세션 로그, 적대 검증 영수증, 구현 루프 원장, Hermes `state.db`, 프록시 status)에서 Python 표준 라이브러리만으로 만듭니다.
지난 실행 뒤 붙은 줄만 읽고(오프셋은 같은 폴더의 `model-usage.sqlite`), 원본 로그가 지워져도 모은 날짜별 합계는 남깁니다.
계정은 순번(C01·X01)으로만 쓰고 이메일·이름·토큰·대화 내용은 넣지 않습니다. `--install`은 qgate를 거치는 1시간 주기
`com.qjc.cc-model-usage` LaunchAgent를 등록하며, 자동으로 설치되지 않습니다. 파일이 없으면 탭은 "모델 사용량 수집 전"을 보입니다.
기존 수집기 LaunchAgent가 옛 저장소를 가리킨다면 그 `ProgramArguments`의 스크립트 경로와
`WorkingDirectory`를 이 저장소로 함께 옮겨야 합니다. 사용자 메일함 라이브 검사는 기본 실행하지 않습니다.

## 이관 출처와 검증 한계

`sangrokjung/cc-visualizer` 커밋 `ff70e27742208d4eea0900e98945abcc9810d9fa`의
`menubar/` 및 두 구독 수집 스크립트에서 이관했습니다. 원 개발자: Sangrok Jung.
현재부터 메뉴바 변경의 정본은 이 저장소입니다. 원 저장소의 데스크톱 앱은 이 프로젝트의 빌드·배포 대상이 아닙니다.

기존 러너는 availability의 초/일 경계 검사와 과거 로컬 QA 해시 검사 두 메서드를
known-red로 별도 집계합니다. 외부 메일함 검사는 opt-in입니다. 이관하면서 예외 목록이나 assertion을 넓히지 않습니다.

패널 단축키(R·1–6·⌘K)는 메뉴가 열린 동안 키 등가를 가진 높이 1pt 메뉴 항목으로 받습니다. 메뉴 추적 중에는 커스텀 뷰가
키 이벤트를 받지 못하기 때문입니다. 오프스크린 스냅샷으로는 이 경로를 검증할 수 없으니 실제 메뉴에서 확인하세요.
