# menubar/Tests/snapshot_test_fleet_monitor.py
"""빌드된 cc-menubar의 --dashboard-snapshot이 CLI 탭의 "도구별 토큰 · 오늘"과 "나스 저장장치"를 실제로 그리는지 본다.
build.sh가 mv 직전의 후보 바이너리(CC_MENUBAR_BINARY)로 실행한다(러너의 test_*.py 글롭 밖).

- 픽스처 "fleetMonitor"는 본체 대시보드 응답 모양(/api/tokens?range=day, /api/nas) 그대로이고 실제 파서를 지난다.
- 네 도구가 한 줄씩, 상태가 ok가 아니면 글자로(기록 없음·갱신 지연).
- 나스 한 줄 요약과 상태 글자, --expand-nas면 세부(RAID·SSD·하드·볼륨·SMART 권한 없음).
- 연결 안 됨·칸 없음·응답 손상·앞선 값(N분 전 값)도 글자로 말한다.
- 설정이 없으면(fleetMonitor 없음) 두 섹션을 그리지 않는다.
- 영어 화면에 한글이 없다.
CC_MENUBAR_SNAPSHOT_KEEP=<폴더>를 주면 렌더한 PNG를 그 폴더에 남긴다(눈으로 보는 용도)."""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
BINARY = pathlib.Path(os.environ.get("CC_MENUBAR_BINARY", str(ROOT / "menubar" / ".build" / "cc-menubar")))
KEEP = os.environ.get("CC_MENUBAR_SNAPSHOT_KEEP")
sys.path.insert(0, str(ROOT / "menubar" / "Tests"))
import make_dash_fixture  # noqa: E402

TIB = 1_099_511_627_776


def base_fixture():
    saved = sys.argv
    sys.argv = ["make_dash_fixture.py", "-", "--cli-local"]
    try:
        return make_dash_fixture.build()
    finally:
        sys.argv = saved


def tokens(now):
    return {
        "range": "day", "total_tokens": 12_340_000,
        "tools": [
            {"tool": "claude", "input": 1_200_000, "output": 340_000, "cache_read": 10_500_000, "cache_create": 300_000,
             "reasoning": None, "total": 12_340_000, "calls": 420, "last_ts": now - 120, "state": "ok", "last_ok_at": now - 60},
            {"tool": "codex", "input": 800_000, "output": 90_000, "cache_read": 2_100_000, "cache_create": 0,
             "reasoning": 40_000, "total": 2_990_000, "calls": 61, "last_ts": now - 3600, "state": "ok", "last_ok_at": now - 60},
            {"tool": "grok", "input": 0, "output": 0, "cache_read": 0, "cache_create": 0, "reasoning": None,
             "total": 0, "calls": 0, "last_ts": None, "state": "unset", "last_ok_at": None},
            {"tool": "antigravity", "input": 5000, "output": 700, "cache_read": 4000, "cache_create": 0, "reasoning": 300,
             "total": 9700, "calls": 3, "last_ts": now - 7200, "state": "stale", "last_ok_at": now - 1800},
        ],
        "tool_series": [],
    }


def smart_needs_root():
    return {"available": False, "reason": "needs_root", "health": None, "percentage_used": None,
            "available_spare": None, "media_errors": None, "power_on_hours": None}


def nas(now, stale=False, collected_age=60):
    return {
        "schema": 1, "generated_at": now, "collected_at": now - collected_age, "stale": stale,
        "reachable": True, "error": None, "uptime_s": 259_200,
        "ssd": [{"name": "nvme0n1", "model": "YSO128GTLCW-E3C-2", "size_bytes": 128_035_676_160, "temp_c": 43.4,
                 "state": "live", "partitions": [{"mount": "/rootfs", "size_bytes": 10_000_000_000, "used_bytes": 4_000_000_000}],
                 "smart": smart_needs_root()}],
        "disks": [{"name": n, "model": "ST16000NT001-3MC101", "size_bytes": 16_000_900_661_248, "rotational": True,
                   "temp_c": None, "smart": smart_needs_root()} for n in ("sda", "sdb")],
        "raid": [{"name": "md1", "level": "raid1", "members_total": 2, "members_up": 1, "state": "rebuilding",
                  "progress_pct": 6.2, "eta_min": 903.8, "speed_kbs": 269_875}],
        "volumes": [{"mount": "/volume1", "size_bytes": int(14.6 * TIB), "used_bytes": int(1.3 * TIB)}],
    }


