# menubar/Tests/test_usage_load_outcome.py
"""ccusage 실패 분류(종료 코드·시간 초과·해석 불가)가 실제 로더와 대시보드에 도달하는지 확인한다.

UsageLoadOutcomeTests.swift는 main.swift의 AppDelegate·대시보드를 쓰므로 러너가 직접 컴파일하지 않는다.
여기서 main.swift의 진입점 앞(선언부)만 잘라 나머지 소스와 함께 컴파일하고, npx 자리에 가짜 실행 파일을 둔다."""
import datetime
import json
import os
import pathlib
import shlex
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
ENTRY_MARKER = "// MARK: - 진입점"

FAKE_NPX = """#!/bin/sh
dir=$(dirname "$0")
PYTHON=@PYTHON@
mode=$(cat "$dir/mode")
# 부른 명령을 남긴다. 앱은 daily만 불러야 한다(weekly·monthly를 부르면 dailyOnlyChecks가 잡는다).
echo "$3" >> "$dir/calls.log"
if [ "$3" != daily ]; then echo '{"'"$3"'":[]}'; exit 0; fi
case "$mode" in
  exit) echo partial; exit 3 ;;
  garbage) echo "not json at all"; exit 0 ;;
  empty) exit 0 ;;
  nodata) echo '{"daily":[],"totals":{}}' ;;
  today) cat "$dir/today.json" ;;
  yesterday) cat "$dir/yesterday.json" ;;
  slow)
    head -c 20 "$dir/today.json"; sleep 0.5; tail -c +21 "$dir/today.json" ;;
  hang) trap '' TERM; exec /bin/sleep 30 ;;
  flood)
    echo $$ > "$dir/flood.pid"
    trap '' TERM
    i=0; while [ $i -lt 128 ]; do head -c 65536 /dev/zero; i=$((i + 1)); done
    exec /bin/sleep 30 ;;
  burst) head -c 1048576 /dev/zero; exit 0 ;;
  fixedday)
    cat "$dir/fixedday.json" ;;
  bigwrite)
    # 한 번의 write()로 64MB를 낸다. 끝까지 써지면(파일로 받으면 그렇다) 표시 파일을 남긴다.
    echo $$ > "$dir/flood.pid"
    trap '' TERM
    "$PYTHON" -c 'import os, sys; os.write(1, b"x" * (64 << 20)); open(sys.argv[1], "w").write("done")' "$dir/bigwrite.done"
    exec /bin/sleep 30 ;;
  orphan)
    # 직접 자식은 바로 끝나고, 같은 그룹의 손자가 TERM을 무시한 채 계속 쓴다.
    echo $$ > "$dir/flood.pid"
    /bin/sh -c 'trap "" TERM; while :; do echo x; /bin/sleep 0.1; done' &
    echo $! > "$dir/orphan.pid"
    exit 0 ;;
  multiday) cat "$dir/multiday.json" ;;
  multidaynototals) cat "$dir/multiday-nototals.json" ;;
  badcost) cat "$dir/badcost.json" ;;
  racefull|racequick)
    # 겹친 두 갱신의 완료 순서를 고정한다. 첫 호출(먼저 시작)은 옛 값, 둘째 호출(나중에 시작)은 새 값을 낸다.
    # racefull: 먼저 시작한 쪽이 먼저 끝난다. racequick: 나중에 시작한 쪽이 먼저 끝난다.
    n=$(cat "$dir/race.n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$dir/race.n"
    if [ "$mode" = racefull ]; then first=1.0; second=2.0; else first=2.5; second=0.5; fi
    if [ "$n" -eq 1 ]; then /bin/sleep "$first"; cat "$dir/race-old.json"
    else /bin/sleep "$second"; cat "$dir/race-new.json"; fi ;;
esac
"""


