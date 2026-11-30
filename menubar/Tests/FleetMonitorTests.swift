import Cocoa

// 본체 대시보드(fleet-monitor) 값: 도구별 오늘 토큰(/api/tokens?range=day의 tools[])과 나스 저장장치(/api/nas).
// 설정 파일 해석·응답 해석(정상·칸 없음·손상·과대)·표시 문구·실패 뒤 값 유지·HTTP 클라이언트(크기 상한·리다이렉트 거부)를 고정한다.
@main
struct FleetMonitorTests {
    static let now = Date(timeIntervalSince1970: 1_800_000_000)
    static var nowSeconds: Int { Int(now.timeIntervalSince1970) }

    static func tokensJSON(tools: String? = nil) -> Data {
        let rows = tools ?? """
        [{"tool":"claude","input":1200000,"output":340000,"cache_read":10500000,"cache_create":300000,"reasoning":null,
          "total":12340000,"calls":420,"last_ts":\(nowSeconds - 120),"state":"ok","last_ok_at":\(nowSeconds - 60)},
         {"tool":"codex","input":800000,"output":90000,"cache_read":2100000,"cache_create":0,"reasoning":40000,
          "total":2990000,"calls":61,"last_ts":\(nowSeconds - 3600),"state":"ok","last_ok_at":\(nowSeconds - 60)},
         {"tool":"grok","input":0,"output":0,"cache_read":0,"cache_create":0,"reasoning":null,
          "total":0,"calls":0,"last_ts":null,"state":"unset","last_ok_at":null},
         {"tool":"antigravity","input":5000,"output":700,"cache_read":4000,"cache_create":0,"reasoning":300,
          "total":9700,"calls":3,"last_ts":\(nowSeconds - 7200),"state":"stale","last_ok_at":\(nowSeconds - 1800)}]
        """
        return Data("""
        {"range":"day","total_tokens":12340000,"tools":\(rows),"tool_series":[]}
        """.utf8)
    }

    static func nasJSON(stale: Bool = false, collectedAge: Int = 60, raid: String? = nil, smart: String? = nil,
                        reachable: Bool = true, error: String = "null", schema: String = "1") -> Data {
        let smartRow = smart ?? #"{"available":false,"reason":"needs_root","health":null,"percentage_used":null,"available_spare":null,"media_errors":null,"power_on_hours":null}"#
        let raidRows = raid ?? #"[{"name":"md1","level":"raid1","members_total":2,"members_up":1,"state":"rebuilding","progress_pct":6.2,"eta_min":903.8,"speed_kbs":269875}]"#
        let tib = 1_099_511_627_776.0
        return Data("""
        {"schema":\(schema),"generated_at":\(nowSeconds),"collected_at":\(nowSeconds - collectedAge),"stale":\(stale),
         "reachable":\(reachable),"error":\(error),"uptime_s":259200,
         "ssd":[{"name":"nvme0n1","model":"YSO128GTLCW-E3C-2","size_bytes":128035676160,"temp_c":43.4,"state":"live",
                 "partitions":[{"mount":"/rootfs","size_bytes":10000000000,"used_bytes":4000000000}],"smart":\(smartRow)}],
         "disks":[{"name":"sda","model":"ST16000NT001-3MC101","size_bytes":16000900661248,"rotational":true,"temp_c":null,"smart":\(smartRow)},
                  {"name":"sdb","model":"ST16000NT001-3MC101","size_bytes":16000900661248,"rotational":true,"temp_c":null,"smart":\(smartRow)}],
         "raid":\(raidRows),
         "volumes":[{"mount":"/volume1","size_bytes":\(Int(14.6 * tib)),"used_bytes":\(Int(1.3 * tib))}]}
        """.utf8)
    }

    static func main() {
        L10n.language = .ko
        config()
        toolsParse()
        nasParse()
        toolRows()
        nasText()
        stateKeepsLastGood()
        englishText()
        safeConversions()
        collectorContract()
        reviewRound1()
        fixtureAndPoller()
        reviewRound2()
        reviewRound3Freshness()
        reviewRound3Observation()
        client()
        print("FleetMonitorTests OK")
    }

