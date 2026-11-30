import Foundation

// 워커 맥 원격 화면(화면 공유) 버튼. 주소는 공개 저장소에 박지 않고
// ~/.config/cc-menubar/remote-screens.json에서 읽는다:
//   {"screens":[{"name":"worker1","url":"vnc://alpha@100.64.0.10"}]}
// 비밀번호는 넣지 않는다(화면 공유 앱이 키체인에 저장한 값을 쓴다). 비밀번호가 든 주소는 항목째 버린다.
// 주소 형식은 vnc:// 이면서 호스트가 Tailscale 대역(100.64.0.0/10) IPv4인 것만 받는다(같은 와이파이 주소·호스트 이름 거부).
// 이 검사는 주소 형식 제한이다. 실제로 Tailscale 경로로 나가는지는 보지 않는다(워커 방화벽이 대역 밖을 막는다).
// 동작 목록에는 '원격 화면 전체 열기' 한 줄만 더한다. 머신별 줄은 작은 패널에서 목록이 넘쳐 기존 동작을 가린다.
// 파일이 없거나 깨졌거나 64 KiB를 넘거나 맞는 항목이 없으면 버튼을 숨긴다.

struct RemoteScreen: Equatable {
    let name: String
    let url: URL
}

enum RemoteScreens {
    static let maxScreens = 8
    static let maxNameLength = 20
    static let maxFileBytes = 64 * 1024

    static func defaultPath(home: String = NSHomeDirectory()) -> String {
        (home as NSString).appendingPathComponent(".config/cc-menubar/remote-screens.json")
    }

    static func load(path: String = defaultPath()) -> [RemoteScreen] {
        // 비차단으로 열고 같은 디스크립터로 일반 파일인지 본다(FIFO·장치 파일이면 배경 읽기가 멈추지 않게 바로 버린다).
        let fd = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { return [] }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { return [] }
        // 상한보다 1바이트 더 읽어 넘침을 가린다. 큰 파일을 통째로 읽지 않는다.
        guard let data = try? handle.read(upToCount: maxFileBytes + 1), data.count <= maxFileBytes else { return [] }
        return parse(data)
    }

    static func parse(_ data: Data) -> [RemoteScreen] {
        guard data.count <= maxFileBytes,
              let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let items = root["screens"] as? [Any] else { return [] }
        var screens: [RemoteScreen] = []
        for item in items {
            guard let parsed = screen(item) else { continue }
            screens.append(parsed)
            if screens.count == maxScreens { break }
        }
        return screens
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
        // 포트를 적었으면 1...65535로 읽혀야 한다. 넘치는 숫자는 Foundation이 port=nil로 돌려줘 기본 포트로 새므로 따로 막는다.
        if components.rangeOfPort != nil {
            guard let port = components.port, (1...65535).contains(port) else { return nil }
        }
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

/// 하단 동작 목록(앱 묶음)에 넣을 원격 화면 항목. 화면이 있으면 '전체 열기' 한 줄만 낸다.
/// open은 호스트가 NSWorkspace.shared.open과 메뉴 닫기를 묶어 넘긴다.
func remoteScreenActions(_ screens: [RemoteScreen], open: @escaping ([URL]) -> Void) -> [DashboardAction] {
    guard !screens.isEmpty else { return [] }
    return [
        DashboardAction(id: "remote-all", group: .app, title: L10n.remoteScreensAll, detail: L10n.remoteScreensAllDetail(screens.count)) {
            open(screens.map(\.url))
            return nil
        },
    ]
}
