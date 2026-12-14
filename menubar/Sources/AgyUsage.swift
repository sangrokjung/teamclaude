import Foundation

// agy(Antigravity CLI) 할당량. 인쇄 모드 `/usage`만 읽는다.
// 이 명령은 모델 턴을 시작하지 않는다. 응답 원문과 계정 식별자는 로그에 남기지 않는다.

let agyUsageFetchInterval: TimeInterval = 60
// 호출은 보통 5~7초. 호스트가 포화되면 더 걸리므로 폴링 주기보다 짧게, 넉넉히 잡는다.
let agyFetchTimeout: TimeInterval = 40
let agyKillGrace: TimeInterval = 3
/// 로그인 안내를 찾을 때 보는 출력 앞부분의 크기.
let agyLoginScanLimit = 16 * 1024

struct AgyQuotaBucket: Equatable {
    var remaining: Double
    var resetAt: Date?
}

struct AgyQuotaGroup: Equatable {
    var name: String
    var weekly: AgyQuotaBucket?
    var fiveHour: AgyQuotaBucket?
}

struct AgyCardModel: Equatable {
    var message: String?
    var groups: [AgyQuotaGroup]
    /// 도구가 없을 때의 공통 안내(R1).
    var notice: ToolNotice? = nil
}

enum AgyFetchOutcome: Equatable {
    case missing
    case ready([AgyQuotaGroup])
    case failed
    /// agy가 로그인 화면을 요청했다(토큰이 없거나, 네트워크가 끊겨 토큰 확인에 실패했다).
    /// 사람이 `agy login`을 하거나 네트워크가 돌아올 때까지 다시 불러도 같은 결과라서 폴링을 늦춘다.
    case authRequired
}

// MARK: 무인 호출이 브라우저를 열지 못하게 한다
//
// agy 인쇄 모드는 조용한 인증에 실패하면 `open <구글 로그인 주소>`로 브라우저 탭을 열고 60초를 기다린다
// (2026-12-14 실측, agy 1.5.30). 60초 폴링이 그 상태에 들어가면 호출마다 탭이 하나씩 쌓인다.
// 2026-12-12 밤 사무실 인터넷이 끊긴 한 시간 남짓 동안 머신마다 40~60개가 열렸다.
// 막는 장치는 셋이다.
//  1. 자식 환경에 SSH 표지를 넣는다. agy는 SSH 세션이면 주소만 출력하고 브라우저를 열지 않는다.
//  2. PATH 맨 앞에 아무 일도 하지 않는 `open`을 둔다(1이 통하지 않는 판본 대비. agy는 PATH로 open을 찾는다).
//  3. 로그인 안내가 출력되면 자식을 바로 끝내고 `.authRequired`로 알린다. 호출부는 다음 확인을 늦춘다.

/// agy가 헤드리스로 판단하는 SSH_CONNECTION 값. 실제 접속 정보가 아니라 표지다.
let agyHeadlessMarker = "127.0.0.1 1 127.0.0.1 22"

/// 로그인 요청으로 보는 출력 조각(agy 1.5.30의 stderr 안내와 stdout JSON 오류).
let agyLoginPromptMarkers = [
    "Authentication required",
    "Waiting for authentication",
    "authentication failed or timed out",
    "accounts.google.com/o/oauth2",
]

func agyOutputAsksForLogin(_ text: String) -> Bool {
    agyLoginPromptMarkers.contains { text.contains($0) }
}

/// 자식 프로세스 환경. base는 그대로 두고 SSH 표지와 가짜 open 경로만 더한다.
func agyChildEnvironment(base: [String: String], shimDirectory: String?) -> [String: String] {
    var environment = base
    if (environment["SSH_CONNECTION"] ?? "").isEmpty {
        environment["SSH_CONNECTION"] = agyHeadlessMarker
    }
    if let shimDirectory, !shimDirectory.isEmpty {
        let path = environment["PATH"].flatMap { $0.isEmpty ? nil : $0 } ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        environment["PATH"] = "\(shimDirectory):\(path)"
    }
    return environment
}

