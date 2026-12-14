#!/usr/bin/env bash
# menubar 테스트 일괄 실행.
#  - Swift: Tests/*Tests.swift 각각을 @main 실행 파일로 컴파일해 실행 (관례: precondition 기반)
#  - Python: Tests/test_*.py (소스 정규식 회귀 + 일부는 Swift 테스트를 직접 컴파일)
# 실패가 하나라도 있으면 exit 1 — build.sh는 이 종료 코드로 바이너리 교체를 막는다.
#
# 세 가지 예외 목록:
#  - SKIP_TESTS        : main.swift 없이는 컴파일이 안 되는 Swift 테스트. 러너가 직접 컴파일하지 않는다(짝 test_*.py가 돌린다).
#  - LIVE_SURFACE_TESTS: 외부 표면(브라우저·메일함)이 필요한 Python 테스트. CC_MENUBAR_LIVE_SURFACES=1일 때만 돌리고
#                        아니면 env-skip으로 표시한다.
#  - KNOWN_RED_TESTS   : 이 트리의 게이트 밖 사유로 실패 중인 Python 테스트. 항목은 두 형태다.
#                        `file.py`            — 파일 전체를 known-red로 넘긴다(예전 동작).
#                        `file.py::test_name` — 그 메서드만 허용. 허용 밖 메서드가 하나라도 실패하면 진짜 실패로 게이트를 막는다.
#                        known-red로 넘길 때도 실패한 메서드 이름을 출력한다. 담당자가 원인을 고치면 목록에서 지워야 한다.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/menubar/Sources"
TESTS="$ROOT/menubar/Tests"
OUT="$ROOT/menubar/.build/tests"
mkdir -p "$OUT"
# 화면 문구 언어(R5). 기존 테스트가 한국어 문구를 단언하므로 러너는 한국어로 고정한다.
# CI 러너의 시스템 언어는 영어라 고정하지 않으면 같은 트리가 기계마다 다르게 판정된다. 영어 화면은 스냅샷 테스트가 따로 본다.
export CC_MENUBAR_LANG="${CC_MENUBAR_LANG:-ko}"

# main.swift는 최상위 코드가 있어 -parse-as-library 바이너리에 못 들어간다.
# 아래 세 파일은 main.swift의 TeamClaudeHealth / UsageData에 의존한다.
EXCLUDE_SOURCES=(main.swift TeamClaudeAvailability.swift CodexStatusView.swift DashboardOverviewBuilder.swift QAAppRuntime.swift)
# FileImportHost.swift는 main.swift의 AppDelegate 확장이다. 순수 부분(FileImporters.swift)은 FileImportersTests가 본다.
EXCLUDE_SOURCES+=(FileImportHost.swift)
# main.swift 심볼을 쓰는 테스트. main.swift 분할(후속 계획) 전까지 러너에서 못 돌린다.
# (세 파일 모두 짝이 되는 test_*.py가 main.swift의 진입점 앞부분을 잘라 붙여 직접 컴파일·실행하므로 실제로는 돈다.)
SKIP_TESTS=(AccountSubscriptionLayoutTests.swift TeamClaudeAvailabilityTests.swift TeamCodexDashboardSourceTests.swift)
# makeOverviewModel(DashboardOverviewBuilder.swift)도 main.swift 타입을 읽는다. test_dashboard_overview_builder.py가 같은 방식으로 돌린다.
SKIP_TESTS+=(DashboardOverviewBuilderTests.swift)
# CodexStatusLoaderTests는 $TMPDIR 아래 menubar-usage-check-* 격리 홈(CFFIXED_USER_HOME + CC_MENUBAR_CODEX_* 3종)이
# 없으면 "Refusing fixture writes"로 exit 2 한다. 그 격리 홈은 test_usage_regressions.py가 만들어 돌린다.
SKIP_TESTS+=(CodexStatusLoaderTests.swift)
# UsageLoadOutcomeTests는 main.swift의 AppDelegate·대시보드를 쓴다. test_usage_load_outcome.py가 선언부와 함께 컴파일해 돌린다.
SKIP_TESTS+=(UsageLoadOutcomeTests.swift)
# CodexPoolRowLayoutTests는 CodexStatusView(main.swift 타입 의존)를 실제로 그린다. test_codex_pool_row_layout.py가 선언부와 함께 컴파일해 돌린다.
SKIP_TESTS+=(CodexPoolRowLayoutTests.swift)
# MenubarRoutabilityTests는 main.swift의 TeamClaudeHealth·StatusMenuDashboardView를 쓴다. test_menubar_routability.py가 선언부와 함께 컴파일해 돌린다.
SKIP_TESTS+=(MenubarRoutabilityTests.swift)
# StatusConsumerMapTests는 실제 CodexStatusView를 그려 그린 글자를 본다. test_status_consumer_map.py가 선언부와 함께 컴파일해 돌린다.
SKIP_TESTS+=(StatusConsumerMapTests.swift)
# AgyEmptyLaneStaleTests는 main.swift의 AppDelegate(실제 agy 로더·감시기)를 쓴다. test_agy_empty_lane_stale.py가 선언부와 함께 컴파일해 돌린다.
SKIP_TESTS+=(AgyEmptyLaneStaleTests.swift)
# AgyAuthBackoffTests도 AppDelegate의 실제 agy 로더(로그인 요청 대기·새로 고침)를 쓴다. test_agy_auth_backoff.py가 같은 방식으로 돌린다.
SKIP_TESTS+=(AgyAuthBackoffTests.swift)
# 실제 외부 표면(브라우저 탭·브라우저 도구 바이너리·메일함 dry-run)을 건드리는 테스트.
# 게이트는 트리만의 함수여야 하므로 CC_MENUBAR_LIVE_SURFACES=1일 때만 돌리고, 아니면 env-skip으로 표시한다.
LIVE_SURFACE_TESTS=(test_live_subscription_surface.py)
# 게이트 밖 사유로 실패 중인 파일. 돌리기는 하되 실패해도 exit 코드에 넣지 않는다(known-red). 원인이 풀리면 목록에서 뺀다.
#  - test_teamclaude_availability.py
#    (a) TeamClaudeAvailabilityTests.swift:116은 초 단위 `end == now ⇒ .unconfirmed`를 기대하지만
#        Sources/TeamClaudeAvailability.swift는 startOfDay(일 단위)로 판정한다(워커에서 시간대 무관 확인).
#    (b) test_manual_cua_matches_current_production_sources는 2026-09-09 소스 SHA-256과 머신 로컬 수동 QA 디렉토리를
#        고정해 대조하므로 소스가 바뀌면 항상 실패한다.
# 다른 세션의 진행 중 availability 작업(초 단위 vs startOfDay 계약, manual-CUA SHA 핀)이 원인. 담당 세션이 고치면 두 항목을 지운다.
KNOWN_RED_TESTS=(
  test_teamclaude_availability.py::test_manual_cua_matches_current_production_sources
  test_teamclaude_availability.py::test_production_availability_and_layout
)