@unittest.skipUnless(BINARY.exists(), f"binary not built: {BINARY}")
class FleetMonitorSnapshotTests(unittest.TestCase):
    def render(self, data, lang="ko", extra=(), name=None):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "fixture.json"
            path.write_text(json.dumps(data, ensure_ascii=False))
            out = pathlib.Path(tmp) / "out.png"
            result = subprocess.run([str(BINARY), "--dashboard-snapshot", str(path), str(out), "--tab", "cli", *extra],
                                    capture_output=True, text=True, timeout=120,
                                    env={**os.environ, "CC_MENUBAR_LANG": lang})
            texts = [line.split("=", 1)[1] for line in result.stdout.splitlines() if line.startswith("TEXT cli=")]
            rendered = out.exists() and out.stat().st_size > 0
            if KEEP and rendered and name:
                pathlib.Path(KEEP).mkdir(parents=True, exist_ok=True)
                shutil.copy(out, pathlib.Path(KEEP) / f"{name}.png")
            return result, "\n".join(texts), rendered

    def test_tools_and_nas_summary(self):
        now = int(time.time())
        data = base_fixture()
        data["fleetMonitor"] = {"tokens": tokens(now), "nas": nas(now)}
        result, joined, rendered = self.render(data, name="fleet-ko")
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertTrue(rendered)
        for word in ("도구별 토큰 · 오늘", "오늘 합계 15.3M", "Claude Code", "Codex", "Grok", "Antigravity",
                     "12.3M", "입력 1.2M", "캐시 읽기 10.5M", "생각 40K", "호출 420", "기록 없음", "갱신 지연",
                     "나스 저장장치", "RAID 복제 6.2% · 약 15시간 · SSD 43℃ · 1.3/14.6TB", "RAID 복제 중",
                     "SMART 권한 없음", "자세히 ⌄"):
            with self.subTest(word=word):
                self.assertIn(word, joined)
        self.assertNotIn("264MB/s", joined, "details stay folded until the summary row is pressed")

    def test_expanded_nas_details(self):
        now = int(time.time())
        data = base_fixture()
        data["fleetMonitor"] = {"tokens": tokens(now), "nas": nas(now)}
        result, joined, _ = self.render(data, extra=("--expand-nas",), name="fleet-ko-expanded")
        self.assertEqual(0, result.returncode, result.stderr)
        for word in ("md1 RAID1 · 복제 중 6.2% · 약 15시간 · 264MB/s · 1/2 정상", "SSD nvme0n1", "하드 sda", "온도 모름",
                     "/volume1 · 1.3/14.6TB (9%)", "가동 3일", "접기 ⌃", "Higgsfield"):
            with self.subTest(word=word):
                self.assertIn(word, joined)
        self.assertNotIn("YSO128", joined)

    def test_disconnected_and_missing_fields(self):
        data = base_fixture()
        data["fleetMonitor"] = {"tokens": {"range": "day", "total_tokens": 5}, "nasError": "timeout"}
        result, joined, _ = self.render(data, name="fleet-ko-disconnected")
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertIn("대시보드 연결 안 됨 · 도구별 칸 없음", joined)
        self.assertIn("대시보드 연결 안 됨 · 시간 초과", joined)
        self.assertIn("연결 안 됨", joined)
        self.assertNotIn("Claude Code", joined, "no values → no rows")

    def test_corrupt_and_stale_values(self):
        now = int(time.time())
        data = base_fixture()
        data["fleetMonitor"] = {"tokens": "<html>oops</html>", "nas": nas(now, stale=True, collected_age=25 * 60)}
        result, joined, _ = self.render(data)
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertIn("대시보드 연결 안 됨 · 응답 손상", joined)
        self.assertIn("갱신 지연 · 25분 전 값", joined)

    def test_collector_error_is_written_out(self):
        # 수집기 원본 모양(generated_at·stale 없음)과 필수 조회 하나 실패(reachable=true, error="query_failed:raid").
        now = int(time.time())
        raw = nas(now)
        for key in ("generated_at", "stale"):
            raw.pop(key)
        raw["error"] = "query_failed:raid"
        raw["raid"] = []
        data = base_fixture()
        data["fleetMonitor"] = {"tokens": tokens(now), "nas": raw}
        result, joined, _ = self.render(data, name="fleet-ko-query-failed")
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertIn("일부 조회 실패", joined)
        self.assertIn("조회 실패: raid", joined)

    def test_previous_values_are_labelled(self):
        now = int(time.time())
        data = base_fixture()
        data["fleetMonitor"] = {"tokens": tokens(now), "nas": nas(now), "okAgeSeconds": 300,
                                "tokensError": "unreachable", "nasError": "unreachable"}
        result, joined, _ = self.render(data)
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertIn("대시보드 연결 안 됨 · 응답 없음 · 5분 전 값", joined)
        self.assertGreaterEqual(joined.count("연결 안 됨 · 응답 없음 · 5분 전 값"), 2, "tools notice and NAS word both give the reason and the age")
        self.assertIn("Claude Code", joined, "earlier values stay, dimmed")

    def test_hidden_without_config(self):
        result, joined, _ = self.render(base_fixture())
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertNotIn("도구별 토큰", joined)
        self.assertNotIn("나스 저장장치", joined)

    def test_bad_fixture_shape_fails(self):
        data = base_fixture()
        data["fleetMonitor"] = ["bad"]
        result, _, rendered = self.render(data)
        self.assertNotEqual(0, result.returncode)
        self.assertIn("fleetMonitor", result.stderr)
        self.assertFalse(rendered)

    def test_english_has_no_hangul(self):
        now = int(time.time())
        data = base_fixture()
        data["fleetMonitor"] = {"tokens": tokens(now), "nas": nas(now)}
        result, joined, _ = self.render(data, lang="en", extra=("--expand-nas",), name="fleet-en-expanded")
        self.assertEqual(0, result.returncode, result.stderr)
        for word in ("Tokens by tool · today", "Today 15.3M", "No records", "NAS storage",
                     "RAID rebuild 6.2% · ~15h · SSD 43°C · 1.3/14.6TB", "SMART needs root", "Hide ⌃"):
            with self.subTest(word=word):
                self.assertIn(word, joined)
        self.assertIsNone(re.search(r"[가-힣]", joined), joined)


if __name__ == "__main__":
    unittest.main()
