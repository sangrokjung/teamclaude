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

        // 6. 동작 목록 — 비면 없음, 있으면 전체 열기 + 머신별. 누르면 해당 주소만 넘긴다.
        precondition(remoteScreenActions([]) { _ in }.isEmpty)
        var opened: [[URL]] = []
        let actions = remoteScreenActions(Array(ok.prefix(2))) { opened.append($0) }
        precondition(actions.map(\.id) == ["remote-all", "remote-0", "remote-1"], "\(actions.map(\.id))")
        precondition(actions.allSatisfy { $0.group == .app && $0.closesMenu })
        precondition(actions[0].title == "원격 화면 전체 열기" && actions[0].detail == "워커 2대 화면 공유", actions[0].detail)
        precondition(actions[2].title == "원격 화면 · worker2")
        _ = actions[0].run()
        _ = actions[2].run()
        precondition(opened.count == 2 && opened[0].count == 2 && opened[1] == [ok[1].url])

        print("RemoteScreensTests OK")
    }
}