/// 아무 일도 하지 않는 `open`을 그 폴더에 둔다. 만들지 못하면 nil(1·3번 장치만으로 돈다).
func agyPrepareOpenShim(at directory: URL) -> String? {
    let script = "#!/bin/sh\n# cc-menubar: agy 사용량 조회가 브라우저를 열지 못하게 하는 빈 open.\nexit 0\n"
    let file = directory.appendingPathComponent("open")
    do {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        if (try? String(contentsOf: file, encoding: .utf8)) != script {
            try script.write(to: file, atomically: true, encoding: .utf8)
        }
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path)
    } catch {
        return nil
    }
    return FileManager.default.isExecutableFile(atPath: file.path) ? directory.path : nil
}

/// 작업 폴더(cc-menubar-agy)는 비워 둬야 하므로 옆 폴더에 둔다.
func agyOpenShimDirectoryURL() -> URL {
    URL(fileURLWithPath: NSHomeDirectory())
        .appendingPathComponent(".claude/cache/cc-menubar-agy-bin", isDirectory: true)
}

/// 로그인 요청이 이어질 때 다음 확인까지의 간격(2분 → 10분 → 30분 → 1시간, 그 뒤로는 1시간).
/// 인터넷이 끊겨도 같은 요청이 나오므로 상한을 길게 잡으면 복구 뒤에도 '로그인 필요'가 오래 남는다.
/// 위 1·2번 장치가 모두 통하지 않는 판본이 나와도 탭은 1분에 하나가 아니라 한 시간에 하나다.
func agyAuthRetryDelay(consecutive: Int) -> TimeInterval {
    let steps: [TimeInterval] = [120, 600, 1800, 3600]
    return steps[min(max(consecutive, 1), steps.count) - 1]
}

/// '로그인 필요'로 알릴 만큼 이어졌는가. 한 번은 인터넷이 잠깐 끊긴 것일 수 있어 마지막 값을 그대로 두고,
/// 2분 뒤에도 같으면 그때부터 알린다.
func agyAuthShowsLogin(consecutive: Int) -> Bool {
    consecutive >= 2
}

/// 로그인 요청 뒤의 대기 중인가. 사람이 직접 새로 고침(force)하면 기다리지 않는다.
func agyFetchBlocked(now: Date, blockedUntil: Date?, force: Bool) -> Bool {
    guard !force, let blockedUntil else { return false }
    return now < blockedUntil
}

func agySpec(home: String = NSHomeDirectory()) -> ToolSpec {
    ToolSpec(name: "agy", envKey: "CC_MENUBAR_AGY_BIN", preferred: [
        "\(home)/bin/agy",
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
    ])
}

/// 레인은 한 줄짜리라 안내 카드 대신 같은 문구를 레인 모델에 싣는다(R1).
func agyCardModel(for notice: ToolNotice) -> AgyCardModel {
    AgyCardModel(message: notice.line, groups: [], notice: notice)
}

/// 재정의(CC_MENUBAR_AGY_BIN)가 틀렸으면 다른 후보로 넘어가지 않고 nil(예전 동작 유지).
func agyExecutableURL() -> URL? {
    ToolLocator.shared.resolve(agySpec()).path.map { URL(fileURLWithPath: $0) }
}

func agyFiniteFraction(_ value: Any?) -> Double? {
    let number: Double?
    if let parsed = value as? Double {
        number = parsed
    } else if let parsed = value as? Int {
        number = Double(parsed)
    } else if let parsed = value as? NSNumber {
        number = parsed.doubleValue
    } else {
        number = nil
    }
    guard let number, number.isFinite, number >= 0, number <= 1 else { return nil }
    return number
}

func agyRemainingLabel(_ fraction: Double) -> String? {
    guard let fraction = agyFiniteFraction(fraction) else { return nil }
    let tenth = (fraction * 1000).rounded() / 10
    if abs(tenth - tenth.rounded()) < 0.001 {
        return L10n.remainingPercent("\(Int(tenth.rounded()))")
    }
    let formatted = String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), tenth)
    return L10n.remainingPercent(formatted)
}