    // MARK: 1. 설정 — http·https + 호스트(+포트)만. 없거나 틀리면 기능을 숨긴다(nil).
    static func config() {
        precondition(FleetMonitorConfig.parseBase("http://100.1.2.3:8791")?.absoluteString == "http://100.1.2.3:8791")
        precondition(FleetMonitorConfig.parseBase(" https://hub.example:8791/ ")?.absoluteString == "https://hub.example:8791")
        for bad in ["file:///etc/hosts", "http://", "ftp://h:1", "http://u:p@h:1", "http://h:1/api", "http://h:1?x=1",
                    "http://h:1#frag", "javascript:alert(1)", "", "hub:8791"] {
            precondition(FleetMonitorConfig.parseBase(bad) == nil, "must reject \(bad)")
        }
        precondition(FleetMonitorConfig.parse(Data(#"{"base":"http://10.0.0.5:8791"}"#.utf8))?.host == "10.0.0.5")
        precondition(FleetMonitorConfig.parse(Data(#"{"base":7}"#.utf8)) == nil)
        precondition(FleetMonitorConfig.parse(Data("nope".utf8)) == nil)
        precondition(FleetMonitorConfig.defaultPath(home: "/h") == "/h/.config/cc-menubar/fleet-monitor.json")

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("fleet-monitor-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let path = folder.appendingPathComponent("fleet-monitor.json").path
        precondition(FleetMonitorConfig.load(path: path, environment: [:]) == nil, "no file → hidden")
        FileManager.default.createFile(atPath: path, contents: Data(#"{"base":"http://10.0.0.5:8791"}"#.utf8))
        precondition(FleetMonitorConfig.load(path: path, environment: [:])?.absoluteString == "http://10.0.0.5:8791")
        // env가 파일을 덮는다. env 값이 틀리면 파일로 물러나지 않고 숨긴다(조용히 다른 주소로 가지 않게).
        precondition(FleetMonitorConfig.load(path: path, environment: ["CC_MENUBAR_FLEET_MONITOR_BASE": "http://10.0.0.9:1"])?.host == "10.0.0.9")
        precondition(FleetMonitorConfig.load(path: path, environment: ["CC_MENUBAR_FLEET_MONITOR_BASE": "file:///x"]) == nil)
        // 큰 설정 파일은 읽지 않는다.
        FileManager.default.createFile(atPath: path, contents: Data(repeating: 0x20, count: 70_000))
        precondition(FleetMonitorConfig.load(path: path, environment: [:]) == nil)
        print("✓ config")
    }

    // MARK: 2. 도구별 토큰
    static func toolsParse() {
        guard case .success(let tools) = FleetMonitorParse.tools(tokensJSON()) else { preconditionFailure("sample must parse") }
        precondition(tools.count == 4)
        let claude = tools.first { $0.tool == .claude }!
        precondition(claude.total == 12_340_000 && claude.input == 1_200_000 && claude.cacheRead == 10_500_000 && claude.calls == 420)
        precondition(claude.reasoning == nil && claude.state == .ok)
        precondition(claude.lastUsed == now.addingTimeInterval(-120))
        precondition(tools.first { $0.tool == .grok }!.state == .unset)

        // 칸 없음: 대시보드가 아직 tools를 주지 않는다(옛 버전).
        precondition(FleetMonitorParse.tools(Data(#"{"range":"day","total_tokens":5}"#.utf8)) == .failure(.missingField))
        // 손상
        precondition(FleetMonitorParse.tools(Data("<html>".utf8)) == .failure(.corrupt))
        precondition(FleetMonitorParse.tools(Data(#"{"tools":"x"}"#.utf8)) == .failure(.corrupt))
        precondition(FleetMonitorParse.tools(Data(#"[1,2]"#.utf8)) == .failure(.corrupt))
        // 과대 응답
        precondition(FleetMonitorParse.tools(Data(repeating: 0x20, count: FleetMonitorParse.maxBytes + 1)) == .failure(.tooLarge))
        // 틀린 원소(음수·불리언·모르는 상태)는 그 도구만 비우고, 모르는 도구·중복은 무시한다.
        let mixed = tokensJSON(tools: """
        [{"tool":"claude","input":-1,"output":0,"cache_read":0,"cache_create":0,"total":0,"calls":0,"state":"ok"},
         {"tool":"codex","input":true,"output":0,"cache_read":0,"cache_create":0,"total":0,"calls":0,"state":"ok"},
         {"tool":"grok","input":1,"output":1,"cache_read":0,"cache_create":0,"total":2,"calls":1,"state":"weird"},
         {"tool":"antigravity","input":1,"output":1,"cache_read":0,"cache_create":0,"total":2,"calls":1,"state":"ok"},
         {"tool":"antigravity","input":9,"output":9,"cache_read":0,"cache_create":0,"total":18,"calls":1,"state":"ok"},
         {"tool":"other","input":1,"output":1,"cache_read":0,"cache_create":0,"total":2,"calls":1,"state":"ok"}]
        """)
        guard case .success(let partial) = FleetMonitorParse.tools(mixed) else { preconditionFailure("mixed must parse") }
        precondition(partial.map(\.tool) == [.antigravity] && partial[0].total == 2, "\(partial)")
        print("✓ toolsParse")
    }

    // MARK: 3. 나스
    static func nasParse() {
        guard case .success(let nas) = FleetMonitorParse.nas(nasJSON()) else { preconditionFailure("sample nas must parse") }
        precondition(nas.reachable && !nas.stale && nas.collectedAt == now.addingTimeInterval(-60))
        precondition(nas.raid.count == 1 && nas.raid[0].state == .rebuilding && nas.raid[0].progressPercent == 6.2)
        precondition(nas.raid[0].etaMinutes == 903.8 && nas.raid[0].membersUp == 1 && nas.raid[0].membersTotal == 2)
        precondition(nas.ssd.count == 1 && nas.ssd[0].tempC == 43.4 && nas.ssd[0].smart.available == false)
        precondition(nas.ssd[0].smart.reason == "needs_root")
        precondition(nas.disks.count == 2 && nas.disks[0].tempC == nil && nas.volumes.count == 1)

        // 수집 기록이 없을 때(API 200, reachable=false)
        guard case .success(let empty) = FleetMonitorParse.nas(Data(#"{"schema":1,"generated_at":1800000000,"collected_at":null,"stale":false,"reachable":false,"error":"no_snapshot","uptime_s":null,"ssd":[],"disks":[],"raid":[],"volumes":[]}"#.utf8)) else {
            preconditionFailure("no_snapshot must parse")
        }
        precondition(!empty.reachable && empty.error == "no_snapshot" && empty.collectedAt == nil)

        precondition(FleetMonitorParse.nas(nasJSON(schema: "2")) == .failure(.corrupt))
        precondition(FleetMonitorParse.nas(nasJSON(schema: "1.0")) == .failure(.corrupt))
        precondition(FleetMonitorParse.nas(Data(#"{"schema":1}"#.utf8)) == .failure(.missingField))
        precondition(FleetMonitorParse.nas(Data("[]".utf8)) == .failure(.corrupt))
        // RAID 원소 하나라도 틀리면 전체를 거부한다(빠진 줄 때문에 한쪽 빠진 배열이 정상으로 보이지 않게).
        precondition(FleetMonitorParse.nas(nasJSON(raid: #"[{"name":"md1","level":"raid1","members_total":2,"members_up":1,"state":"melting"}]"#)) == .failure(.corrupt))
        precondition(FleetMonitorParse.nas(Data(repeating: 0x20, count: FleetMonitorParse.maxBytes + 1)) == .failure(.tooLarge))
        print("✓ nasParse")
    }

    static func readyState() -> FleetMonitorState {
        var state = FleetMonitorState()
        state.apply(tools: FleetMonitorParse.tools(tokensJSON()), nas: FleetMonitorParse.nas(nasJSON()), now: now)
        return state
    }

    // MARK: 4. 도구 줄 — 네 줄이 항상 있고 ok가 아니면 이유를 글자로.
    static func toolRows() {
        let rows = fleetToolRows(readyState(), now: now)
        precondition(rows.map(\.name) == ["Claude Code", "Codex", "Grok", "Antigravity"], "\(rows.map(\.name))")
        precondition(rows[0].total == "12.3M" && rows[0].tone == .ready && rows[0].word == nil, "\(rows[0])")
        precondition(rows[0].breakdown == "입력 1.2M · 출력 340K · 캐시 읽기 10.5M · 쓰기 300K", rows[0].breakdown)
        precondition(rows[0].meta == "마지막 2분 전 · 호출 420", rows[0].meta)
        precondition(rows[1].breakdown.contains("생각 40K"), rows[1].breakdown)
        precondition(rows[2].word == "기록 없음" && rows[2].tone == .off && rows[2].total == "0")
        precondition(rows[3].word == "갱신 지연" && rows[3].tone == .wait, "\(rows[3])")
        precondition(fleetToolsSummary(readyState()) == "오늘 합계 15.3M", fleetToolsSummary(readyState()))

        // 대시보드가 칸을 안 줌 → 머리글 "대시보드 연결 안 됨"과 이유, 줄은 "값 없음".
        var missing = FleetMonitorState()
        missing.apply(tools: .failure(.missingField), nas: .failure(.timeout), now: now)
        let notice = fleetToolsNotice(missing, now: now)
        precondition(notice?.text == "대시보드 연결 안 됨 · 도구별 칸 없음", "\(String(describing: notice))")
        precondition(fleetToolRows(missing, now: now).isEmpty, "no values → no rows, only the notice")
        precondition(fleetToolsSummary(missing) == "연결 안 됨")
        // 응답에 한 도구가 빠졌으면 그 줄은 "값 없음"
        var partial = FleetMonitorState()
        partial.apply(tools: .success(Array((try! FleetMonitorParse.tools(tokensJSON()).get()).prefix(2))), nas: .failure(.timeout), now: now)
        let partialRows = fleetToolRows(partial, now: now)
        precondition(partialRows.count == 4 && partialRows[2].word == "값 없음" && partialRows[2].total == StatusVocabulary.none)
        print("✓ toolRows")
    }

    // MARK: 5. 나스 한 줄 요약·상태 글자·세부
    static func nasText() {
        let ready = nasPresentation(readyState(), now: now)
        precondition(ready.summary == "RAID 복제 6.2% · 약 15시간 · SSD 43℃ · 1.3/14.6TB", ready.summary)
        precondition(ready.word == "RAID 복제 중" && ready.tone == .wait, "\(ready.word)")
        precondition(ready.note.contains("SMART 권한 없음"), ready.note)
        let details = ready.details.joined(separator: "\n")
        for word in ["md1", "RAID1", "1/2", "264MB/s", "nvme0n1", "43℃", "sda", "온도 모름", "SMART 권한 없음", "/volume1", "9%"] {
            precondition(details.contains(word), "detail missing \(word): \(details)")
        }
        precondition(!details.contains("YSO128"), "model names stay out of the panel")

        var stale = FleetMonitorState()
        stale.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(nasJSON(stale: true, collectedAge: 25 * 60)), now: now)
        let staleText = nasPresentation(stale, now: now)
        precondition(staleText.word == "갱신 지연 · 25분 전 값" && staleText.tone == .wait && staleText.dimmed, "\(staleText)")

        var ok = FleetMonitorState()
        ok.apply(tools: .failure(.timeout),
                 nas: FleetMonitorParse.nas(nasJSON(raid: #"[{"name":"md1","level":"raid1","members_total":2,"members_up":2,"state":"ok","progress_pct":null,"eta_min":null,"speed_kbs":null}]"#,
                                                    smart: #"{"available":true,"reason":null,"health":"passed","percentage_used":3,"available_spare":100,"media_errors":0,"power_on_hours":1200}"#)),
                 now: now)
        let okText = nasPresentation(ok, now: now)
        precondition(okText.summary == "RAID 정상 2/2 · SSD 43℃ · 1.3/14.6TB", okText.summary)
        precondition(okText.word == "정상" && okText.tone == .ready && !okText.note.contains("SMART 권한 없음"))
        precondition(okText.details.joined(separator: "\n").contains("SMART 정상 · 수명 3% 사용"), okText.details.joined(separator: "\n"))

        var degraded = FleetMonitorState()
        degraded.apply(tools: .failure(.timeout),
                       nas: FleetMonitorParse.nas(nasJSON(raid: #"[{"name":"md1","level":"raid1","members_total":2,"members_up":1,"state":"degraded","progress_pct":null,"eta_min":null,"speed_kbs":null}]"#)),
                       now: now)
        let degradedText = nasPresentation(degraded, now: now)
        precondition(degradedText.word == "RAID 한쪽 빠짐" && degradedText.tone == .error, degradedText.word)
        precondition(degradedText.summary.hasPrefix("RAID 1/2만 정상"), degradedText.summary)

        var noSnapshot = FleetMonitorState()
        noSnapshot.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(nasJSON(reachable: false, error: #""no_snapshot""#)), now: now)
        let noSnapshotText = nasPresentation(noSnapshot, now: now)
        precondition(noSnapshotText.word == "나스 연결 안 됨" && noSnapshotText.tone == .error, noSnapshotText.word)
        precondition(noSnapshotText.summary == "나스 수집 기록 없음", noSnapshotText.summary)

        var unreachable = FleetMonitorState()
        unreachable.apply(tools: .failure(.unreachable), nas: .failure(.unreachable), now: now)
        let unreachableText = nasPresentation(unreachable, now: now)
        precondition(unreachableText.summary == "대시보드 연결 안 됨 · 응답 없음", unreachableText.summary)
        precondition(unreachableText.word == "연결 안 됨" && unreachableText.tone == .wait)
        precondition(fleetNasSummary(unreachable) == "연결 안 됨")
        precondition(fleetNasSummary(readyState()) == "RAID 복제 중")
        print("✓ nasText")
    }

    // MARK: 6. 실패 뒤에도 앞선 값은 흐리게 남기고 "N분 전 값"이라고 말한다.
    static func stateKeepsLastGood() {
        var state = readyState()
        let later = now.addingTimeInterval(5 * 60)
        state.apply(tools: .failure(.timeout), nas: .failure(.timeout), now: later)
        precondition(state.tools != nil && state.toolsFailure == .timeout && state.toolsOkAt == now)
        let notice = fleetToolsNotice(state, now: later)
        precondition(notice?.text == "대시보드 연결 안 됨 · 시간 초과 · 5분 전 값", "\(String(describing: notice))")
        precondition(fleetToolRows(state, now: later).allSatisfy(\.dimmed))
        let nas = nasPresentation(state, now: later)
        precondition(nas.word == "연결 안 됨 · 시간 초과 · 6분 전 값" && nas.dimmed, nas.word)
        state.apply(tools: FleetMonitorParse.tools(tokensJSON()), nas: FleetMonitorParse.nas(nasJSON()), now: later)
        precondition(state.toolsFailure == nil && state.nasFailure == nil && fleetToolsNotice(state, now: later) == nil)
        print("✓ stateKeepsLastGood")
    }

    // MARK: 7a. Double → Int 변환이 범위 밖·NaN·무한대에서 죽지 않는다(보안 검토 2026-11-30).
    static func safeConversions() {
        precondition(fleetClampedInt(.nan, 0...100) == 0)
        precondition(fleetClampedInt(.infinity, 0...100) == 100)
        precondition(fleetClampedInt(-.infinity, 0...100) == 0)
        precondition(fleetClampedInt(1e300, 0...Int.max) == Int.max)
        precondition(fleetClampedInt(-1e300, Int.min...0) == Int.min)
        precondition(fleetClampedInt(42.6, 0...100) == 43)
        precondition(fleetPercent(used: 5, size: 0) == 0)
        precondition(fleetPercent(used: 50, size: 10) == 100)
        precondition(fleetPercent(used: 1, size: 3) == 33)
        precondition(fleetSecondsSince(.distantPast, now: now) == 3_153_600_000)
        precondition(fleetSecondsSince(now.addingTimeInterval(60), now: now) == 0, "future stamps count as 0")
        // 파서: 크기 0·사용량이 크기를 넘는 볼륨·파티션은 전체를 거부한다(raid의 up <= total과 같은 규칙).
        func nasWithVolume(_ volume: String, partition: String = #"{"mount":"/rootfs","size_bytes":10,"used_bytes":4}"#) -> Data {
            Data("""
            {"schema":1,"generated_at":\(nowSeconds),"collected_at":\(nowSeconds),"stale":false,"reachable":true,"error":null,
             "ssd":[{"name":"nvme0n1","model":"m","size_bytes":10,"temp_c":40,"partitions":[\(partition)]}],
             "disks":[],"raid":[],"volumes":[\(volume)]}
            """.utf8)
        }
        precondition((try? FleetMonitorParse.nas(nasWithVolume(#"{"mount":"/volume1","size_bytes":10,"used_bytes":4}"#)).get()) != nil)
        precondition(FleetMonitorParse.nas(nasWithVolume(#"{"mount":"/volume1","size_bytes":0,"used_bytes":0}"#)) == .failure(.corrupt))
        precondition(FleetMonitorParse.nas(nasWithVolume(#"{"mount":"/volume1","size_bytes":10,"used_bytes":11}"#)) == .failure(.corrupt))
        precondition(FleetMonitorParse.nas(nasWithVolume(#"{"mount":"/volume1","size_bytes":10,"used_bytes":4}"#,
                                                         partition: #"{"mount":"/rootfs","size_bytes":10,"used_bytes":11}"#)) == .failure(.corrupt))
        // 표시: 파서를 거치지 않은 이상한 값도 화면 문구를 만들 때 죽지 않는다.
        var weird = FleetMonitorState()
        let nas = NasStatus(generatedAt: now, collectedAt: .distantPast, stale: true, reachable: true, error: nil, uptimeSeconds: Int.max,
                            ssd: [NasDevice(name: "nvme0n1", model: "", sizeBytes: Int.max, tempC: .nan, state: nil, rotational: nil,
                                            partitions: [], smart: .unknown)],
                            disks: [],
                            raid: [NasRaid(name: "md1", level: "raid1", membersTotal: 2, membersUp: 1, state: .rebuilding,
                                           progressPercent: .infinity, etaMinutes: .infinity, speedKBs: Int.max)],
                            volumes: [NasVolume(mount: "/volume1", sizeBytes: 0, usedBytes: Int.max)])
        weird.apply(tools: .success([FleetToolUsage(tool: .claude, input: Int.max, output: Int.max, cacheRead: 0, cacheCreate: 0, reasoning: nil,
                                                    total: Int.max, calls: 0, lastUsed: .distantPast, state: .ok, lastOkAt: nil),
                                     FleetToolUsage(tool: .codex, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: nil,
                                                    total: Int.max, calls: 0, lastUsed: .distantFuture, state: .ok, lastOkAt: nil)]),
                    nas: .success(nas), now: now)
        let text = nasPresentation(weird, now: now)
        precondition(text.details.joined().contains("(0%)"), text.details.joined(separator: "\n"))
        precondition(!fleetToolRows(weird, now: now).isEmpty && !fleetToolsSummary(weird).isEmpty)
        print("✓ safeConversions")
    }

    // MARK: 7b. 나스 수집기 계약 세부(dotclaude PR #1011): 모르는 키·null 허용, 원본 파일엔 generated_at·stale이 없다,
    // reachable=true + error="query_failed:<이름>"은 그 칸만 빔, reachable=false여도 collected_at은 남는다.
    static func collectorContract() {
        let smart = #"{"available":false,"reason":"needs_root","health":null,"percentage_used":null,"available_spare":null,"media_errors":null,"reallocated_sectors":null,"pending_sectors":null,"power_on_hours":null}"#
        let raw = Data("""
        {"schema":1,"reachable":true,"error":null,"uptime_s":1260239,
         "ssd":[{"name":"nvme0n1","model":"YSO128GTLCW-E3C-2","size_bytes":128035676160,"temp_c":40.85,"smart":\(smart),"state":"live",
                 "partitions":[{"mount":"/mnt/factory","size_bytes":8938496,"used_bytes":32768}],"future_key":{"x":1}}],
         "disks":[{"name":"sda","model":"ST16000NT001-3MC","size_bytes":16000900661248,"temp_c":null,"smart":\(smart),"rotational":true}],
         "raid":[{"name":"md1","level":"raid1","members_total":2,"members_up":1,"state":"rebuilding","progress_pct":8.5,"eta_min":921.0,"speed_kbs":258432}],
         "volumes":[{"mount":"/volume1","size_bytes":15984379297792,"used_bytes":1381027172352}],
         "collected_at":\(nowSeconds - 60),"new_top_level":"ignored"}
        """.utf8)
        var real = FleetMonitorState()
        real.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(raw), now: now)
        precondition(real.nasFailure == nil, "raw collector file must parse: \(String(describing: real.nasFailure))")
        let realText = nasPresentation(real, now: now)
        precondition(realText.summary == "RAID 복제 8.5% · 약 15시간 · SSD 41℃ · 1.3/14.5TB", realText.summary)
        precondition(realText.word == "RAID 복제 중", realText.word)

        func nas(reachable: Bool, error: String, raid: String = "[]") -> Data {
            Data("""
            {"schema":1,"generated_at":\(nowSeconds),"collected_at":\(nowSeconds - 120),"stale":false,"reachable":\(reachable),
             "error":"\(error)","uptime_s":null,"ssd":[{"name":"nvme0n1","model":"m","size_bytes":10,"temp_c":40,"smart":\(smart)}],
             "disks":[],"raid":\(raid),"volumes":[]}
            """.utf8)
        }
        var partial = FleetMonitorState()
        partial.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(nas(reachable: true, error: "query_failed:raid")), now: now)
        let partialText = nasPresentation(partial, now: now)
        precondition(partialText.word == "일부 조회 실패" && partialText.tone == .wait, partialText.word)
        precondition(partialText.note.contains("조회 실패: raid"), partialText.note)
        // RAID가 한쪽 빠졌으면 그쪽이 먼저다.
        var partialDegraded = FleetMonitorState()
        partialDegraded.apply(tools: .failure(.timeout),
                              nas: FleetMonitorParse.nas(nas(reachable: true, error: "query_failed:smart",
                                                             raid: #"[{"name":"md1","level":"raid1","members_total":2,"members_up":1,"state":"degraded"}]"#)),
                              now: now)
        let degradedText = nasPresentation(partialDegraded, now: now)
        precondition(degradedText.word == "RAID 한쪽 빠짐" && degradedText.note.contains("조회 실패: smart"), "\(degradedText)")
        // 다른 오류 글자는 종류 이름 그대로.
        var other = FleetMonitorState()
        other.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(nas(reachable: true, error: "parse_mdstat")), now: now)
        precondition(nasPresentation(other, now: now).note.contains("오류: parse_mdstat"), nasPresentation(other, now: now).note)

        var down = FleetMonitorState()
        down.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(nas(reachable: false, error: "ssh_timeout")), now: now)
        let downText = nasPresentation(down, now: now)
        precondition(downText.word == "나스 연결 안 됨" && downText.tone == .error, downText.word)
        precondition(downText.summary == "나스 응답 없음 · ssh_timeout", downText.summary)
        precondition(downText.note.hasPrefix("수집 "), "the last collection time stays visible: \(downText.note)")

        L10n.language = .en
        defer { L10n.language = .ko }
        let english = [nasPresentation(partial, now: now), nasPresentation(down, now: now)]
            .flatMap { [$0.summary, $0.word, $0.note] }.joined(separator: "\n")
        precondition(english.contains("Partial query failed") && english.contains("Query failed: raid"), english)
        precondition(english.range(of: "[가-힣]", options: .regularExpression) == nil, english)
        print("✓ collectorContract")
    }

    // MARK: 7c. PR #112 검토 1차(I1·I2·I3·M1·M2)
    static func reviewRound1() {
        // I1: 원본 형식(stale 없음)에서 25분 지난 값은 서버 신호가 없어도 묵은 값이다. 정상 색을 쓰지 않는다.
        let okRaid = #"[{"name":"md1","level":"raid1","members_total":2,"members_up":2,"state":"ok"}]"#
        func raw(collectedAge: Int, raid: String) -> Data {
            Data("""
            {"schema":1,"reachable":true,"error":null,"collected_at":\(nowSeconds - collectedAge),
             "ssd":[{"name":"nvme0n1","temp_c":40}],"disks":[],"raid":\(raid),"volumes":[]}
            """.utf8)
        }
        var old = FleetMonitorState()
        old.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(raw(collectedAge: 25 * 60, raid: okRaid)), now: now)
        let oldText = nasPresentation(old, now: now)
        precondition(oldText.word == "갱신 지연 · 25분 전 값" && oldText.tone == .wait && oldText.dimmed, "\(oldText)")
        precondition(fleetNasSummary(old, now: now) == "갱신 지연 · 25분 전 값")
        var fresh = FleetMonitorState()
        fresh.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(raw(collectedAge: 9 * 60, raid: okRaid)), now: now)
        precondition(nasPresentation(fresh, now: now).word == "정상" && !nasPresentation(fresh, now: now).dimmed)
        // 한쪽 빠진 RAID가 묵었으면 빨강 글자는 그대로, 값의 나이는 뒤에 붙고 흐리게.
        var oldDegraded = FleetMonitorState()
        oldDegraded.apply(tools: .failure(.timeout),
                          nas: FleetMonitorParse.nas(raw(collectedAge: 30 * 60, raid: #"[{"name":"md1","level":"raid1","members_total":2,"members_up":1,"state":"degraded"}]"#)),
                          now: now)
        let oldDegradedText = nasPresentation(oldDegraded, now: now)
        precondition(oldDegradedText.word == "RAID 한쪽 빠짐" && oldDegradedText.dimmed && oldDegradedText.note.hasPrefix("30분 전 값"),
                     "\(oldDegradedText)")

        // I2: 확인된 도구만의 합은 "오늘 합계"가 아니다. 하나도 없으면 합계를 숨긴다.
        let all = try! FleetMonitorParse.tools(tokensJSON()).get()
        var two = FleetMonitorState()
        two.apply(tools: .success(Array(all.prefix(2))), nas: .failure(.timeout), now: now)
        precondition(fleetToolsSummary(two) == "확인된 2/4개 도구 소계 15.3M", fleetToolsSummary(two))
        var none = FleetMonitorState()
        none.apply(tools: FleetMonitorParse.tools(tokensJSON(tools: "[]")), nas: .failure(.timeout), now: now)
        precondition(fleetToolsSummary(none) == "값 없음", fleetToolsSummary(none))
        precondition(fleetToolRows(none, now: now).allSatisfy { $0.word == "값 없음" && $0.total == StatusVocabulary.none })
        precondition(fleetToolsSummary(readyState()) == "오늘 합계 15.3M")

        // I3: 나스 캐시가 있는 상태의 실패(연결 안 됨 분기)도 이유를 함께.
        var downCached = FleetMonitorState()
        downCached.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(nasJSON(reachable: false, error: #""ssh_timeout""#)), now: now)
        downCached.apply(tools: .failure(.timeout), nas: .failure(.corrupt), now: now.addingTimeInterval(120))
        precondition(nasPresentation(downCached, now: now.addingTimeInterval(120)).word == "연결 안 됨 · 응답 손상 · 3분 전 값",
                     nasPresentation(downCached, now: now.addingTimeInterval(120)).word)

        // M1: 관측 목록이 모두 비었거나 빠졌으면 정상이 아니라 "상태 모름". 존재하지만 타입이 틀린 칸은 거부.
        var empty = FleetMonitorState()
        empty.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(Data(#"{"schema":1,"reachable":true}"#.utf8)), now: now)
        let emptyText = nasPresentation(empty, now: now)
        precondition(emptyText.word == "상태 모름" && emptyText.summary == "나스 상태 모름" && emptyText.tone == .off, "\(emptyText)")
        for bad in [#"{"schema":1,"reachable":true,"stale":"no"}"#, #"{"schema":1,"reachable":"true"}"#,
                    #"{"schema":1,"reachable":true,"ssd":{}}"#, #"{"schema":1,"reachable":true,"error":5}"#] {
            precondition(FleetMonitorParse.nas(Data(bad.utf8)) == .failure(.corrupt), "must reject \(bad)")
        }
        let badStamp = tokensJSON(tools: """
        [{"tool":"claude","input":1,"output":1,"cache_read":0,"cache_create":0,"total":2,"calls":1,"state":"ok","last_ts":"yesterday"},
         {"tool":"codex","input":1,"output":1,"cache_read":0,"cache_create":0,"total":2,"calls":1,"state":"ok","last_ok_at":true}]
        """)
        precondition((try? FleetMonitorParse.tools(badStamp).get())?.isEmpty == true, "wrongly typed time fields drop the row")

        // M2: 문자열은 경계에서 자른다(오류 80자, 이름·마운트 40자).
        let long = String(repeating: "x", count: 500)
        guard case .success(let capped) = FleetMonitorParse.nas(Data("""
        {"schema":1,"reachable":true,"error":"\(long)","ssd":[{"name":"\(long)","model":"\(long)"}],
         "volumes":[{"mount":"/\(long)","size_bytes":10,"used_bytes":1}],
         "raid":[{"name":"\(long)","level":"\(long)","members_total":2,"members_up":2,"state":"ok"}]}
        """.utf8)) else { preconditionFailure("long strings must parse") }
        precondition(capped.error!.count == 80 && capped.error!.hasSuffix("…"), "\(capped.error!.count)")
        precondition(capped.ssd[0].name.count == 40 && capped.ssd[0].model.count == 40)
        precondition(capped.volumes[0].mount.count == 40 && capped.raid[0].name.count == 40 && capped.raid[0].level.count == 40)
        precondition(FleetMonitorParse.capped("short", 40) == "short")
        // 그리기 쪽 말줄임은 한 글자씩 지우지 않는다: 긴 글자도 즉시 끝나고 폭 안에 든다.
        let font = NSFont.systemFont(ofSize: 13)
        let started = Date()
        let clipped = PanelDraw.clipped(String(repeating: "가나다 abc ", count: 5_000), font, maxWidth: 200)
        precondition(Date().timeIntervalSince(started) < 1.0, "clipping must not be linear in the string length")
        precondition(PanelDraw.width(clipped, font) <= 200 && clipped.hasSuffix("…"))
        precondition(PanelDraw.clipped("fits", font, maxWidth: 200) == "fits")
        print("✓ reviewRound1")
    }

    // MARK: 7d. 스냅샷 픽스처(명시한 오류가 항상 우선)와 폴러(설정 없음·주소 바뀜·중복 억제)
    static func fixtureAndPoller() {
        let tokens = try! JSONSerialization.jsonObject(with: tokensJSON())
        let nas = try! JSONSerialization.jsonObject(with: nasJSON())
        guard case .success(let direct) = FleetMonitorState.fixture(["tokens": tokens, "nas": nas, "nasError": "timeout"], now: now) else {
            preconditionFailure("fixture must parse")
        }
        precondition(direct.nas == nil && direct.nasFailure == .timeout && direct.tools?.count == 4, "error wins without okAgeSeconds")
        guard case .success(let aged) = FleetMonitorState.fixture(["tokens": tokens, "nas": nas, "nasError": "timeout", "okAgeSeconds": 300], now: now) else {
            preconditionFailure("aged fixture must parse")
        }
        precondition(aged.nas != nil && aged.nasFailure == .timeout && aged.nasOkAt == now.addingTimeInterval(-300))
        precondition(aged.toolsFailure == nil, "no tokensError → tokens stay fresh")
        if case .success = FleetMonitorState.fixture(["nasError": "melted"], now: now) { preconditionFailure("unknown error kind must fail") }

        // 폴러
        FleetStubProtocol.seenURLs = []
        FleetStubProtocol.routes = ["/api/tokens": (200, tokensJSON(), nil), "/api/nas": (200, nasJSON(), nil)]
        var base: URL? = URL(string: "http://stub.test:8791")
        let poller = FleetMonitorPoller(loadBase: { base },
                                        makeClient: { FleetMonitorClient(base: $0, configuration: stubConfiguration()) })
        var changes = 0
        var seen: [FleetMonitorState?] = []
        poller.onChange = { changes += 1; seen.append(poller.state) }
        poller.poll()
        poller.poll() // 진행 중이면 두 번째는 건너뛴다
        spin { poller.state?.checkedAt != nil }
        precondition(poller.state?.tools?.count == 4 && poller.state?.nas != nil)
        precondition(FleetStubProtocol.seenURLs.filter { $0.contains("/api/tokens") }.count == 1, "\(FleetStubProtocol.seenURLs)")
        base = URL(string: "http://other.test:8791")
        seen = []
        poller.poll()
        spin { !seen.isEmpty }
        precondition(seen.first??.tools == nil && seen.first??.nas == nil && seen.first??.checkedAt == nil,
                     "the old address's values must be dropped (and announced) before the new answer: \(String(describing: seen.first))")
        spin { poller.state?.checkedAt != nil && poller.client?.base.host == "other.test" && !poller.isFetching }
        precondition(poller.client?.base.host == "other.test")
        base = nil
        poller.poll()
        spin { poller.state == nil && !poller.isFetching }
        precondition(poller.state == nil && poller.client == nil && changes >= 3, "\(changes)")
        print("✓ fixtureAndPoller")
    }

    // MARK: 7e. PR #112 검토 2차(I1 나이 기준·M1 관측값·M2 바이트 상한·M4 픽스처)
    static func reviewRound2() {
        let okRaid = #"[{"name":"md1","level":"raid1","members_total":2,"members_up":2,"state":"ok"}]"#
        func raw(collectedAge: Int?, reachable: Bool = true, error: String = "null", raid: String = okRaid) -> Data {
            let collected = collectedAge.map { "\(nowSeconds - $0)" } ?? "null"
            return Data("""
            {"schema":1,"reachable":\(reachable),"error":\(error),"collected_at":\(collected),
             "ssd":[{"name":"nvme0n1","temp_c":40}],"disks":[],"raid":\(raid),"volumes":[]}
            """.utf8)
        }
        // I1 재현: 25분 된 수집값을 받고 60초 뒤 시간 초과 → 나이는 수신이 아니라 수집 기준(26분).
        var state = FleetMonitorState()
        state.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(raw(collectedAge: 25 * 60)), now: now)
        state.apply(tools: .failure(.timeout), nas: .failure(.timeout), now: now.addingTimeInterval(60))
        let later = nasPresentation(state, now: now.addingTimeInterval(60))
        precondition(later.word == "연결 안 됨 · 시간 초과 · 26분 전 값" && later.dimmed, later.word)
        // reachable:false 기록도 10분을 넘으면 "N분 전 기록"이고 흐리게.
        var oldDown = FleetMonitorState()
        oldDown.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(raw(collectedAge: 25 * 60, reachable: false, error: #""ssh_timeout""#)), now: now)
        let oldDownText = nasPresentation(oldDown, now: now)
        precondition(oldDownText.word == "나스 연결 안 됨 · 25분 전 기록" && oldDownText.tone == .error && oldDownText.dimmed, "\(oldDownText)")
        var freshDown = FleetMonitorState()
        freshDown.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(raw(collectedAge: 120, reachable: false, error: #""ssh_timeout""#)), now: now)
        precondition(nasPresentation(freshDown, now: now).word == "나스 연결 안 됨" && !nasPresentation(freshDown, now: now).dimmed)
        // reachable:false 기록을 받은 뒤 전송까지 실패해도 나이는 수집 기준.
        oldDown.apply(tools: .failure(.timeout), nas: .failure(.unreachable), now: now.addingTimeInterval(60))
        precondition(nasPresentation(oldDown, now: now.addingTimeInterval(60)).word == "연결 안 됨 · 응답 없음 · 26분 전 값",
                     nasPresentation(oldDown, now: now.addingTimeInterval(60)).word)
        // collected_at이 없을 때만 수신 시각을 쓰고, 그렇다고 밝힌다.
        var noStamp = FleetMonitorState()
        noStamp.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(raw(collectedAge: nil)), now: now)
        noStamp.apply(tools: .failure(.timeout), nas: .failure(.timeout), now: now.addingTimeInterval(300))
        precondition(nasPresentation(noStamp, now: now.addingTimeInterval(300)).word == "연결 안 됨 · 시간 초과 · 5분 전 값(수신 기준)",
                     nasPresentation(noStamp, now: now.addingTimeInterval(300)).word)

        // M1: 장치 이름만 있으면 건강을 말할 수 없다 — 요약과 상태 글자 모두 "모름".
        var nameOnly = FleetMonitorState()
        nameOnly.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(Data(#"{"schema":1,"reachable":true,"disks":[{"name":"sda"}]}"#.utf8)), now: now)
        let nameOnlyText = nasPresentation(nameOnly, now: now)
        precondition(nameOnlyText.summary == "나스 상태 모름" && nameOnlyText.word == "상태 모름" && nameOnlyText.tone == .off, "\(nameOnlyText)")
        // needs_root만 있는 하드는 관측이 아니지만, 같은 응답의 RAID·볼륨은 관측이다(실물 파일 모양).
        var hddOnly = FleetMonitorState()
        hddOnly.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(Data("""
        {"schema":1,"reachable":true,"disks":[{"name":"sda","smart":{"available":false,"reason":"needs_root"}}]}
        """.utf8)), now: now)
        precondition(nasPresentation(hddOnly, now: now).word == "상태 모름")

        // M2: 결합 문자가 붙은 한 글자도 바이트 상한으로 자른다(이름 160B, 오류 320B).
        let heavy = "a" + String(repeating: "\u{0301}", count: 2_000)
        precondition(heavy.count == 1)
        guard case .success(let capped) = FleetMonitorParse.nas(Data("""
        {"schema":1,"reachable":true,"error":"\(heavy)","disks":[{"name":"\(heavy)","temp_c":30}]}
        """.utf8)) else { preconditionFailure("combining marks must parse") }
        precondition(capped.disks[0].name.utf8.count <= FleetMonitorParse.maxNameBytes, "\(capped.disks[0].name.utf8.count)")
        precondition(capped.error!.utf8.count <= FleetMonitorParse.maxErrorBytes, "\(capped.error!.utf8.count)")
        precondition(FleetMonitorParse.maxNameBytes == 160 && FleetMonitorParse.maxErrorBytes == 320)
        let mixed = String(repeating: "가", count: 100)
        let cappedMixed = FleetMonitorParse.capped(mixed, 80, bytes: 120)
        precondition(cappedMixed.utf8.count <= 120 && cappedMixed.hasSuffix("…"), "\(cappedMixed.utf8.count)")

        // M4: 오류를 먼저 읽고, 객체가 아닌 본문(null·스칼라)은 직렬화하지 않고 거부한다.
        guard case .success(let errorWins) = FleetMonitorState.fixture(["nas": NSNull(), "nasError": "timeout"], now: now) else {
            preconditionFailure("an explicit error must not need the body")
        }
        precondition(errorWins.nasFailure == .timeout && errorWins.nas == nil)
        for bad: Any in [NSNull(), 5, true] {
            if case .success = FleetMonitorState.fixture(["nas": bad], now: now) { preconditionFailure("must reject scalar body \(bad)") }
        }
        if case .success = FleetMonitorState.fixture(["tokens": NSNull(), "okAgeSeconds": 60], now: now) {
            preconditionFailure("a cached body must be an object too")
        }
        print("✓ reviewRound2")
    }

    // MARK: 7f. PR #112 검토 3차 I1 — 신선도는 도달 여부로 나누기 전에 한 번 판정한다(서버 stale 또는 수집 600초 초과).
    static func reviewRound3Freshness() {
        func shown(_ body: String) -> NasPresentation {
            var state = FleetMonitorState()
            state.apply(tools: .failure(.timeout), nas: FleetMonitorParse.nas(Data(body.utf8)), now: now)
            return nasPresentation(state, now: now)
        }
        // 보고서 재현 본문 그대로: 수집 시각 없이 서버가 stale이라고 한 장애 기록 → 나이를 추측하지 않고 "오래된 장애 기록".
        let flagged = shown(#"{"schema":1,"reachable":false,"stale":true,"error":"ssh_timeout"}"#)
        precondition(flagged.word == "나스 연결 안 됨 · 오래된 장애 기록" && flagged.dimmed && flagged.tone == .error, "\(flagged)")
        precondition(!flagged.word.contains("수신 기준"))
        // 서버 stale + 수집 시각 있음(2분 전이어도 서버 신호가 이긴다) → 수집 기준 나이.
        let flaggedWithStamp = shown("""
        {"schema":1,"reachable":false,"stale":true,"error":"ssh_timeout","collected_at":\(nowSeconds - 120)}
        """)
        precondition(flaggedWithStamp.word == "나스 연결 안 됨 · 2분 전 기록" && flaggedWithStamp.dimmed, flaggedWithStamp.word)
        // 서버 신호 없이 수집 600초 초과도 묵은 장애 기록.
        let oldByAge = shown("""
        {"schema":1,"reachable":false,"error":"ssh_timeout","collected_at":\(nowSeconds - 601)}
        """)
        precondition(oldByAge.word == "나스 연결 안 됨 · 10분 전 기록" && oldByAge.dimmed, oldByAge.word)
        // 둘 다 아니면 지금의 장애.
        let current = shown("""
        {"schema":1,"reachable":false,"error":"ssh_timeout","collected_at":\(nowSeconds - 600)}
        """)
        precondition(current.word == "나스 연결 안 됨" && !current.dimmed, current.word)
        let currentNoStamp = shown(#"{"schema":1,"reachable":false,"error":"ssh_timeout"}"#)
        precondition(currentNoStamp.word == "나스 연결 안 됨" && !currentNoStamp.dimmed, currentNoStamp.word)
        // 도달한 응답도 같은 판정: 서버 stale + 수집 시각 2분 전 → 묵은 값(흐리게, 정상 색 아님).
        let reachableFlagged = shown("""
        {"schema":1,"reachable":true,"stale":true,"collected_at":\(nowSeconds - 120),"ssd":[{"name":"nvme0n1","temp_c":40}]}
        """)
        precondition(reachableFlagged.word == "갱신 지연 · 2분 전 값" && reachableFlagged.dimmed && reachableFlagged.tone == .wait,
                     reachableFlagged.word)
        print("✓ reviewRound3Freshness")
    }

    // MARK: 7g. PR #112 검토 3차 M1 — smart.available 자체와 빈 state는 건강 관측값이 아니다.
    static func reviewRound3Observation() {
        for disk in [#"{"name":"sda","smart":{"available":true}}"#, #"{"name":"sda","state":""}"#,
                     #"{"name":"sda","state":"","smart":{"available":true,"health":null}}"#] {
            var state = FleetMonitorState()
            state.apply(tools: .failure(.timeout),
                        nas: FleetMonitorParse.nas(Data(#"{"schema":1,"reachable":true,"disks":[\#(disk)]}"#.utf8)), now: now)
            let text = nasPresentation(state, now: now)
            precondition(text.summary == "나스 상태 모름" && text.word == "상태 모름" && text.tone == .off, "\(disk): \(text)")
            precondition(text.details.allSatisfy { !$0.contains("SMART 정상") }, "\(text.details)")
        }
        var smartOnly = FleetMonitorState()
        smartOnly.apply(tools: .failure(.timeout),
                        nas: FleetMonitorParse.nas(Data(#"{"schema":1,"reachable":true,"disks":[{"name":"sda","smart":{"available":true}}]}"#.utf8)),
                        now: now)
        precondition(nasPresentation(smartOnly, now: now).details.joined().contains("SMART 모름"),
                     "\(nasPresentation(smartOnly, now: now).details)")
        // 건강 값이 있으면 관측이다.
        var passed = FleetMonitorState()
        passed.apply(tools: .failure(.timeout),
                     nas: FleetMonitorParse.nas(Data(#"{"schema":1,"reachable":true,"disks":[{"name":"sda","smart":{"available":true,"health":"passed"}}]}"#.utf8)),
                     now: now)
        precondition(nasPresentation(passed, now: now).word == "정상", nasPresentation(passed, now: now).word)
        print("✓ reviewRound3Observation")
    }

    static func spin(_ done: () -> Bool) {
        let deadline = Date().addingTimeInterval(10)
        while !done(), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        precondition(done(), "timed out waiting")
    }

    // MARK: 7. 영어 문구에 한글이 없다.
    static func englishText() {
        L10n.language = .en
        defer { L10n.language = .ko }
        let rows = fleetToolRows(readyState(), now: now)
        let nas = nasPresentation(readyState(), now: now)
        precondition(nas.summary == "RAID rebuild 6.2% · ~15h · SSD 43°C · 1.3/14.6TB", nas.summary)
        let all = (rows.flatMap { [$0.name, $0.total, $0.breakdown, $0.meta, $0.word ?? ""] } + [nas.summary, nas.word, nas.note] + nas.details)
            .joined(separator: "\n")
        precondition(all.range(of: "[가-힣]", options: .regularExpression) == nil, all)
        precondition(rows[0].breakdown == "In 1.2M · Out 340K · Cache read 10.5M · write 300K", rows[0].breakdown)
        print("✓ englishText")
    }

    // MARK: 8. HTTP 클라이언트 — 5초 시간 제한, 1MiB 상한(받는 중에 끊는다), 리다이렉트 거부, 2xx만.
    static func client() {
        FleetStubProtocol.routes = [
            "/api/tokens": (200, tokensJSON(), nil),
            "/api/nas": (200, nasJSON(), nil),
        ]
        var result = run(FleetMonitorClient(base: URL(string: "http://stub.test:8791")!, configuration: stubConfiguration()))
        precondition((try? result.tools.get())?.count == 4, "\(result.tools)")
        precondition((try? result.nas.get())?.reachable == true, "\(result.nas)")
        precondition(FleetStubProtocol.seenURLs.contains("http://stub.test:8791/api/tokens?range=day"), "\(FleetStubProtocol.seenURLs)")

        FleetStubProtocol.routes = [
            "/api/tokens": (200, Data(repeating: 0x20, count: FleetMonitorParse.maxBytes + 10), nil),
            "/api/nas": (500, Data("{}".utf8), nil),
        ]
        result = run(FleetMonitorClient(base: URL(string: "http://stub.test:8791")!, configuration: stubConfiguration()))
        precondition(result.tools == .failure(.tooLarge), "\(result.tools)")
        precondition(result.nas == .failure(.httpStatus), "\(result.nas)")

        FleetStubProtocol.seenURLs = []
        FleetStubProtocol.routes = [
            "/api/tokens": (302, Data(), "http://elsewhere.test/api/tokens"),
            "/api/nas": (404, Data(), nil),
        ]
        result = run(FleetMonitorClient(base: URL(string: "http://stub.test:8791")!, configuration: stubConfiguration()))
        precondition(result.tools == .failure(.httpStatus), "redirect must not be followed: \(result.tools)")
        precondition(FleetStubProtocol.seenURLs.filter { URL(string: $0)?.host == "elsewhere.test" }.isEmpty,
                     "redirect target must not be requested: \(FleetStubProtocol.seenURLs)")
        precondition(FleetStubProtocol.seenURLs.contains("http://stub.test:8791/api/tokens?range=day"))
        precondition(FleetMonitorClient.timeout == 5)
        print("✓ client")
    }

    static func stubConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FleetStubProtocol.self]
        return configuration
    }

    static func run(_ client: FleetMonitorClient) -> FleetMonitorFetch {
        var out: FleetMonitorFetch?
        client.fetch { out = $0 }
        let deadline = Date().addingTimeInterval(10)
        while out == nil, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        guard let out else { preconditionFailure("client never completed") }
        return out
    }
}

final class FleetStubProtocol: URLProtocol {
    static var routes: [String: (Int, Data, String?)] = [:]
    static var seenURLs: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let url = request.url else { return }
        Self.seenURLs.append(url.absoluteString)
        let (status, body, location) = Self.routes[url.path] ?? (404, Data(), nil)
        var headers = ["Content-Type": "application/json"]
        if let location { headers["Location"] = location }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        if let location, let target = URL(string: location) {
            var redirected = URLRequest(url: target)
            redirected.httpMethod = "GET"
            client?.urlProtocol(self, wasRedirectedTo: redirected, redirectResponse: response)
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        // 큰 본문은 조각으로 보낸다(받는 중에 상한으로 끊는지 본다).
        var offset = 0
        while offset < body.count {
            let end = min(body.count, offset + 64 * 1024)
            client?.urlProtocol(self, didLoad: body.subdata(in: offset..<end))
            offset = end
        }
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