class UsageLoadOutcomeTests(unittest.TestCase):
    def test_failures_are_not_reported_as_no_data(self):
        with tempfile.TemporaryDirectory(prefix="cc-menubar-usage-outcome-") as folder:
            folder = pathlib.Path(folder)
            main_source = (ROOT / "menubar/Sources/main.swift").read_text()
            self.assertEqual(main_source.count(ENTRY_MARKER), 1)
            declarations = folder / "ProductionMenuTypes.swift"
            declarations.write_text(main_source.split(ENTRY_MARKER)[0])
            sources = sorted(p for p in (ROOT / "menubar/Sources").glob("*.swift") if p.name != "main.swift")
            binary = folder / "usage-outcome-tests"
            build = subprocess.run(["/usr/bin/swiftc", "-j", "1", "-num-threads", "1",
                                    "-framework", "Cocoa", "-framework", "Foundation", *map(str, sources),
                                    str(declarations), str(ROOT / "menubar/Tests/UsageLoadOutcomeTests.swift"),
                                    "-o", str(binary)], capture_output=True, text=True, timeout=900)
            self.assertEqual(build.returncode, 0, build.stderr[-4000:])

            fake = folder / "fake"
            fake.mkdir()
            npx = fake / "npx"
            npx.write_text(FAKE_NPX.replace("@PYTHON@", shlex.quote(sys.executable)))
            npx.chmod(0o755)
            today = datetime.date.today().isoformat()
            (fake / "today.json").write_text(json.dumps({
                "daily": [{"period": today, "totalCost": 1.25, "inputTokens": 10, "outputTokens": 5,
                           "cacheCreationTokens": 0, "cacheReadTokens": 0}],
                "totals": {"totalCost": 1.25, "totalTokens": 15},
            }))
            yesterday = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
            (fake / "yesterday.json").write_text(json.dumps({
                "daily": [{"period": yesterday, "totalCost": 7.77, "inputTokens": 70, "outputTokens": 7,
                           "cacheCreationTokens": 0, "cacheReadTokens": 0}],
                "totals": {"totalCost": 7.77, "totalTokens": 77},
            }))
            # 자정 경계 검사용 지난 날짜 하루치(실제 오늘과 겹치지 않는다).
            (fake / "fixedday.json").write_text(json.dumps({
                "daily": [{"period": "2020-01-15", "totalCost": 4.5, "inputTokens": 40, "outputTokens": 5,
                           "cacheCreationTokens": 0, "cacheReadTokens": 0}],
                "totals": {"totalCost": 4.5, "totalTokens": 45},
            }))
            # daily 한 번으로 주·월·누적·모델별 분해를 만드는지 보는 여러 날 자료. 오늘·어제·8일 전·40일 전을 두고,
            # 기대값은 여기서 따로 계산해 넘긴다(어느 날짜에 돌려도 이번 주·이번 달 경계가 맞게).
            this_day = datetime.date.today()
            monday = this_day - datetime.timedelta(days=this_day.weekday())

            def entry(day, cost, tokens, models):
                return {"period": day.isoformat(), "totalCost": cost, "inputTokens": tokens[0],
                        "outputTokens": tokens[1], "cacheCreationTokens": tokens[2], "cacheReadTokens": tokens[3],
                        # 실제 ccusage의 totalTokens는 네 칸 합보다 클 수 있다(2026-12-22 실측 253일 중 74일).
                        # 주·월 토큰은 이 칸을 더해야 weekly·monthly 직접 값과 같다.
                        "totalTokens": sum(tokens) + 7, "modelsUsed": [name for name, _ in models],
                        "modelBreakdowns": [{"modelName": name, "cost": part, "inputTokens": tokens[0],
                                             "outputTokens": 0, "cacheCreationTokens": 0, "cacheReadTokens": 0}
                                            for name, part in models]}

            days = [
                entry(this_day - datetime.timedelta(days=40), 16.0, (100, 50, 5, 5),
                      [("claude-opus-4-8", 16.0)]),
                entry(this_day - datetime.timedelta(days=8), 8.0, (80, 40, 4, 4),
                      [("claude-opus-4-8", 6.0), ("gpt-6-astra", 2.0)]),
                entry(this_day - datetime.timedelta(days=1), 2.5, (20, 10, 2, 2),
                      [("claude-opus-4-8", 0.5), ("gpt-6-astra", 2.0)]),
                entry(this_day, 1.25, (10, 5, 1, 1), [("claude-opus-4-8", 1.0), ("claude-sonnet-5", 0.25)]),
            ]
            (fake / "multiday.json").write_text(json.dumps({
                "daily": days,
                "totals": {"totalCost": sum(d["totalCost"] for d in days),
                           "totalTokens": sum(d["totalTokens"] for d in days)},
            }))
            # 합계 블록이 아예 없는 출력. 누적은 날짜별 값의 합이어야 한다.
            (fake / "multiday-nototals.json").write_text(json.dumps({"daily": days}))
            in_week = [d for d in days if monday.isoformat() <= d["period"] <= this_day.isoformat()]
            in_month = [d for d in days if d["period"].startswith(this_day.strftime("%Y-%m"))]
            by_model = {}
            for d in in_month:
                for row in d["modelBreakdowns"]:
                    by_model[row["modelName"]] = by_model.get(row["modelName"], 0.0) + row["cost"]
            top_model = max(by_model, key=by_model.get)
            (fake / "multiday-expected.json").write_text(json.dumps({
                "weekCost": sum(d["totalCost"] for d in in_week),
                "weekTokens": sum(d["totalTokens"] for d in in_week),
                "monthCost": sum(d["totalCost"] for d in in_month),
                "monthTokens": sum(d["totalTokens"] for d in in_month),
                "allTimeCost": sum(d["totalCost"] for d in days),
                "allTimeTokens": sum(d["totalTokens"] for d in days),
                "topModel": top_model, "topModelCost": by_model[top_model], "modelCount": len(by_model),
            }))
            # 형식이 틀린 daily(비용이 문자열). 0으로 읽어 이전 값을 덮으면 안 된다.
            (fake / "badcost.json").write_text(json.dumps({
                "daily": [{"period": this_day.isoformat(), "totalCost": "bad", "inputTokens": 1, "outputTokens": 1,
                           "cacheCreationTokens": 0, "cacheReadTokens": 0}],
                "totals": {"totalCost": 0, "totalTokens": 2},
            }))
            # 겹친 갱신 순서 검사용: 먼저 시작한 실행이 읽은 옛 값과 나중에 시작한 실행이 읽은 새 값.
            for name, cost in (("race-old.json", 1.0), ("race-new.json", 2.0)):
                (fake / name).write_text(json.dumps({
                    "daily": [{"period": today, "totalCost": cost, "inputTokens": 10, "outputTokens": 5,
                               "cacheCreationTokens": 0, "cacheReadTokens": 0}],
                    "totals": {"totalCost": cost, "totalTokens": 15},
                }))
            home = folder / "home"
            home.mkdir()
            env = {key: value for key, value in os.environ.items() if not key.startswith("CC_MENUBAR_")}
            # 아래 기대 문구는 한국어다. 기계의 시스템 언어(CI는 영어)와 무관하게 판정하도록 고정한다.
            env.update(HOME=str(home), CFFIXED_USER_HOME=str(home), CC_MENUBAR_NPX_BIN=str(npx),
                       CC_MENUBAR_LANG="ko")
            result = subprocess.run([str(binary), str(fake)], capture_output=True, text=True, timeout=120,
                                    env=env, cwd=str(home))
            self.assertEqual(result.returncode, 0, result.stdout[-4000:] + result.stderr[-4000:])
            self.assertIn("UsageLoadOutcomeTests: ok", result.stdout)


if __name__ == "__main__":
    unittest.main()
