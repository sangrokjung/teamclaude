import Foundation

// agy 사용량 조회가 로그인 화면(브라우저 탭)을 열지 못하게 하는 장치의 테스트.
// 2026-12-12 밤 사무실 인터넷이 끊긴 동안 60초 폴링이 호출마다 구글 로그인 탭을 열어
// 머신마다 수십 개가 쌓였다. 가짜 agy 스크립트로 같은 상황을 만들고 본다.
// 가짜는 `open`을 실제로 부르지 않고 어디로 풀리는지만 적는다(구현이 틀려도 탭이 열리지 않게).

@main
struct AgyAuthGuardTests {
    static func main() {
        testChildEnvironment()
        testLoginPromptDetection()
        testRetrySchedule()
        testFetchBlocked()
        testProbeStopsOnLoginPrompt()
        testProbeStillReadsUsage()
        testProbePlainFailureStaysFailed()
        testProbeKillsChildThatIgnoresSigterm()
        testOpenShimFailureStillGuards()
        testPromptBeyondScanLimitIsAPlainFailure()
        testTrackerAndStatusShowLogin()
        print("agy auth guard test passed")
    }

    static func testChildEnvironment() {
        let env = agyChildEnvironment(base: ["PATH": "/usr/bin:/bin", "HOME": "/Users/x"], shimDirectory: "/tmp/shim")
        precondition(env["SSH_CONNECTION"] == agyHeadlessMarker, "the child must look headless so agy prints the URL instead of opening a browser")
        precondition(env["PATH"] == "/tmp/shim:/usr/bin:/bin", "the no-op open must be found before /usr/bin/open")
        precondition(env["HOME"] == "/Users/x", "other variables pass through")

        let existing = agyChildEnvironment(base: ["SSH_CONNECTION": "10.0.0.1 5 10.0.0.2 22", "PATH": "/bin"], shimDirectory: nil)
        precondition(existing["SSH_CONNECTION"] == "10.0.0.1 5 10.0.0.2 22", "a real SSH marker is kept")
        precondition(existing["PATH"] == "/bin", "without a shim the PATH is unchanged")

        let bare = agyChildEnvironment(base: [:], shimDirectory: "/tmp/shim")
        precondition(bare["PATH"] == "/tmp/shim:/usr/bin:/bin:/usr/sbin:/sbin", "a missing PATH gets the system default after the shim")
        let emptyMarker = agyChildEnvironment(base: ["SSH_CONNECTION": ""], shimDirectory: nil)
        precondition(emptyMarker["SSH_CONNECTION"] == agyHeadlessMarker, "an empty marker does not count as headless")
    }

    static func testLoginPromptDetection() {
        precondition(agyOutputAsksForLogin("Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?x=1"))
        precondition(agyOutputAsksForLogin("Waiting for authentication (timeout 60s)..."))
        precondition(agyOutputAsksForLogin("{\"status\":\"ERROR\",\"error\":\"authentication failed or timed out\"}"))
        precondition(!agyOutputAsksForLogin(""), "silence is not a login prompt")
        precondition(!agyOutputAsksForLogin("warning: update available"), "unrelated stderr is not a login prompt")
        precondition(!agyOutputAsksForLogin("{\"command\":{\"name\":\"usage\"}}"), "a usage payload is not a login prompt")
    }

    static func testRetrySchedule() {
        precondition(agyAuthRetryDelay(consecutive: 1) == 120)
        precondition(agyAuthRetryDelay(consecutive: 2) == 600)
        precondition(agyAuthRetryDelay(consecutive: 3) == 1800)
        precondition(agyAuthRetryDelay(consecutive: 4) == 3600)
        precondition(agyAuthRetryDelay(consecutive: 99) == 3600, "the wait stops growing at one hour, so a network outage clears within the hour")
        precondition(agyAuthRetryDelay(consecutive: 0) == 120, "a nonsense count still waits")
        precondition(agyAuthRetryDelay(consecutive: 1) > agyUsageFetchInterval, "a login prompt must slow the poll down")
        precondition(!agyAuthShowsLogin(consecutive: 1), "one prompt may be a network blip: keep the last value, do not raise a login alarm")
        precondition(agyAuthShowsLogin(consecutive: 2), "a prompt that repeats after the first wait is reported")
        precondition(!agyAuthShowsLogin(consecutive: 0))
    }

