import Foundation

// 본체 대시보드 값을 60초마다 묻는 쪽(AppDelegate가 타이머로 poll을 부른다)과 스냅샷 픽스처 해석.
// main.swift 밖에 두어 테스트가 main.swift 없이 컴파일·실행한다.

/// 설정 파일을 백그라운드에서 읽고, 있으면 두 엔드포인트를 묻는다. 진행 중이면 다음 호출은 건너뛴다.
/// 설정이 없어지면 클라이언트를 버리고 state를 nil로(섹션을 숨긴다). 주소가 바뀌면 앞선 값을 버린다(다른 대시보드 값이 섞이지 않게).
/// poll·onChange는 메인 스레드에서만 쓴다.
final class FleetMonitorPoller {
    private let loadBase: () -> URL?
    private let makeClient: (URL) -> FleetMonitorClient
    private(set) var client: FleetMonitorClient?
    private(set) var state: FleetMonitorState?
    private(set) var isFetching = false
    /// state가 바뀌면 부른다(메인 스레드).
    var onChange: (() -> Void)?

    init(loadBase: @escaping () -> URL? = { FleetMonitorConfig.load() },
         makeClient: @escaping (URL) -> FleetMonitorClient = { FleetMonitorClient(base: $0) }) {
        self.loadBase = loadBase
        self.makeClient = makeClient
    }

    func poll() {
        guard !isFetching else { return }
        isFetching = true
        let loadBase = self.loadBase
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let base = loadBase()
            DispatchQueue.main.async { self?.fetch(base: base) }
        }
    }

    private func fetch(base: URL?) {
        guard let base else {
            isFetching = false
            client?.invalidate()
            client = nil
            if state != nil {
                state = nil
                onChange?()
            }
            return
        }
        if client?.base != base {
            client?.invalidate()
            client = makeClient(base)
            state = FleetMonitorState()
        }
        client?.fetch { [weak self] result in
            guard let self else { return }
            self.isFetching = false
            guard self.client?.base == base else { return }
            var next = self.state ?? FleetMonitorState()
            next.apply(tools: result.tools, nas: result.nas, now: Date())
            self.state = next
            self.onChange?()
        }
    }
}

struct FleetFixtureError: Error, Equatable {
    let message: String
}

extension FleetMonitorState {
    /// 스냅샷 픽스처 "fleetMonitor": {"tokens": <응답>, "nas": <응답>, "tokensError": "<종류>", "nasError": "<종류>", "okAgeSeconds": N}.
    /// 본문은 실제 파서를 지난다(문자열이면 그 글자 그대로). 명시한 오류가 항상 본문보다 우선한다.
    /// okAgeSeconds를 주면 본문을 그만큼 앞선 성공 값으로 넣고, 그 위에 지금의 결과(오류가 있으면 오류)를 얹는다("N분 전 값").
    static func fixture(_ monitor: [String: Any], now: Date) -> Result<FleetMonitorState, FleetFixtureError> {
        func body<T>(_ key: String, _ parse: (Data) -> Result<T, FleetFetchFailure>) -> Result<T, FleetFetchFailure>? {
            guard let raw = monitor[key] else { return nil }
            let data = (raw as? String).map { Data($0.utf8) } ?? ((try? JSONSerialization.data(withJSONObject: raw)) ?? Data())
            return parse(data)
        }
        func failure(_ key: String) -> Result<FleetFetchFailure?, FleetFixtureError> {
            guard let raw = monitor[key] else { return .success(nil) }
            guard let name = raw as? String, let value = FleetFetchFailure(rawValue: name) else {
                return .failure(FleetFixtureError(message: "fleetMonitor.\(key) 모르는 값 \(raw)"))
            }
            return .success(value)
        }
        let tools = body("tokens", FleetMonitorParse.tools)
        let nas = body("nas", FleetMonitorParse.nas)
        let toolsError: FleetFetchFailure?
        let nasError: FleetFetchFailure?
        switch (failure("tokensError"), failure("nasError")) {
        case (.success(let a), .success(let b)): toolsError = a; nasError = b
        case (.failure(let error), _), (_, .failure(let error)): return .failure(error)
        }
        let nowTools: Result<[FleetToolUsage], FleetFetchFailure> = toolsError.map { .failure($0) } ?? tools ?? .failure(.unreachable)
        let nowNas: Result<NasStatus, FleetFetchFailure> = nasError.map { .failure($0) } ?? nas ?? .failure(.unreachable)
        var state = FleetMonitorState()
        let okAge = (monitor["okAgeSeconds"] as? NSNumber)?.doubleValue ?? 0
        if okAge > 0 {
            state.apply(tools: tools ?? .failure(.unreachable), nas: nas ?? .failure(.unreachable), now: now.addingTimeInterval(-okAge))
        }
        state.apply(tools: nowTools, nas: nowNas, now: now)
        return .success(state)
    }
}
