import Foundation

// 워커 원격 화면 버튼(RemoteScreens.swift). 설정 해석과 안전 규칙(vnc·Tailscale 대역·비밀번호 없음), 동작 목록을 고정한다.
@main
struct RemoteScreensTests {
    static func parse(_ text: String) -> [RemoteScreen] { RemoteScreens.parse(Data(text.utf8)) }

    static func main() {
        L10n.language = .ko

        // 1. 정상 항목 — 순서대로, 계정·포트 보존.
        let ok = parse("""
        {"screens":[
          {"name":"worker1","url":"vnc://alpha@100.64.0.10"},
          {"name":"worker2","url":"vnc://beta@100.64.0.11:5900"},
          {"name":"  worker3  ","url":"vnc://100.64.0.12/"}
        ]}
        """)
        precondition(ok.map(\.name) == ["worker1", "worker2", "worker3"], "\(ok.map(\.name))")
        precondition(ok[0].url.absoluteString == "vnc://alpha@100.64.0.10", ok[0].url.absoluteString)
        precondition(ok[1].url.absoluteString == "vnc://beta@100.64.0.11:5900", ok[1].url.absoluteString)
        precondition(ok[2].url.absoluteString == "vnc://100.64.0.12", ok[2].url.absoluteString)

        // 2. 거부 — 비밀번호 포함, 다른 프로토콜, LAN·공인 주소, 호스트 이름, 대역 밖, 경로·쿼리, 이상한 계정.
        let rejected = parse("""
        {"screens":[
          {"name":"pw","url":"vnc://alpha:secret@100.64.0.10"},
          {"name":"http","url":"http://100.64.0.10"},
          {"name":"ssh","url":"ssh://alpha@100.64.0.10"},
          {"name":"lan","url":"vnc://alpha@192.168.1.20"},
          {"name":"public","url":"vnc://8.8.8.8"},
          {"name":"dns","url":"vnc://worker1.local"},
          {"name":"below","url":"vnc://100.63.255.255"},
          {"name":"above","url":"vnc://100.128.0.1"},
          {"name":"lead0","url":"vnc://100.064.0.10"},
          {"name":"path","url":"vnc://100.64.0.10/x"},
          {"name":"query","url":"vnc://100.64.0.10?a=1"},
          {"name":"user","url":"vnc://a%20b@100.64.0.10"},
          {"name":"","url":"vnc://100.64.0.10"},
          {"url":"vnc://100.64.0.10"},
          {"name":"nourl"}
        ]}
        """)
        precondition(rejected.isEmpty, "unsafe entries must be dropped: \(rejected)")

        // 3. 대역 경계.
        precondition(RemoteScreens.isTailscaleIPv4("100.64.0.0"))
        precondition(RemoteScreens.isTailscaleIPv4("100.127.255.255"))
        precondition(!RemoteScreens.isTailscaleIPv4("100.64.0"))
        precondition(!RemoteScreens.isTailscaleIPv4("100.64.0.256"))

        // 4. 깨진 파일·없는 파일은 버튼을 숨긴다.
        precondition(parse("{").isEmpty)
        precondition(parse("{\"screens\": 3}").isEmpty)
        precondition(RemoteScreens.load(path: NSTemporaryDirectory() + "missing-\(UUID().uuidString).json").isEmpty)

        // 5. 개수 상한과 이름 자르기.
        let many = (0..<12).map { "{\"name\":\"m\($0)-abcdefghijklmnopqrstuvwxyz\",\"url\":\"vnc://100.64.0.\($0 + 1)\"}" }.joined(separator: ",")
        let capped = parse("{\"screens\":[\(many)]}")
        precondition(capped.count == RemoteScreens.maxScreens)
        precondition(capped[0].name.count == RemoteScreens.maxNameLength && capped[0].name.hasSuffix("…"), capped[0].name)

        runActionChecks(ok)
        runSizeCapChecks()
        print("RemoteScreensTests OK")
    }

    // 6. 동작 목록 — 비면 없음, 있으면 '전체 열기' 한 줄(머신 수와 무관). 누르면 주소를 순서대로 넘긴다.
    static func runActionChecks(_ ok: [RemoteScreen]) {
        precondition(remoteScreenActions([]) { _ in }.isEmpty)
        var opened: [[URL]] = []
        let actions = remoteScreenActions(ok) { opened.append($0) }
        precondition(actions.map(\.id) == ["remote-all"], "one row only: \(actions.map(\.id))")
        precondition(actions[0].group == .app && actions[0].closesMenu)
        precondition(actions[0].title == "원격 화면 전체 열기" && actions[0].detail == "워커 3대 화면 공유", actions[0].detail)
        _ = actions[0].run()
        precondition(opened == [ok.map(\.url)], "\(opened)")
        let eight = (0..<8).map { RemoteScreen(name: "m\($0)", url: URL(string: "vnc://100.64.0.\($0 + 1)")!) }
        precondition(remoteScreenActions(eight) { _ in }.count == 1, "row count must not grow with machines")
    }

    // 7. 64 KiB를 넘는 파일은 읽지 않는다(버튼 숨김).
    static func runSizeCapChecks() {
        let pad = String(repeating: " ", count: RemoteScreens.maxFileBytes)
        let big = "{\"screens\":[{\"name\":\"a\",\"url\":\"vnc://100.64.0.1\"}]}" + pad
        precondition(parse(big).isEmpty, "oversized data is ignored")
        let path = NSTemporaryDirectory() + "remote-screens-big-\(UUID().uuidString).json"
        FileManager.default.createFile(atPath: path, contents: Data(big.utf8))
        defer { try? FileManager.default.removeItem(atPath: path) }
        precondition(RemoteScreens.load(path: path).isEmpty, "oversized file is ignored")
        let smallPath = NSTemporaryDirectory() + "remote-screens-ok-\(UUID().uuidString).json"
        FileManager.default.createFile(atPath: smallPath, contents: Data("{\"screens\":[{\"name\":\"a\",\"url\":\"vnc://100.64.0.1\"}]}".utf8))
        defer { try? FileManager.default.removeItem(atPath: smallPath) }
        precondition(RemoteScreens.load(path: smallPath).count == 1, "normal file loads")
    }
}