func agyDisplayName(_ name: String) -> String {
    let folded = name.lowercased()
    if folded.contains("gemini") { return L10n.agyGeminiModel }
    if folded.contains("claude") || folded.contains("gpt") { return "Claude·GPT" }
    return name
}

func agyResetHint(_ date: Date?, now: Date) -> String? {
    guard let date else { return nil }
    let seconds = date.timeIntervalSince(now)
    if seconds <= 0 { return L10n.resetSoon }
    let minutes = Int(seconds / 60)
    if minutes < 60 { return L10n.afterDuration(L10n.durationMinutes(max(minutes, 1))) }
    let hours = minutes / 60
    if hours < 48 { return L10n.afterDuration(L10n.durationHours(hours)) }
    return L10n.afterDuration(L10n.durationDays(hours / 24))
}

/// 화면에 올릴 레인만 남긴다.
///
/// agy는 Antigravity를 거치므로 응답에 Claude·GPT 버킷도 실려 오지만, 우리 레인은 Gemini 하나다
/// (memory-policy: 타 벤더 모델 선택 금지). 쓰지 않는 쿼터를 띄우면 남은 양을 오독하게 된다.
func agyVisibleGroups(_ groups: [AgyQuotaGroup]) -> [AgyQuotaGroup] {
    return groups.filter { $0.name.lowercased().contains("gemini") }
}

func agyLogLine(_ card: AgyCardModel) -> String {
    if card.groups.isEmpty {
        return card.message ?? L10n.agyChecking
    }
    return card.groups.prefix(2).map { group in
        let weekly = group.weekly.flatMap { agyRemainingLabel($0.remaining) } ?? L10n.agyWeeklyCheck
        let fiveHour = group.fiveHour.flatMap { agyRemainingLabel($0.remaining) } ?? L10n.agyFiveHourCheck
        return "\(agyDisplayName(group.name)) \(weekly) / \(fiveHour)"
    }.joined(separator: " · ")
}

func agyQuotaGroups(from data: Data) -> [AgyQuotaGroup]? {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    if let turns = root["num_turns"] as? Int, turns != 0 { return nil }
    if let turns = root["num_turns"] as? NSNumber, turns.intValue != 0 { return nil }
    guard let command = root["command"] as? [String: Any],
          (command["name"] as? String) == "usage",
          let payload = command["data"] as? [String: Any],
          let rawGroups = payload["groups"] as? [Any] else {
        return nil
    }

    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]

    var groups: [AgyQuotaGroup] = []
    for item in rawGroups {
        guard let row = item as? [String: Any],
              let name = row["name"] as? String,
              !name.isEmpty,
              let buckets = row["buckets"] as? [Any] else {
            return nil
        }
        var weekly: AgyQuotaBucket?
        var fiveHour: AgyQuotaBucket?
        for bucket in buckets {
            guard let bucket = bucket as? [String: Any],
                  let window = bucket["window"] as? String,
                  window == "weekly" || window == "5h" else {
                continue
            }
            guard let remaining = agyFiniteFraction(bucket["remaining_fraction"]) else {
                return nil
            }
            var resetAt: Date?
            if let raw = bucket["reset_time"] as? String {
                resetAt = fractional.date(from: raw) ?? plain.date(from: raw)
            }
            let parsed = AgyQuotaBucket(remaining: remaining, resetAt: resetAt)
            if window == "weekly" {
                weekly = parsed
            } else {
                fiveHour = parsed
            }
        }
        if weekly == nil && fiveHour == nil { return nil }
        groups.append(AgyQuotaGroup(name: name, weekly: weekly, fiveHour: fiveHour))
    }
    return groups.isEmpty ? nil : groups
}

