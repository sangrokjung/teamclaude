import Foundation

// 본체 대시보드(fleet-monitor)에서 읽는 두 값: 도구별 오늘 토큰(GET <base>/api/tokens?range=day의 tools[])과
// 사무실 나스 저장장치 상태(GET <base>/api/nas). 계약은 fleet-monitor 쪽 API_SCHEMA와 같다.
// 주소는 공개 저장소에 박지 않는다. ~/.config/cc-menubar/fleet-monitor.json {"base":"http://<호스트>:<포트>"}
// 또는 env CC_MENUBAR_FLEET_MONITOR_BASE에서 읽고, 둘 다 없으면 이 기능(CLI 탭의 두 섹션)을 숨긴다.
// 응답은 1MiB까지만 받고(받는 중에 끊는다), 5초 안에 끝나지 않으면 실패로 본다. 리다이렉트는 따르지 않는다.

// MARK: - 설정

enum FleetMonitorConfig {
    static let environmentKey = "CC_MENUBAR_FLEET_MONITOR_BASE"
    /// 설정 파일은 이보다 크면 읽지 않는다.
    static let maxFileBytes = 64 * 1024

    static func defaultPath(home: String = NSHomeDirectory()) -> String {
        (home as NSString).appendingPathComponent(".config/cc-menubar/fleet-monitor.json")
    }

    /// http·https + 호스트(+포트)만 받는다. 사용자 정보·경로·쿼리·조각이 있으면 거부한다.
    static func parseBase(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/" else { return nil }
        components.scheme = scheme
        components.path = ""
        return components.url
    }

    static func parse(_ data: Data) -> URL? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let base = root["base"] as? String else { return nil }
        return parseBase(base)
    }

    /// env가 있으면 env만 본다(값이 틀려도 파일로 물러나지 않는다 — 조용히 다른 주소로 가지 않게).
    static func load(path: String = defaultPath(), environment: [String: String] = ProcessInfo.processInfo.environment) -> URL? {
        if let override = environment[environmentKey] { return parseBase(override) }
        if let size = (try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? NSNumber,
           size.intValue > maxFileBytes { return nil }
        guard let data = FileManager.default.contents(atPath: path), data.count <= maxFileBytes else { return nil }
        return parse(data)
    }
}

// MARK: - 모델

enum FleetFetchFailure: String, Error, Equatable {
    /// 연결이 안 됨(주소·망·서버 꺼짐).
    case unreachable
    case timeout
    /// 2xx가 아니거나 리다이렉트.
    case httpStatus
    case tooLarge
    /// JSON이 아니거나 모양이 틀림.
    case corrupt
    /// 응답은 왔지만 필요한 칸이 없음(대시보드가 아직 옛 버전).
    case missingField
}

enum FleetToolKind: String, CaseIterable, Equatable {
    case claude, codex, grok, antigravity

    var displayName: String {
        switch self {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .grok: return "Grok"
        case .antigravity: return "Antigravity"
        }
    }
}

enum FleetToolState: String, Equatable { case ok, unset, error, stale }

struct FleetToolUsage: Equatable {
    var tool: FleetToolKind
    var input: Int
    var output: Int
    var cacheRead: Int
    var cacheCreate: Int
    var reasoning: Int?
    /// input + output + cache_read + cache_create(대시보드가 낸 값 그대로).
    var total: Int
    var calls: Int
    var lastUsed: Date?
    var state: FleetToolState
    var lastOkAt: Date?
}

struct NasSmart: Equatable {
    var available: Bool
    /// 못 읽은 이유(needs_root 등, 종류 이름만).
    var reason: String?
    /// "passed" | "failed" | nil
    var health: String?
    var percentageUsed: Int?
    var availableSpare: Int?
    var mediaErrors: Int?
    var powerOnHours: Int?

    static let unknown = NasSmart(available: false, reason: nil, health: nil, percentageUsed: nil,
                                  availableSpare: nil, mediaErrors: nil, powerOnHours: nil)
}