    static func testFetchBlocked() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        precondition(!agyFetchBlocked(now: now, blockedUntil: nil, force: false))
        precondition(agyFetchBlocked(now: now, blockedUntil: now.addingTimeInterval(60), force: false), "the timer waits out the pause")
        precondition(!agyFetchBlocked(now: now, blockedUntil: now.addingTimeInterval(60), force: true), "a person asking for a refresh is not blocked")
        precondition(!agyFetchBlocked(now: now, blockedUntil: now, force: false), "the pause ends at its deadline")
        precondition(!agyFetchBlocked(now: now, blockedUntil: now.addingTimeInterval(-1), force: false))
    }

    // MARK: 가짜 agy로 실제 실행 경로를 본다

    /// 자식이 봐야 하는 SSH_CONNECTION. 이 테스트 자체가 ssh 세션(워커) 안에서 돌면 실제 값이 그대로 가고,
    /// 아니면 표지가 들어간다. 어느 쪽이든 비어 있지 않아야 agy가 브라우저를 열지 않는다.
    static func expectedChildSSH() -> String {
        let own = ProcessInfo.processInfo.environment["SSH_CONNECTION"] ?? ""
        return own.isEmpty ? agyHeadlessMarker : own
    }

    static func makeSandbox(_ name: String, script: String) -> (root: URL, executable: URL, workspace: URL, shim: URL) {
        let root = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("agy-auth-guard-\(name)-\(UUID().uuidString)", isDirectory: true)
        let workspace = root.appendingPathComponent("ws", isDirectory: true)
        let shim = root.appendingPathComponent("shim", isDirectory: true)
        try! FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
        let executable = root.appendingPathComponent("fake-agy")
        try! script.write(to: executable, atomically: true, encoding: .utf8)
        try! FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        return (root, executable, workspace, shim)
    }

    static func runProbe(executable: URL, workspace: URL, shim: URL, timeout: TimeInterval) -> (outcome: AgyFetchOutcome?, seconds: TimeInterval) {
        let done = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var outcome: AgyFetchOutcome?
        let started = Date()
        runAgyUsageProbe(executable: executable, workspace: workspace,
                         shimDirectory: agyPrepareOpenShim(at: shim), timeout: timeout) { result in
            lock.lock(); outcome = result; lock.unlock()
            done.signal()
        }
        _ = done.wait(timeout: .now() + timeout + agyKillGrace + 10)
        lock.lock(); defer { lock.unlock() }
        return (outcome, Date().timeIntervalSince(started))
    }

    static func testProbeStopsOnLoginPrompt() {
        // 로그인 화면을 요청하고 60초를 기다리는 agy를 흉내 낸다.
        let script = """
        #!/bin/sh
        echo "ssh=${SSH_CONNECTION:-unset}" > obs.txt
        echo "open=$(command -v open)" >> obs.txt
        echo "pid=$$" >> obs.txt
        echo "Authentication required. Please visit the URL to log in:" >&2
        echo "  https://accounts.google.com/o/oauth2/auth?client_id=x" >&2
        exec sleep 60
        """
        let box = makeSandbox("login", script: script)
        defer { try? FileManager.default.removeItem(at: box.root) }
        let run = runProbe(executable: box.executable, workspace: box.workspace, shim: box.shim, timeout: 30)
        precondition(run.outcome == .authRequired, "a login prompt is reported as its own outcome, got \(String(describing: run.outcome))")
        precondition(run.seconds < 20, "the probe stops at the prompt instead of waiting out the timeout (took \(run.seconds)s)")

        let observed = (try? String(contentsOf: box.workspace.appendingPathComponent("obs.txt"), encoding: .utf8)) ?? ""
        precondition(observed.contains("ssh=\(expectedChildSSH())"), "the child saw the headless marker: \(observed)")
        precondition(observed.contains("open=\(box.shim.path)/open"), "open resolves to the no-op shim, not /usr/bin/open: \(observed)")

        // 로그인을 기다리던 자식은 남지 않는다.
        let pidLine = observed.split(separator: "\n").first { $0.hasPrefix("pid=") } ?? ""
        let pid = Int32(pidLine.dropFirst(4)) ?? 0
        precondition(pid > 0, "the fake recorded its pid")
        var alive = true
        for _ in 0..<60 {
            if kill(pid, 0) != 0 { alive = false; break }
            Thread.sleep(forTimeInterval: 0.1)
        }
        precondition(!alive, "the child waiting for a login is terminated")

        // 가짜 open 은 아무 일도 하지 않고 성공한다.
        let shimOpen = box.shim.appendingPathComponent("open").path
        precondition(FileManager.default.isExecutableFile(atPath: shimOpen))
        let check = Process()
        check.executableURL = URL(fileURLWithPath: shimOpen)
        check.arguments = ["https://accounts.google.com/"]
        try! check.run()
        check.waitUntilExit()
        precondition(check.terminationStatus == 0)
    }

    static func testProbeStillReadsUsage() {
        let script = """
        #!/bin/sh
        echo "note: something on stderr" >&2
        printf '%s' '{"num_turns":0,"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.5}]}]}}}'
        """
        let box = makeSandbox("usage", script: script)
        defer { try? FileManager.default.removeItem(at: box.root) }
        let run = runProbe(executable: box.executable, workspace: box.workspace, shim: box.shim, timeout: 30)
        guard case .ready(let groups)? = run.outcome else {
            preconditionFailure("a normal usage answer still parses, got \(String(describing: run.outcome))")
        }
        precondition(groups.first?.weekly?.remaining == 0.5)
    }

    static func testProbePlainFailureStaysFailed() {
        let box = makeSandbox("fail", script: "#!/bin/sh\necho 'boom' >&2\nexit 3\n")
        defer { try? FileManager.default.removeItem(at: box.root) }
        let run = runProbe(executable: box.executable, workspace: box.workspace, shim: box.shim, timeout: 30)
        precondition(run.outcome == .failed, "a failure without a login prompt keeps the old outcome, got \(String(describing: run.outcome))")

        // 로그인 실패를 표준 출력의 JSON 으로만 알리고 끝난 경우도 로그인 요청으로 본다.
        let quiet = makeSandbox("json", script: "#!/bin/sh\nprintf '%s' '{\"status\":\"ERROR\",\"error\":\"authentication failed or timed out\"}'\nexit 1\n")
        defer { try? FileManager.default.removeItem(at: quiet.root) }
        let quietRun = runProbe(executable: quiet.executable, workspace: quiet.workspace, shim: quiet.shim, timeout: 30)
        precondition(quietRun.outcome == .authRequired, "an auth error on stdout counts too, got \(String(describing: quietRun.outcome))")
    }

    static func pidAlive(_ pid: Int32, within seconds: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if kill(pid, 0) != 0 { return false }
            Thread.sleep(forTimeInterval: 0.1)
        }
        return kill(pid, 0) == 0
    }

    static func testProbeKillsChildThatIgnoresSigterm() {
        // 로그인 대기 중인 agy는 SIGTERM을 무시하는 상태가 있다. 유예 뒤 SIGKILL까지 가야 프로세스가 남지 않는다.
        let script = """
        #!/bin/sh
        trap '' TERM
        echo "$$" > pid.txt
        echo "Waiting for authentication (timeout 60s)..." >&2
        exec sleep 60
        """
        let box = makeSandbox("stubborn", script: script)
        defer { try? FileManager.default.removeItem(at: box.root) }
        let run = runProbe(executable: box.executable, workspace: box.workspace, shim: box.shim, timeout: 30)
        precondition(run.outcome == .authRequired, "got \(String(describing: run.outcome))")
        precondition(run.seconds < agyKillGrace, "the result does not wait for the kill (took \(run.seconds)s)")
        let pid = Int32(((try? String(contentsOf: box.workspace.appendingPathComponent("pid.txt"), encoding: .utf8)) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
        precondition(pid > 0, "the fake recorded its pid")
        precondition(!pidAlive(pid, within: agyKillGrace + 5), "a child that ignores SIGTERM is killed after the grace period")
    }

    static func testOpenShimFailureStillGuards() {
        // 빈 open을 만들 수 없는 자리(부모가 폴더가 아니라 파일)면 nil이고, 프로브는 SSH 표지와 안내문 감지만으로 돈다.
        let root = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("agy-auth-guard-noshim-\(UUID().uuidString)", isDirectory: true)
        try! FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let blocker = root.appendingPathComponent("not-a-directory")
        try! "x".write(to: blocker, atomically: true, encoding: .utf8)
        precondition(agyPrepareOpenShim(at: blocker.appendingPathComponent("bin", isDirectory: true)) == nil,
                     "a shim that cannot be written is reported as missing")

        let script = """
        #!/bin/sh
        echo "ssh=${SSH_CONNECTION:-unset}" > obs.txt
        echo "Authentication required. Please visit the URL to log in:" >&2
        exec sleep 60
        """
        let box = makeSandbox("noshim", script: script)
        defer { try? FileManager.default.removeItem(at: box.root) }
        let done = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var outcome: AgyFetchOutcome?
        runAgyUsageProbe(executable: box.executable, workspace: box.workspace, shimDirectory: nil, timeout: 30) { result in
            lock.lock(); outcome = result; lock.unlock()
            done.signal()
        }
        _ = done.wait(timeout: .now() + 20)
        lock.lock(); let got = outcome; lock.unlock()
        precondition(got == .authRequired, "without the shim the prompt is still caught, got \(String(describing: got))")
        let observed = (try? String(contentsOf: box.workspace.appendingPathComponent("obs.txt"), encoding: .utf8)) ?? ""
        precondition(observed.contains("ssh=\(expectedChildSSH())"), "the headless marker does not depend on the shim: \(observed)")
    }

    static func testPromptBeyondScanLimitIsAPlainFailure() {
        // 안내문 판정은 stderr 앞 16KiB만 본다(무한정 모으지 않는다). 그 뒤에 나온 안내문은 로그인 요청으로 세지 않고
        // 시간 제한으로 끝나 평범한 실패가 된다. 이때도 SSH 표지와 빈 open은 그대로라 탭은 열리지 않는다.
        let script = """
        #!/bin/sh
        i=0
        while [ $i -lt 300 ]; do
          echo "noise line that says nothing about signing in, padded to be reasonably long 0123456789" >&2
          i=$((i+1))
        done
        echo "Waiting for authentication (timeout 60s)..." >&2
        exec sleep 60
        """
        let box = makeSandbox("late", script: script)
        defer { try? FileManager.default.removeItem(at: box.root) }
        let run = runProbe(executable: box.executable, workspace: box.workspace, shim: box.shim, timeout: 2)
        precondition(run.outcome == .failed, "a prompt past the scan limit is a plain failure, got \(String(describing: run.outcome))")
        precondition(run.seconds >= 2 && run.seconds < 2 + agyKillGrace + 4, "it ends at the watchdog (took \(run.seconds)s)")
    }

    static func testTrackerAndStatusShowLogin() {
        let now = Date(timeIntervalSince1970: 2_000_000)
        let gemini = AgyQuotaGroup(name: "Gemini Models", weekly: AgyQuotaBucket(remaining: 0.9, resetAt: nil), fiveHour: nil)
        var tracker = CliLocalTracker()
        tracker.recordAgy(.ready([gemini]), now: now.addingTimeInterval(-600))
        tracker.recordAgy(.authRequired, now: now)
        precondition(tracker.agyOutcome == .authRequired, "a login prompt replaces the last good value (a plain failure keeps it)")

        let status = cliAgyStatus(outcome: .authRequired, activity: CliActivity(),
                                  lastOkAt: now.addingTimeInterval(-600), fetchFailed: true)
        precondition(status.installed && status.auth == .login && status.groups.isEmpty)
        let cell = CliFleetTable.agyCell(status, now: now)
        precondition(cell.word == L10n.cliLoginNeeded, "the fleet table says login needed, got \(String(describing: cell.word))")
    }
}