/// agy는 실행 디렉터리를 워크스페이스로 삼는다. 데몬의 cwd는 launchd 기본값인 루트라서 그대로 두면
/// 루트를 워크스페이스로 열고 응답 없이 멈춘다(2026-09-23 실측: 자식이 6시간 20분 생존, SIGTERM 무시,
/// 완료 콜백이 오지 않아 폴링이 통째로 정지). 전용 빈 폴더에서만 실행한다 — agy 레인 규칙도 루트·홈 워크스페이스를 금지한다.
func agyWorkspaceURL() -> URL? {
    let url = URL(fileURLWithPath: NSHomeDirectory())
        .appendingPathComponent(".claude/cache/cc-menubar-agy", isDirectory: true)
    do {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    } catch {
        return nil
    }
    return url
}

func fetchAgyUsage(completion: @escaping (AgyFetchOutcome) -> Void) {
    // 탐색은 로그인 셸 조회(최대 2초)를 띄울 수 있어 호출부(메인 스레드)가 아니라 이 큐 안에서 한다.
    DispatchQueue.global(qos: .utility).async {
        guard let executable = agyExecutableURL() else {
            completion(.missing)
            return
        }
        guard let workspace = agyWorkspaceURL() else {
            // 실행 파일은 있는데 전용 작업 폴더를 못 만든 경우다. "설치 안 됨"과 구분해 알린다.
            print("AGY-WORKSPACE: 전용 작업 폴더를 만들지 못해 호출을 건너뛴다")
            fflush(stdout)
            completion(.failed)
            return
        }
        runAgyUsageProbe(executable: executable, workspace: workspace,
                         shimDirectory: agyPrepareOpenShim(at: agyOpenShimDirectoryURL()),
                         timeout: agyFetchTimeout, completion: completion)
    }
}