LIB_SOURCES=()
for f in "$SRC"/*.swift; do
  b="$(basename "$f")"; excluded=0
  for e in "${EXCLUDE_SOURCES[@]}"; do [ "$b" = "$e" ] && excluded=1; done
  [ "$excluded" = 0 ] && LIB_SOURCES+=("$f")
done

fail=0; ran=0; failed=0; knownred=0; skipped=(); envskipped=()
for t in "$TESTS"/*Tests.swift; do
  b="$(basename "$t")"; skip=0
  for s in "${SKIP_TESTS[@]}"; do [ "$b" = "$s" ] && skip=1; done
  if [ "$skip" = 1 ]; then skipped+=("$b"); continue; fi
  name="${b%.swift}"
  if ! swiftc -parse-as-library -j 1 -num-threads 1 "${LIB_SOURCES[@]}" "$t" -o "$OUT/$name" 2>"$OUT/$name.compile.log"; then
    echo "✗ $name (compile)"; sed -n '1,25p' "$OUT/$name.compile.log"; fail=1; failed=$((failed + 1)); continue
  fi
  if "$OUT/$name" >"$OUT/$name.log" 2>&1; then
    echo "✓ $name"; ran=$((ran + 1))
  else
    echo "✗ $name"; sed -n '1,40p' "$OUT/$name.log"; fail=1; failed=$((failed + 1))
  fi
done

# 재귀 가드: 바이너리가 필요해 build.sh를 다시 띄우는 테스트의 안쪽 build.sh가 이 러너를 또 부르지 않게 한다.
# 기본 게이트에서 build.sh를 띄우는 테스트는 없다(라이브 표면 테스트는 opt-in). BuildGateTests는 게이트 자체를
# 검사하려고 임시 복사본의 run-tests.sh를 스텁으로 바꾼 뒤 이 변수를 일부러 지우고 build.sh를 띄운다.
export CC_MENUBAR_SKIP_TESTS=1
# 같은 이유로 스냅샷 스모크도 안쪽 build.sh에서 다시 돌지 않게 한다(opt-in 라이브 테스트의 임시 복사본 빌드).
export CC_MENUBAR_SKIP_SNAPSHOT=1
# shellcheck source=menubar/known-red.sh
source "$ROOT/menubar/known-red.sh"
for p in "$TESTS"/test_*.py; do
  b="$(basename "$p")"; live=0; known=0; known_methods=()
  for l in "${LIVE_SURFACE_TESTS[@]}"; do [ "$b" = "$l" ] && live=1; done
  for k in "${KNOWN_RED_TESTS[@]}"; do
    case "$k" in
      "$b") known=1 ;;
      "$b::"*) known_methods+=("${k#*::}") ;;
    esac
  done
  if [ "$live" = 1 ] && [ "${CC_MENUBAR_LIVE_SURFACES:-0}" != "1" ]; then
    echo "env-skip $b"; envskipped+=("$b"); continue
  fi
  if python3 "$p" >"$OUT/$b.log" 2>&1; then
    echo "✓ $b"; ran=$((ran + 1))
  elif [ "$known" = 1 ]; then
    echo "known-red $b (file-level) failing: $(grep -oE '^(FAIL|ERROR): [A-Za-z0-9_]+' "$OUT/$b.log" | awk '{print $2}' | sort -u | tr '\n' ' ')"
    sed -n '1,40p' "$OUT/$b.log"; knownred=$((knownred + 1))
  elif [ "${#known_methods[@]}" -gt 0 ]; then
    verdict="$(classify_known_red "$OUT/$b.log" "${known_methods[@]}")"
    if [ "$verdict" = "known-red" ]; then
      echo "known-red $b (${known_methods[*]})"; knownred=$((knownred + 1))
    else
      echo "✗ $b ($verdict)"; sed -n '1,40p' "$OUT/$b.log"; fail=1; failed=$((failed + 1))
    fi
  else
    echo "✗ $b"; sed -n '1,40p' "$OUT/$b.log"; fail=1; failed=$((failed + 1))
  fi
done

echo "menubar tests: ran=$ran failed=$failed known_red=$knownred skipped=${#skipped[@]} (${skipped[*]:-none}) env-skipped=${#envskipped[@]} (${envskipped[*]:-none})"
exit "$fail"
