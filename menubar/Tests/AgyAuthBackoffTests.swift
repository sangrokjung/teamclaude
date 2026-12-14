// menubar/Tests/AgyAuthBackoffTests.swift
import Cocoa

// agy가 로그인 화면을 요청할 때 실제 로더(AppDelegate.loadAgyUsageInBackground)가 하는 일을 처음부터 끝까지 본다.
//  1) 첫 요청: 마지막 값을 그대로 두고 2분 뒤 다시 확인(인터넷이 잠깐 끊긴 것일 수 있다).
//  2) 대기 중인 무인 폴링은 agy를 부르지 않는다.
//  3) 이어진 요청: '로그인 필요'로 알리고 10분 대기.
//  4) 대기 중에 사람이 새로 고침을 누르면 기다리지 않고 다시 확인하고, 성공하면 대기와 횟수가 풀린다.
// agy 자리에 가짜 실행 파일(CC_MENUBAR_AGY_BIN)을 두고 호출 횟수를 센다.
// main.swift의 선언부를 함께 컴파일해야 하므로 짝인 test_agy_auth_backoff.py가 빌드·실행한다.
@main
struct AgyAuthBackoffTests {
    static var fakeDir = ""

    static func setMode(_ mode: String) {
        try! mode.write(toFile: fakeDir + "/mode", atomically: true, encoding: .utf8)
    }

    static func calls() -> Int {
        let text = (try? String(contentsOfFile: fakeDir + "/calls", encoding: .utf8)) ?? ""
        return text.split(separator: "\n").count
    }

    static func spin(_ seconds: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    static func wait(_ what: String, _ delegate: AppDelegate, until done: (AppDelegate) -> Bool) {
        let deadline = Date().addingTimeInterval(60)
        while !done(delegate) && Date() < deadline { spin(0.05) }
        precondition(done(delegate), "\(what): 끝나지 않았다 (streak \(delegate.agyAuthStreak), card \(delegate.currentAgyCard))")
    }

    static func localAgyWord(_ delegate: AppDelegate) -> String? {
        let now = Date()
        return CliFleetTable.localRow(delegate.cliTracker.state(host: "this-mac", now: now), now: now).agy.word
    }

    static func main() {
        guard let dir = ProcessInfo.processInfo.environment["AGY_FAKE_DIR"] else { preconditionFailure("AGY_FAKE_DIR") }
        fakeDir = dir
        L10n.language = .ko
        _ = NSApplication.shared
        let delegate = AppDelegate()

        // 0) 정상 응답으로 값을 하나 받아 둔다.
        setMode("gemini")
        delegate.loadAgyUsageInBackground(force: true)
        wait("first read", delegate) { $0.currentAgyCard.groups.count == 1 }
        precondition(delegate.agyAuthStreak == 0 && delegate.agyAuthBlockedUntil == nil)
        delegate.refreshAgyOnUserRequest()
        spin(0.5)
        precondition(calls() == 1, "대기 중이 아니면 새로 고침이 agy를 따로 부르지 않는다(60초 폴링에 맡긴다), calls \(calls())")

        // 1) 첫 로그인 요청: 값 유지, 2분 대기.
        setMode("login")
        var before = Date()
        delegate.loadAgyUsageInBackground(force: true)
        wait("first prompt", delegate) { $0.agyAuthStreak == 1 }
        precondition(calls() == 2)
        precondition(delegate.currentAgyCard.groups.count == 1, "첫 요청은 마지막 값을 지우지 않는다: \(delegate.currentAgyCard)")
        precondition(delegate.currentAgyCard.message != L10n.agyNeedsLogin)
        precondition(localAgyWord(delegate) != L10n.cliLoginNeeded, "첫 요청은 플릿 표에 로그인 필요를 올리지 않는다")
        guard let firstBlock = delegate.agyAuthBlockedUntil else { preconditionFailure("첫 요청 뒤 대기가 걸려야 한다") }
        precondition(firstBlock >= before.addingTimeInterval(119) && firstBlock <= Date().addingTimeInterval(121),
                     "첫 대기는 2분: \(firstBlock.timeIntervalSince(before))")

        // 2) 대기 중인 무인 폴링은 agy를 부르지 않는다(60초 간격 조건은 지난 것으로 둔다).
        delegate.lastAgyFetchedAt = Date().addingTimeInterval(-300)
        delegate.loadAgyUsageInBackground()
        spin(0.5)
        precondition(calls() == 2, "로그인 대기 중에는 무인 폴링이 agy를 부르지 않는다, calls \(calls())")
        precondition(delegate.agyAuthStreak == 1)

        // 3) 이어진 요청(사람이 새로 고침): 로그인 필요 표시, 10분 대기.
        before = Date()
        delegate.refreshAgyOnUserRequest()
        wait("second prompt", delegate) { $0.agyAuthStreak == 2 }
        precondition(calls() == 3, "대기 중의 새로 고침은 바로 다시 확인한다, calls \(calls())")
        precondition(delegate.currentAgyCard.message == L10n.agyNeedsLogin && delegate.currentAgyCard.groups.isEmpty,
                     "이어진 요청은 로그인 필요로 알린다: \(delegate.currentAgyCard)")
        precondition(localAgyWord(delegate) == L10n.cliLoginNeeded, "플릿 표: \(String(describing: localAgyWord(delegate)))")
        guard let secondBlock = delegate.agyAuthBlockedUntil else { preconditionFailure("이어진 요청 뒤 대기가 걸려야 한다") }
        precondition(secondBlock >= before.addingTimeInterval(599) && secondBlock <= Date().addingTimeInterval(601),
                     "둘째 대기는 10분: \(secondBlock.timeIntervalSince(before))")

        // 4) 10분 대기 중에 로그인이 돌아왔다. 새로 고침 한 번으로 값이 돌아오고 대기·횟수가 풀린다.
        setMode("gemini")
        delegate.refreshAgyOnUserRequest()
        wait("recovery", delegate) { $0.currentAgyCard.groups.count == 1 }
        precondition(calls() == 4)
        precondition(delegate.agyAuthStreak == 0 && delegate.agyAuthBlockedUntil == nil, "성공하면 대기와 횟수가 풀린다")
        precondition(localAgyWord(delegate) != L10n.cliLoginNeeded)

        // 5) 풀린 뒤의 로그인 요청은 다시 첫 번째로 센다.
        setMode("login")
        delegate.loadAgyUsageInBackground(force: true)
        wait("prompt after recovery", delegate) { $0.agyAuthStreak == 1 }
        precondition(delegate.currentAgyCard.groups.count == 1, "풀린 뒤 첫 요청도 값을 유지한다")

        print("AgyAuthBackoffTests OK")
    }
}