struct NasPartition: Equatable {
    var mount: String
    var sizeBytes: Int
    var usedBytes: Int
}

/// SSD·하드 한 장. 하드는 partitions가 비고 rotational이 true다.
struct NasDevice: Equatable {
    var name: String
    var model: String
    var sizeBytes: Int?
    var tempC: Double?
    var state: String?
    var rotational: Bool?
    var partitions: [NasPartition]
    var smart: NasSmart
}

enum NasRaidState: String, Equatable { case ok, degraded, rebuilding }

struct NasRaid: Equatable {
    var name: String
    var level: String
    var membersTotal: Int
    var membersUp: Int
    var state: NasRaidState
    var progressPercent: Double?
    var etaMinutes: Double?
    var speedKBs: Int?
}

struct NasVolume: Equatable {
    var mount: String
    var sizeBytes: Int
    var usedBytes: Int
}

struct NasStatus: Equatable {
    /// API가 감싸며 붙인 시각. 수집기 원본 파일에는 없다.
    var generatedAt: Date?
    var collectedAt: Date?
    /// 대시보드가 정한 묵음(수집 시각이 10분보다 오래됨).
    var stale: Bool
    var reachable: Bool
    var error: String?
    var uptimeSeconds: Int?
    var ssd: [NasDevice]
    var disks: [NasDevice]
    var raid: [NasRaid]
    var volumes: [NasVolume]
}

// MARK: - 응답 해석

enum FleetMonitorParse {
    /// 응답 본문 상한. 클라이언트가 받는 중에 이 크기를 넘으면 끊는다.
    static let maxBytes = 1024 * 1024
    static let maxTools = 64
    static let maxListItems = 32
    static let maxCount = 1_000_000_000_000_000
    /// 화면에 오는 글자 칸의 길이 상한(경계에서 자른다 — 긴 값 하나가 그리기를 붙잡지 않게).
    static let maxErrorLength = 80
    static let maxNameLength = 40
    /// 글자 수와 따로 두는 UTF-8 바이트 상한. 결합 문자가 수천 개 붙은 "한 글자"도 그리기 전에 자른다.
    static let maxErrorBytes = 320
    static let maxNameBytes = 160

    /// 글자 수(limit)나 UTF-8 바이트(bytes)를 넘으면 들어가는 앞부분 + "…".
    /// 한 글자가 혼자 바이트 상한을 넘으면 그 글자부터 버린다. 앞에서부터 세다 멈추므로 긴 값 전체를 훑지 않는다.
    static func capped(_ value: String, _ limit: Int, bytes: Int? = nil) -> String {
        let byteLimit = bytes ?? limit * 4
        let ellipsis = "…"
        var out = ""
        var count = 0
        var used = 0
        var index = value.startIndex
        while index < value.endIndex {
            let character = value[index]
            let size = String(character).utf8.count
            if count + 1 > limit || used + size > byteLimit { break }
            out.append(character)
            count += 1
            used += size
            index = value.index(after: index)
        }
        if index == value.endIndex { return out }
        // 말줄임표 자리를 비운다(글자 수·바이트 둘 다).
        while !out.isEmpty, out.count + 1 > limit || out.utf8.count + ellipsis.utf8.count > byteLimit { out.removeLast() }
        return out + ellipsis
    }

    /// 불리언이 아닌, 정수 값을 가진 0 이상 상한 미만의 수.
    static func count(_ value: Any?) -> Int? {
        guard let number = CliStatusCodec.number(value), number >= 0, number < Double(maxCount),
              number.rounded() == number else { return nil }
        return Int(number)
    }

    static func timestamp(_ value: Any?) -> Date? {
        guard let number = CliStatusCodec.number(value), number > 0, number < 10_000_000_000 else { return nil }
        return Date(timeIntervalSince1970: number)
    }

    /// 칸이 없거나 null이면 nil, 있는데 틀리면 .invalid.
    private enum Field<T> { case value(T?), invalid }

