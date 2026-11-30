import Foundation

// 워커 맥 원격 화면(화면 공유) 버튼. 주소는 공개 저장소에 박지 않고
// ~/.config/cc-menubar/remote-screens.json에서 읽는다:
//   {"screens":[{"name":"studio2","url":"vnc://imac@100.75.151.101"}]}
// 비밀번호는 넣지 않는다(화면 공유 앱이 키체인에 저장한 값을 쓴다). 비밀번호가 든 주소는 항목째 버린다.
// 열 수 있는 주소는 vnc:// 이면서 호스트가 Tailscale 대역(100.64.0.0/10) IPv4인 것뿐이다.
// 같은 와이파이 주소·호스트 이름은 받지 않는다(관제 표면은 Tailscale로만 연다).
// 파일이 없거나 깨졌거나 맞는 항목이 없으면 버튼을 숨긴다.

struct RemoteScreen: Equatable {
    let name: String
    let url: URL
}

enum RemoteScreens {
    static let maxScreens = 8
    static let maxNameLength = 20

    static func defaultPath(home: String = NSHomeDirectory()) -> String {
        (home as NSString).appendingPathComponent(".config/cc-menubar/remote-screens.json")
    }

    static func load(path: String = defaultPath()) -> [RemoteScreen] {
        guard let data = FileManager.default.contents(atPath: path) else { return [] }
        return parse(data)
    }

    static func parse(_ data: Data) -> [RemoteScreen] {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let items = root["screens"] as? [Any] else { return [] }
        return Array(items.compactMap(screen).prefix(maxScreens))
    }

    /// 100.64.0.0/10 안의 점 네 개짜리 IPv4만 참이다. 앞자리 0 붙은 표기(010)는 거부한다.
    static func isTailscaleIPv4(_ host: String) -> Bool {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        var octets: [Int] = []
        for part in parts {
            guard !part.isEmpty, part.count <= 3, part.allSatisfy({ $0.isASCII && $0.isNumber }),
                  !(part.count > 1 && part.first == "0"),
                  let value = Int(part), value <= 255 else { return false }
            octets.append(value)
        }
        return octets[0] == 100 && (64...127).contains(octets[1])
    }

    private static func validUser(_ user: String) -> Bool {
        !user.isEmpty && user.count <= 32
            && user.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || "._-".unicodeScalars.contains($0) }
    }

    private static func screen(_ raw: Any) -> RemoteScreen? {
        guard let row = raw as? [String: Any],
              let rawName = row["name"] as? String,
              let rawURL = row["url"] as? String else { return nil }
        let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty,
              let components = URLComponents(string: rawURL.trimmingCharacters(in: .whitespacesAndNewlines)),
              components.scheme?.lowercased() == "vnc",
              components.password == nil,
              components.path.isEmpty || components.path == "/",
              components.query == nil, components.fragment == nil,
              let host = components.host, isTailscaleIPv4(host) else { return nil }
        if let user = components.user, !validUser(user) { return nil }
        if let port = components.port, !(1...65535).contains(port) { return nil }
        var clean = URLComponents()
        clean.scheme = "vnc"
        clean.user = components.user
        clean.host = host
        clean.port = components.port
        guard let url = clean.url else { return nil }
        let shown = name.count > maxNameLength ? String(name.prefix(maxNameLength - 1)) + "…" : name
        return RemoteScreen(name: shown, url: url)
    }
}

/// 하단 동작 목록(앱 묶음)에 넣을 원격 화면 항목. 화면이 있으면 '전체 열기' 하나와 머신별 항목을 낸다.
/// open은 호스트가 NSWorkspace.shared.open과 메뉴 닫기를 묶어 넘긴다.
func remoteScreenActions(_ screens: [RemoteScreen], open: @escaping ([URL]) -> Void) -> [DashboardAction] {
    guard !screens.isEmpty else { return [] }
    var actions = [
        DashboardAction(id: "remote-all", group: .app, title: L10n.remoteScreensAll, detail: L10n.remoteScreensAllDetail(screens.count)) {
            open(screens.map(\.url))
            return nil
        },
    ]
    actions += screens.enumerated().map { index, screen in
        DashboardAction(id: "remote-\(index)", group: .app, title: L10n.remoteScreen(screen.name), detail: L10n.remoteScreenDetail) {
            open([screen.url])
            return nil
        }
    }
    return actions
}
