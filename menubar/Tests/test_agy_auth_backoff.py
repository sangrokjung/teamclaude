# menubar/Tests/test_agy_auth_backoff.py
"""agy가 로그인 화면을 요청할 때의 대기·표시·새로 고침을 실제 로더(AppDelegate)로 본다.

AgyAuthBackoffTests.swift는 main.swift의 AppDelegate를 쓰므로 러너가 직접 컴파일하지 않는다.
여기서 main.swift의 진입점 앞(선언부)만 잘라 나머지 소스와 함께 컴파일하고, agy 자리에 가짜 실행 파일을 둔다.
가짜 agy는 호출될 때마다 calls 파일에 한 줄을 남기고, mode가 login이면 agy 1.5.30의 로그인 안내문을 stderr로 낸 뒤 버틴다.
실제 홈을 쓰지 않는다(HOME·CFFIXED_USER_HOME을 임시 폴더로)."""
import os
import pathlib
import re
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
ENTRY_MARKER = "// MARK: - 진입점"

FAKE_AGY = """#!/bin/sh
dir=$(dirname "$0")
echo call >> "$dir/calls"
printf '%s\\n' "${SSH_CONNECTION:-none}" > "$dir/ssh_marker"
command -v open > "$dir/open_path"
mode=$(cat "$dir/mode")
if [ "$mode" = login ]; then
  echo "Authentication required. Please visit the URL to log in:" >&2
  echo "Waiting for authentication (timeout 60s)..." >&2
  exec sleep 30
fi
reset=$(date -u -v+5d +%Y-%m-%dT%H:%M:%SZ)
printf '{"num_turns":0,"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.8,"reset_time":"%s"},{"window":"5h","remaining_fraction":0.9,"reset_time":"%s"}]}]}}}' "$reset" "$reset"
"""


class AgyAuthBackoffTest(unittest.TestCase):
    def test_manual_refresh_is_wired_to_the_agy_loader(self):
        main_source = (ROOT / "menubar/Sources/main.swift").read_text()
        body = re.search(r"func refreshInteractive\(\) \{.*?\n    \}\n", main_source, re.DOTALL)
        self.assertIsNotNone(body, "refreshInteractive must remain discoverable")
        self.assertIn("refreshAgyOnUserRequest()", body.group(0))
        action = re.search(r"@objc func refreshAction\(\) \{.*?\n    \}\n", main_source, re.DOTALL)
        self.assertIsNotNone(action)
        self.assertIn("refreshInteractive()", action.group(0))

    def test_login_prompt_backs_off_and_manual_refresh_recovers(self):
        with tempfile.TemporaryDirectory(prefix="cc-menubar-agy-auth-") as folder:
            folder = pathlib.Path(folder)
            main_source = (ROOT / "menubar/Sources/main.swift").read_text()
            self.assertEqual(main_source.count(ENTRY_MARKER), 1)
            declarations = folder / "ProductionMenuTypes.swift"
            declarations.write_text(main_source.split(ENTRY_MARKER)[0])
            sources = sorted(p for p in (ROOT / "menubar/Sources").glob("*.swift") if p.name != "main.swift")
            binary = folder / "agy-auth-backoff-tests"
            build = subprocess.run(["/usr/bin/swiftc", "-j", "1", "-num-threads", "1",
                                    "-framework", "Cocoa", "-framework", "Foundation", *map(str, sources),
                                    str(declarations), str(ROOT / "menubar/Tests/AgyAuthBackoffTests.swift"),
                                    "-o", str(binary)], capture_output=True, text=True, timeout=900)
            self.assertEqual(build.returncode, 0, build.stderr[-4000:])

            fake = folder / "fake"
            fake.mkdir()
            agy = fake / "agy"
            agy.write_text(FAKE_AGY)
            agy.chmod(0o755)
            home = folder / "home"
            home.mkdir()
            env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "CFFIXED_USER_HOME": str(home),
                   "CC_MENUBAR_AGY_BIN": str(agy), "AGY_FAKE_DIR": str(fake), "CC_MENUBAR_LANG": "ko",
                   "TMPDIR": os.environ.get("TMPDIR", "/tmp")}
            result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=240, env=env)
            self.assertEqual(result.returncode, 0, result.stdout[-3000:] + result.stderr[-2000:])
            self.assertIn("AgyAuthBackoffTests OK", result.stdout)
            self.assertIn("AGY-AUTH: 로그인 요청 1회째, 다음 확인 2분 뒤", result.stdout)
            self.assertIn("AGY-AUTH: 로그인 요청 2회째, 다음 확인 10분 뒤", result.stdout)

            # 실제 로더가 띄운 자식은 SSH 표지를 받고, PATH에서 먼저 잡히는 open은 임시 홈의 빈 shim이다.
            shim = home / ".claude/cache/cc-menubar-agy-bin/open"
            self.assertTrue(shim.is_file() and os.access(shim, os.X_OK), "the no-op open shim is prepared")
            self.assertEqual((fake / "ssh_marker").read_text().strip(), "127.0.0.1 1 127.0.0.1 22")
            self.assertEqual(pathlib.Path((fake / "open_path").read_text().strip()).resolve(), shim.resolve())


if __name__ == "__main__":
    unittest.main()