    private static func optionalCount(_ row: [String: Any], _ key: String) -> Field<Int> {
        guard let raw = row[key], !(raw is NSNull) else { return .value(nil) }
        guard let value = count(raw) else { return .invalid }
        return .value(value)
    }

    private static func optionalString(_ row: [String: Any], _ key: String, limit: Int = maxNameLength,
                                       bytes: Int = maxNameBytes) -> Field<String> {
        guard let raw = row[key], !(raw is NSNull) else { return .value(nil) }
        guard let value = raw as? String else { return .invalid }
        return .value(capped(value, limit, bytes: bytes))
    }

    /// 비어 있지 않은 필수 이름 칸(잘라서 돌려준다).
    private static func name(_ row: [String: Any], _ key: String) -> String? {
        guard let value = row[key] as? String, !value.isEmpty else { return nil }
        return capped(value, maxNameLength, bytes: maxNameBytes)
    }

    private static func optionalTimestamp(_ row: [String: Any], _ key: String) -> Field<Date> {
        guard let raw = row[key], !(raw is NSNull) else { return .value(nil) }
        guard let value = timestamp(raw) else { return .invalid }
        return .value(value)
    }

    private static func optionalBool(_ row: [String: Any], _ key: String) -> Field<Bool> {
        guard let raw = row[key], !(raw is NSNull) else { return .value(nil) }
        guard let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return .invalid }
        return .value(number.boolValue)
    }

    private static func optionalNumber(_ row: [String: Any], _ key: String, range: ClosedRange<Double>) -> Field<Double> {
        guard let raw = row[key], !(raw is NSNull) else { return .value(nil) }
        guard let value = CliStatusCodec.number(raw), range.contains(value) else { return .invalid }
        return .value(value)
    }

    private static func object(_ data: Data) -> Result<Any, FleetFetchFailure> {
        guard data.count <= maxBytes else { return .failure(.tooLarge) }
        guard let object = try? JSONSerialization.jsonObject(with: data) else { return .failure(.corrupt) }
        return .success(object)
    }

    // MARK: /api/tokens?range=day → tools[]

    /// 네 도구 중 응답에 맞게 든 것만 돌려준다(빠진 도구는 화면이 "값 없음"으로 그린다).
    /// 틀린 원소는 그 도구만 버리고, 모르는 도구 이름과 같은 도구의 두 번째 줄은 무시한다.
    static func tools(_ data: Data) -> Result<[FleetToolUsage], FleetFetchFailure> {
        let root: [String: Any]
        switch object(data) {
        case .failure(let failure): return .failure(failure)
        case .success(let raw):
            guard let dictionary = raw as? [String: Any] else { return .failure(.corrupt) }
            root = dictionary
        }
        guard let toolsRaw = root["tools"], !(toolsRaw is NSNull) else { return .failure(.missingField) }
        guard let items = toolsRaw as? [Any], items.count <= maxTools else { return .failure(.corrupt) }
        var byTool: [FleetToolKind: FleetToolUsage] = [:]
        var seen = Set<String>()
        for item in items {
            guard let row = item as? [String: Any], let name = row["tool"] as? String else { continue }
            guard !seen.contains(name) else { continue }
            seen.insert(name)
            guard let kind = FleetToolKind(rawValue: name), let usage = tool(kind, row) else { continue }
            byTool[kind] = usage
        }
        return .success(FleetToolKind.allCases.compactMap { byTool[$0] })
    }

    private static func tool(_ kind: FleetToolKind, _ row: [String: Any]) -> FleetToolUsage? {
        guard let input = count(row["input"]), let output = count(row["output"]),
              let cacheRead = count(row["cache_read"]), let cacheCreate = count(row["cache_create"]),
              let total = count(row["total"]), let calls = count(row["calls"]),
              let state = (row["state"] as? String).flatMap(FleetToolState.init(rawValue:)),
              case .value(let reasoning) = optionalCount(row, "reasoning"),
              case .value(let lastUsed) = optionalTimestamp(row, "last_ts"),
              case .value(let lastOkAt) = optionalTimestamp(row, "last_ok_at") else { return nil }
        return FleetToolUsage(tool: kind, input: input, output: output, cacheRead: cacheRead, cacheCreate: cacheCreate,
                              reasoning: reasoning, total: total, calls: calls,
                              lastUsed: lastUsed, state: state, lastOkAt: lastOkAt)
    }

    // MARK: /api/nas

    /// schema는 JSON 정수 1만 받는다. 목록 원소가 하나라도 틀리면 전체를 거부한다
    /// (틀린 RAID 줄을 버리면 한쪽 빠진 배열이 정상으로 보일 수 있다). 모르는 키는 무시하고, 값 칸의 null은 "모름"이다.
    /// 필수는 schema·reachable뿐이다(수집기 원본 파일엔 generated_at·stale이 없다, dotclaude PR #1011).
    /// 있는데 타입이 틀린 칸은(stale·reachable 포함) 전체를 거부한다 — 틀린 값을 "정상"으로 삼키지 않는다.
    static func nas(_ data: Data) -> Result<NasStatus, FleetFetchFailure> {
        let root: [String: Any]
        switch object(data) {
        case .failure(let failure): return .failure(failure)
        case .success(let raw):
            guard let dictionary = raw as? [String: Any] else { return .failure(.corrupt) }
            root = dictionary
        }
        guard root["schema"] != nil else { return .failure(.missingField) }
        guard CliStatusCodec.isInteger(root["schema"], equalTo: 1) else { return .failure(.corrupt) }
        guard case .value(let reachableValue) = optionalBool(root, "reachable") else { return .failure(.corrupt) }
        guard let reachable = reachableValue else { return .failure(.missingField) }
        guard case .value(let generated) = optionalTimestamp(root, "generated_at"),
              case .value(let collectedAt) = optionalTimestamp(root, "collected_at"),
              case .value(let stale) = optionalBool(root, "stale"),
              case .value(let error) = optionalString(root, "error", limit: maxErrorLength, bytes: maxErrorBytes),
              case .value(let uptime) = optionalCount(root, "uptime_s") else { return .failure(.corrupt) }
        guard let ssd = list(root["ssd"], device), let disks = list(root["disks"], device),
              let raid = list(root["raid"], raidRow), let volumes = list(root["volumes"], volume) else {
            return .failure(.corrupt)
        }
        return .success(NasStatus(generatedAt: generated, collectedAt: collectedAt, stale: stale ?? false,
                                  reachable: reachable, error: error, uptimeSeconds: uptime,
                                  ssd: ssd, disks: disks, raid: raid, volumes: volumes))
    }

    /// 없거나 null이면 빈 목록. 배열이 아니거나 상한을 넘거나 원소 하나라도 틀리면 nil.
    private static func list<T>(_ raw: Any?, _ parse: ([String: Any]) -> T?) -> [T]? {
        guard let raw, !(raw is NSNull) else { return [] }
        guard let items = raw as? [Any], items.count <= maxListItems else { return nil }
        var out: [T] = []
        for item in items {
            guard let row = item as? [String: Any], let value = parse(row) else { return nil }
            out.append(value)
        }
        return out
    }

    private static func smart(_ raw: Any?) -> NasSmart? {
        guard let raw, !(raw is NSNull) else { return .unknown }
        guard let row = raw as? [String: Any], case .value(let availableValue) = optionalBool(row, "available"),
              let available = availableValue,
              case .value(let reason) = optionalString(row, "reason"),
              case .value(let health) = optionalString(row, "health"),
              health == nil || health == "passed" || health == "failed",
              case .value(let used) = optionalCount(row, "percentage_used"),
              case .value(let spare) = optionalCount(row, "available_spare"),
              case .value(let mediaErrors) = optionalCount(row, "media_errors"),
              case .value(let hours) = optionalCount(row, "power_on_hours") else { return nil }
        return NasSmart(available: available, reason: reason, health: health, percentageUsed: used,
                        availableSpare: spare, mediaErrors: mediaErrors, powerOnHours: hours)
    }

    private static func device(_ row: [String: Any]) -> NasDevice? {
        guard let name = name(row, "name"),
              case .value(let model) = optionalString(row, "model"),
              case .value(let size) = optionalCount(row, "size_bytes"),
              case .value(let temp) = optionalNumber(row, "temp_c", range: -60...200),
              case .value(let state) = optionalString(row, "state"),
              let partitions = list(row["partitions"], partition),
              let smart = smart(row["smart"]),
              case .value(let rotational) = optionalBool(row, "rotational") else { return nil }
        return NasDevice(name: name, model: model ?? "", sizeBytes: size, tempC: temp, state: state,
                         rotational: rotational, partitions: partitions, smart: smart)
    }

    private static func partition(_ row: [String: Any]) -> NasPartition? {
        guard let mount = name(row, "mount"),
              let size = count(row["size_bytes"]), let used = count(row["used_bytes"]), used <= size else { return nil }
        return NasPartition(mount: mount, sizeBytes: size, usedBytes: used)
    }

    private static func raidRow(_ row: [String: Any]) -> NasRaid? {
        guard let name = name(row, "name"),
              let levelRaw = row["level"] as? String,
              let total = count(row["members_total"]), let up = count(row["members_up"]), up <= total,
              let state = (row["state"] as? String).flatMap(NasRaidState.init(rawValue:)),
              case .value(let progress) = optionalNumber(row, "progress_pct", range: 0...100),
              case .value(let eta) = optionalNumber(row, "eta_min", range: 0...10_000_000),
              case .value(let speed) = optionalCount(row, "speed_kbs") else { return nil }
        return NasRaid(name: name, level: capped(levelRaw, maxNameLength, bytes: maxNameBytes), membersTotal: total, membersUp: up, state: state,
                       progressPercent: progress, etaMinutes: eta, speedKBs: speed)
    }

    private static func volume(_ row: [String: Any]) -> NasVolume? {
        guard let mount = name(row, "mount"),
              let size = count(row["size_bytes"]), size > 0, let used = count(row["used_bytes"]), used <= size else { return nil }
        return NasVolume(mount: mount, sizeBytes: size, usedBytes: used)
    }
}