/// agy를 한 번 띄워 `/usage`를 읽는다. 실행 파일·작업 폴더·시간 제한을 받아 테스트가 가짜 agy로 같은 경로를 돈다.
func runAgyUsageProbe(executable: URL, workspace: URL, shimDirectory: String?, timeout: TimeInterval,
                      completion: @escaping (AgyFetchOutcome) -> Void) {
    DispatchQueue.global(qos: .utility).async {
        let process = Process()
        process.executableURL = executable
        process.arguments = ["-p", "/usage", "--output-format", "json"]
        process.currentDirectoryURL = workspace
        process.environment = agyChildEnvironment(base: ProcessInfo.processInfo.environment, shimDirectory: shimDirectory)
        let output = Pipe()
        let errorPipe = Pipe()
        process.standardOutput = output
        process.standardError = errorPipe
        process.standardInput = FileHandle.nullDevice

        // 완료는 정확히 한 번 — 타임아웃·정상종료·실행실패가 경쟁해도 호출부의 진행 플래그가 영구히 박히지 않는다.
        let completionLock = NSLock()
        var completed = false
        func finish(_ outcome: AgyFetchOutcome) {
            completionLock.lock()
            let isFirst = !completed
            completed = true
            completionLock.unlock()
            guard isFirst else { return }
            completion(outcome)
        }

        // 자식이 끝나기 전에 읽는다(파이프가 차서 서로 기다리는 교착 방지).
        // stdout 읽기는 이 핸들러 하나뿐이다 — 한 파일 핸들에 reader가 둘이면 마지막 청크가
        // 어느 쪽에 떨어질지 정해져 있지 않아 모아 둔 바이트가 뒤섞인다.
        let stateLock = NSLock()
        var collected = Data()
        var errorText = Data()
        var loginPrompted = false
        var sawEOF = false
        var exitStatus: Int32?
        func stopReading() {
            output.fileHandleForReading.readabilityHandler = nil
            errorPipe.fileHandleForReading.readabilityHandler = nil
        }
        // EOF와 프로세스 종료가 둘 다 와야 판정한다(둘의 순서는 보장되지 않는다).
        func completeIfReady() {
            stateLock.lock()
            let ready = sawEOF && exitStatus != nil
            let status = exitStatus ?? -1
            let data = collected
            let prompted = loginPrompted
            stateLock.unlock()
            guard ready else { return }
            if status == 0, let groups = agyQuotaGroups(from: data) {
                finish(.ready(groups))
                return
            }
            // 로그인 안내를 stderr로 봤거나, 로그인 실패를 stdout JSON으로만 알리고 끝난 경우.
            let asksLogin = prompted || agyOutputAsksForLogin(String(decoding: data.prefix(agyLoginScanLimit), as: UTF8.self))
            finish(asksLogin ? .authRequired : .failed)
        }
        // 로그인 안내가 나오면 60초를 기다리지 않고 바로 끝낸다(SIGTERM을 무시하는 상태가 있어 유예 뒤 SIGKILL).
        func stopForLoginPrompt() {
            let pid = process.processIdentifier
            guard pid > 0, process.isRunning else { return }
            kill(pid, SIGTERM)
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + agyKillGrace) {
                if process.isRunning { kill(pid, SIGKILL) }
            }
        }

        output.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty {
                handle.readabilityHandler = nil
                stateLock.lock()
                sawEOF = true
                stateLock.unlock()
                completeIfReady()
                return
            }
            stateLock.lock()
            collected.append(chunk)
            stateLock.unlock()
        }
        errorPipe.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            stateLock.lock()
            // 안내문은 앞부분에 나온다. 원문은 계정 주소가 섞일 수 있어 로그에 남기지 않고 판정에만 쓴다.
            if errorText.count < agyLoginScanLimit { errorText.append(chunk.prefix(agyLoginScanLimit - errorText.count)) }
            let firstSight = !loginPrompted && agyOutputAsksForLogin(String(decoding: errorText, as: UTF8.self))
            if firstSight { loginPrompted = true }
            stateLock.unlock()
            if firstSight {
                stopForLoginPrompt()
                // 자식이 띄운 보조 프로세스가 파이프를 쥐고 있으면 EOF가 늦게 온다. 판정은 이미 났으므로 바로 알린다.
                finish(.authRequired)
            }
        }

        process.terminationHandler = { finishedProcess in
            stateLock.lock()
            exitStatus = finishedProcess.terminationStatus
            stateLock.unlock()
            completeIfReady()
        }

        do {
            try process.run()
        } catch {
            stopReading()
            finish(.missing)
            return
        }

        // 워치독: SIGTERM으로 죽지 않는 상태가 실재하므로 유예 뒤 SIGKILL까지 간다.
        let pid = process.processIdentifier
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout) {
            guard process.isRunning else { return }
            kill(pid, SIGTERM)
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + agyKillGrace) {
                if process.isRunning { kill(pid, SIGKILL) }
            }
        }
        // 마지막 안전망: 무슨 일이 있어도 이 시각까지는 완료가 돌아간다.
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout + agyKillGrace + 2) {
            stopReading()
            stateLock.lock()
            let prompted = loginPrompted
            stateLock.unlock()
            finish(prompted ? .authRequired : .failed)
        }
    }
}

/// 메뉴바 제목용 짧은 표기 — 우리가 쓰는 레인인 Gemini의 주간 잔량만 보여준다("Agy 99%").
/// 같은 계정의 Claude·GPT 그룹은 규칙상 쓰지 않으므로 제목에 올리지 않는다(대시보드 카드에는 그대로 둔다).
/// Gemini 그룹이나 주간 버킷이 없으면 nil이라 아무것도 그리지 않는다.
func agyTitleSlot(_ card: AgyCardModel) -> String? {
    guard let gemini = card.groups.first(where: { $0.name.lowercased().contains("gemini") }),
          let weekly = gemini.weekly,
          let fraction = agyFiniteFraction(weekly.remaining) else { return nil }
    // 반올림하면 99.5%가 100%로 보인다. 남은 양은 낮춰 말하는 쪽이 안전하다.
    // 범위(0~1)는 agyFiniteFraction이 이미 보장한다.
    return "Agy \(Int(fraction * 100))%"
}