// MARK: - 상태(실패 뒤에도 앞선 값을 지킨다)

struct FleetMonitorState: Equatable {
    var tools: [FleetToolUsage]?
    var toolsFailure: FleetFetchFailure?
    var toolsOkAt: Date?
    var nas: NasStatus?
    var nasFailure: FleetFetchFailure?
    var nasOkAt: Date?
    /// 첫 조회가 끝난 시각. nil이면 아직 확인 중이다.
    var checkedAt: Date?

    /// 성공하면 값과 시각을 바꾸고 실패를 지운다. 실패하면 앞선 값은 두고 실패만 적는다(화면이 흐리게 + "N분 전 값").
    mutating func apply(tools toolsResult: Result<[FleetToolUsage], FleetFetchFailure>,
                        nas nasResult: Result<NasStatus, FleetFetchFailure>, now: Date) {
        switch toolsResult {
        case .success(let value): tools = value; toolsFailure = nil; toolsOkAt = now
        case .failure(let failure): toolsFailure = failure
        }
        switch nasResult {
        case .success(let value): nas = value; nasFailure = nil; nasOkAt = now
        case .failure(let failure): nasFailure = failure
        }
        checkedAt = now
    }
}

// MARK: - HTTP 클라이언트

struct FleetMonitorFetch: Equatable {
    var tools: Result<[FleetToolUsage], FleetFetchFailure>
    var nas: Result<NasStatus, FleetFetchFailure>
}

/// 두 엔드포인트를 동시에 묻고 둘 다 끝나면 메인 큐에서 한 번 알린다. 해석은 delegate 큐(백그라운드)에서 한다.
final class FleetMonitorClient: NSObject, URLSessionDataDelegate {
    static let timeout: TimeInterval = 5

    let base: URL
    private let maxBytes: Int
    private let queue: OperationQueue
    private var session: URLSession!
    // 아래 세 표는 delegate 큐(직렬)에서만 만진다.
    private var buffers: [Int: Data] = [:]
    private var failures: [Int: FleetFetchFailure] = [:]
    private var completions: [Int: (Result<Data, FleetFetchFailure>) -> Void] = [:]

    init(base: URL, configuration: URLSessionConfiguration = .ephemeral, maxBytes: Int = FleetMonitorParse.maxBytes) {
        self.base = base
        self.maxBytes = maxBytes
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        queue.qualityOfService = .utility
        self.queue = queue
        super.init()
        let config = (configuration.copy() as? URLSessionConfiguration) ?? .ephemeral
        config.timeoutIntervalForRequest = Self.timeout
        config.timeoutIntervalForResource = Self.timeout
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
    }

    /// 세션이 delegate(self)를 붙잡으므로 주소가 바뀌어 버릴 때 부른다.
    func invalidate() { session.invalidateAndCancel() }

    func endpoint(_ path: String, query: String? = nil) -> URL? {
        guard var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        components.path = path
        components.query = query
        return components.url
    }

    func fetch(completion: @escaping (FleetMonitorFetch) -> Void) {
        let group = DispatchGroup()
        var tokens: Result<Data, FleetFetchFailure> = .failure(.unreachable)
        var nas: Result<Data, FleetFetchFailure> = .failure(.unreachable)
        group.enter()
        start(endpoint("/api/tokens", query: "range=day")) { tokens = $0; group.leave() }
        group.enter()
        start(endpoint("/api/nas")) { nas = $0; group.leave() }
        group.notify(queue: DispatchQueue.global(qos: .utility)) {
            let result = FleetMonitorFetch(tools: tokens.flatMap(FleetMonitorParse.tools),
                                           nas: nas.flatMap(FleetMonitorParse.nas))
            DispatchQueue.main.async { completion(result) }
        }
    }

    private func start(_ url: URL?, completion: @escaping (Result<Data, FleetFetchFailure>) -> Void) {
        guard let url else { completion(.failure(.unreachable)); return }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let task = session.dataTask(with: request)
        queue.addOperation { [self] in
            completions[task.taskIdentifier] = completion
            buffers[task.taskIdentifier] = Data()
            task.resume()
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if !(200..<300).contains(status) {
            failures[dataTask.taskIdentifier] = .httpStatus
            completionHandler(.cancel)
            return
        }
        if response.expectedContentLength > Int64(maxBytes) {
            failures[dataTask.taskIdentifier] = .tooLarge
            completionHandler(.cancel)
            return
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let id = dataTask.taskIdentifier
        guard failures[id] == nil else { return }
        var buffer = buffers[id] ?? Data()
        if buffer.count + data.count > maxBytes {
            failures[id] = .tooLarge
            buffers[id] = nil
            dataTask.cancel()
            return
        }
        buffer.append(data)
        buffers[id] = buffer
    }

    /// 리다이렉트는 따르지 않는다(설정한 주소 밖으로 가지 않게). 3xx 응답 자체가 결과가 된다.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        failures[task.taskIdentifier] = .httpStatus
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let id = task.taskIdentifier
        let completion = completions.removeValue(forKey: id)
        let buffer = buffers.removeValue(forKey: id)
        let failure = failures.removeValue(forKey: id)
        let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        let result: Result<Data, FleetFetchFailure>
        if let failure {
            result = .failure(failure)
        } else if let error = error as? URLError {
            result = .failure(error.code == .timedOut ? .timeout : .unreachable)
        } else if error != nil {
            result = .failure(.unreachable)
        } else if !(200..<300).contains(status) {
            result = .failure(.httpStatus)
        } else {
            result = .success(buffer ?? Data())
        }
        completion?(result)
    }
}
