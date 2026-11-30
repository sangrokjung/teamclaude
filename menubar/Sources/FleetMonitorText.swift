import Foundation

// 본체 대시보드 값(FleetMonitor.swift)을 화면 문구로 바꾼다. 그리기는 FleetMonitorView.swift가 한다.
// 상태는 색만으로 나누지 않는다: 정상이 아닌 줄에는 언제나 글자(기록 없음·갱신 지연·연결 안 됨 등)가 붙는다.

/// Double → Int. NaN·무한대·범위 밖 값은 범위 끝으로 묶는다(Int 변환은 범위 밖이면 프로세스가 죽는다).
func fleetClampedInt(_ value: Double, _ range: ClosedRange<Int>) -> Int {
    guard value.isFinite else { return value == .infinity ? range.upperBound : range.lowerBound }
    let rounded = value.rounded()
    if rounded <= Double(range.lowerBound) { return range.lowerBound }
    if rounded >= Double(range.upperBound) { return range.upperBound }
    return Int(rounded)
}

/// 지난 초(0 이상, 100년 상한).
func fleetSecondsSince(_ date: Date, now: Date) -> Int {
    fleetClampedInt(now.timeIntervalSince(date), 0...3_153_600_000)
}

/// 사용 비율 0~100(크기가 0이면 0).
func fleetPercent(used: Int, size: Int) -> Int {
    guard size > 0 else { return 0 }
    return fleetClampedInt(Double(used) / Double(size) * 100, 0...100)
}

/// 1.2K·340K·12.3M·1.4B. 100 미만은 소수 한 자리(".0"은 뗀다).
func fleetCompactCount(_ value: Int) -> String {
    let units: [(Double, String)] = [(1_000_000_000_000, "T"), (1_000_000_000, "B"), (1_000_000, "M"), (1_000, "K")]
    let number = Double(value)
    for (index, (scale, suffix)) in units.enumerated() where number >= scale {
        let scaled = number / scale
        let text = scaled < 100 ? String(format: "%.1f", scaled) : String(format: "%.0f", scaled)
        // 반올림으로 1000이 되면 한 단위 올린다(999,960 → 1.0M).
        if Double(text) ?? 0 >= 1000, index > 0 {
            let up = units[index - 1]
            return trimZero(String(format: "%.1f", number / up.0)) + up.1
        }
        return trimZero(text) + suffix
    }
    return "\(max(0, value))"
}

private func trimZero(_ text: String) -> String {
    text.hasSuffix(".0") ? String(text.dropLast(2)) : text
}

/// 바이트 → "1.3/14.6TB"의 한 칸. 1024 기준(df -h와 같은 값)이고 단위는 큰 쪽에 맞춘다.
private func fleetByteValue(_ bytes: Int, scale: Double) -> String {
    let value = Double(bytes) / scale
    return trimZero(value < 100 ? String(format: "%.1f", value) : String(format: "%.0f", value))
}

private func fleetByteScale(_ bytes: Int) -> (Double, String) {
    let tib = 1_099_511_627_776.0
    let gib = 1_073_741_824.0
    return Double(bytes) >= tib ? (tib, "TB") : (gib, "GB")
}

func fleetBytesPair(used: Int, size: Int) -> String {
    let (scale, unit) = fleetByteScale(size)
    return "\(fleetByteValue(used, scale: scale))/\(fleetByteValue(size, scale: scale))\(unit)"
}

func fleetBytes(_ bytes: Int) -> String {
    let (scale, unit) = fleetByteScale(bytes)
    return fleetByteValue(bytes, scale: scale) + unit
}

private let fleetClockFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "M/d HH:mm"
    return formatter
}()

private func fleetAgo(_ date: Date, now: Date) -> String {
    L10n.ago(L10n.duration(seconds: fleetSecondsSince(date, now: now)))
}

/// 남은 분 → "약 15시간"·"약 45분". 2시간 이상은 시간 단위로 반올림한다.
func fleetApproxMinutes(_ minutes: Double) -> String {
    let seconds = minutes >= 120 ? fleetClampedInt(minutes / 60, 0...1_000_000) * 3600 : fleetClampedInt(minutes, 0...1_000_000) * 60
    return L10n.fleetApprox(L10n.duration(seconds: max(60, seconds)))
}

func fleetFailureReason(_ failure: FleetFetchFailure, nas: Bool) -> String {
    switch failure {
    case .unreachable: return L10n.fleetFailureUnreachable
    case .timeout: return L10n.fleetFailureTimeout
    case .httpStatus: return L10n.fleetFailureHTTP
    case .tooLarge: return L10n.fleetFailureTooLarge
    case .corrupt: return L10n.fleetFailureCorrupt
    case .missingField: return nas ? L10n.fleetFailureMissingNas : L10n.fleetFailureMissingTools
    }
}

// MARK: - 도구별 토큰

struct FleetToolRow: Equatable {
    var name: String
    var total: String
    var breakdown: String
    var meta: String
    /// 정상이 아닐 때의 상태 글자. 정상이면 nil.
    var word: String?
    var tone: PanelTone
    /// 대시보드 조회가 실패해 앞선 값을 보이는 중.
    var dimmed: Bool
}

struct FleetNotice: Equatable {
    var text: String
    var tone: PanelTone
}

/// 값이 한 번이라도 왔으면 네 줄(빠진 도구는 "값 없음"), 아니면 빈 목록(머리 안내만 그린다).
func fleetToolRows(_ state: FleetMonitorState, now: Date) -> [FleetToolRow] {
    guard let tools = state.tools else { return [] }
    let dimmed = state.toolsFailure != nil
    return FleetToolKind.allCases.map { kind in
        guard let usage = tools.first(where: { $0.tool == kind }) else {
            return FleetToolRow(name: kind.displayName, total: StatusVocabulary.none, breakdown: "", meta: "",
                                word: L10n.fleetToolMissing, tone: .off, dimmed: dimmed)
        }
        var breakdown = L10n.fleetBreakdown(input: fleetCompactCount(usage.input), output: fleetCompactCount(usage.output),
                                            cacheRead: fleetCompactCount(usage.cacheRead), cacheWrite: fleetCompactCount(usage.cacheCreate))
        if let reasoning = usage.reasoning { breakdown += " · " + L10n.fleetReasoning(fleetCompactCount(reasoning)) }
        var meta: [String] = []
        if let last = usage.lastUsed { meta.append(L10n.fleetLastUsed(fleetAgo(last, now: now))) }
        meta.append(L10n.fleetCalls(usage.calls))
        let (word, tone): (String?, PanelTone) = {
            switch usage.state {
            case .ok: return (nil, .ready)
            case .unset: return (L10n.fleetToolUnset, .off)
            case .error: return (L10n.fleetToolError, .error)
            case .stale: return (L10n.fleetToolStale, .wait)
            }
        }()
        return FleetToolRow(name: kind.displayName, total: fleetCompactCount(usage.total), breakdown: breakdown,
                            meta: meta.joined(separator: " · "), word: word, tone: tone, dimmed: dimmed)
    }
}

/// 도구 표 위의 한 줄. 조회가 정상이면 nil.
func fleetToolsNotice(_ state: FleetMonitorState, now: Date) -> FleetNotice? {
    guard let failure = state.toolsFailure else { return nil }
    var parts = [L10n.fleetDisconnected, fleetFailureReason(failure, nas: false)]
    if state.tools != nil, let okAt = state.toolsOkAt {
        parts.append(L10n.fleetValueAge(L10n.duration(seconds: fleetSecondsSince(okAt, now: now))))
    }
    return FleetNotice(text: parts.joined(separator: " · "), tone: .wait)
}

/// 섹션 머리 오른쪽 요약.
func fleetToolsSummary(_ state: FleetMonitorState) -> String {
    guard let tools = state.tools else {
        return state.checkedAt == nil ? StatusVocabulary.checking : L10n.fleetDisconnectedShort
    }
    // 각 칸은 파서가 1e15 미만으로 묶었다. 그래도 더하기가 넘치지 않게 포화 합으로 센다.
    let sum = tools.reduce(0) { total, tool in
        let (added, overflow) = total.addingReportingOverflow(tool.total)
        return overflow ? Int.max : added
    }
    // 빠졌거나 해석하지 못한 도구는 0이 아니다. 하나도 없으면 합계를 숨기고, 일부면 "확인된 N/4개 도구 소계"다.
    let expected = FleetToolKind.allCases.count
    let total: String
    if tools.isEmpty {
        total = L10n.fleetToolMissing
    } else if tools.count < expected {
        total = L10n.fleetToolsSubtotal(known: tools.count, of: expected, value: fleetCompactCount(sum))
    } else {
        total = L10n.fleetTodayTotal(fleetCompactCount(sum))
    }
    return state.toolsFailure == nil ? total : "\(total) · \(L10n.fleetDisconnectedShort)"
}

// MARK: - 나스

struct NasPresentation: Equatable {
    /// 한 줄 요약("RAID 복제 6.2% · 약 15시간 · SSD 43℃ · 1.3/14.6TB").
    var summary: String
    /// 상태 글자(정상·RAID 복제 중·갱신 지연 N분·연결 안 됨 …).
    var word: String
    var tone: PanelTone
    /// 상태 글자 뒤 부가 설명(SMART 권한 없음 · 수집 시각).
    var note: String
    /// 펼쳤을 때의 줄.
    var details: [String]
    /// 값이 묵었거나 앞선 값이다.
    var dimmed: Bool
}

private func nasTemp(_ value: Double) -> String { L10n.fleetTemp(fleetClampedInt(value, -273...1000)) }

private func nasSmartText(_ smart: NasSmart) -> String {
    if smart.available {
        switch smart.health {
        case "failed": return L10n.nasSmartFailed
        case "passed":
            return smart.percentageUsed.map { "\(L10n.nasSmartPassed) · \(L10n.nasSmartWear($0))" } ?? L10n.nasSmartPassed
        default: return L10n.nasSmartUnknown
        }
    }
    switch smart.reason {
    case "needs_root": return L10n.nasSmartNeedsRoot
    case .some(let reason): return L10n.nasSmartUnreadable(reason)
    case .none: return L10n.nasSmartUnknown
    }
}

private func nasRaidSummary(_ raid: NasRaid) -> String {
    switch raid.state {
    case .rebuilding:
        var text = L10n.nasRaidRebuild(raid.progressPercent.map { String(format: "%.1f%%", $0) } ?? StatusVocabulary.none)
        if let eta = raid.etaMinutes { text += " · " + fleetApproxMinutes(eta) }
        return text
    case .degraded: return L10n.nasRaidPartial(up: raid.membersUp, total: raid.membersTotal)
    case .ok: return L10n.nasRaidOk(up: raid.membersUp, total: raid.membersTotal)
    }
}

private func nasRaidDetail(_ raid: NasRaid) -> String {
    var parts = ["\(raid.name) \(raid.level.uppercased())"]
    switch raid.state {
    case .rebuilding:
        parts.append(L10n.nasDetailRebuilding(raid.progressPercent.map { String(format: "%.1f%%", $0) } ?? StatusVocabulary.none))
        if let eta = raid.etaMinutes { parts.append(fleetApproxMinutes(eta)) }
        if let speed = raid.speedKBs { parts.append("\(fleetClampedInt(Double(speed) / 1024, 0...Int.max / 2))MB/s") }
    case .degraded: parts.append(L10n.nasDetailDegraded)
    case .ok: parts.append(L10n.nasOk)
    }
    parts.append(L10n.nasMembersUp(up: raid.membersUp, total: raid.membersTotal))
    return parts.joined(separator: " · ")
}

private func nasDeviceDetail(_ device: NasDevice, hdd: Bool) -> String {
    var parts = [hdd ? L10n.nasHdd(device.name) : "SSD \(device.name)"]
    if let size = device.sizeBytes { parts.append(fleetBytes(size)) }
    parts.append(device.tempC.map(nasTemp) ?? L10n.nasTempUnknown)
    parts.append(nasSmartText(device.smart))
    return parts.joined(separator: " · ")
}

/// 수집기 error 칸 → 글자. "query_failed:<이름>"은 그 조회만 실패했다는 뜻이고(그 칸만 비었다), 나머지는 종류 이름 그대로.
private func nasErrorText(_ error: String) -> String {
    let prefix = "query_failed:"
    if error.hasPrefix(prefix) { return L10n.nasQueryFailed(String(error.dropFirst(prefix.count))) }
    return L10n.nasErrorKind(error)
}

private func raidRank(_ raid: NasRaid) -> Int {
    switch raid.state {
    case .degraded: return 0
    case .rebuilding: return 1
    case .ok: return 2
    }
}

/// 수집 시각이 이보다 오래되면 서버 stale 신호가 없어도 묵은 값으로 본다(수집기 원본에는 stale 칸이 없다).
let nasStaleAfterSeconds = 600

/// 묵은 값이면 그 나이("25분"), 아니면 nil. 서버 stale과 collected_at 경과를 둘 다 본다.
func nasStaleAge(_ nas: NasStatus, now: Date) -> String? {
    guard nasIsStale(nas, now: now) else { return nil }
    return nas.collectedAt.map { L10n.duration(seconds: fleetSecondsSince($0, now: now)) } ?? ""
}

/// 묵은 값인가: 서버가 stale:true를 보냈거나 collected_at 경과가 600초를 넘었다. 도달 여부와 무관하게 한 번 판정한다.
func nasIsStale(_ nas: NasStatus, now: Date) -> Bool {
    nas.stale || (nas.collectedAt.map { fleetSecondsSince($0, now: now) > nasStaleAfterSeconds } ?? false)
}

/// 값의 나이. collected_at이 있으면 수집 기준이고, 없을 때만 마지막 수신 시각 기준이다(화면에 "수신 기준"이라고 밝힌다).
struct NasAge: Equatable {
    let seconds: Int
    let byReceipt: Bool
}

/// 도달 여부·전송 실패를 판정하기 전에 한 번 계산한다. 다음 폴링이 실패해도 수집 기준을 그대로 쓴다.
func nasAge(_ nas: NasStatus, receivedAt: Date?, now: Date) -> NasAge? {
    if let collected = nas.collectedAt { return NasAge(seconds: fleetSecondsSince(collected, now: now), byReceipt: false) }
    return receivedAt.map { NasAge(seconds: fleetSecondsSince($0, now: now), byReceipt: true) }
}

private func nasValueAgeText(_ age: NasAge) -> String {
    let duration = L10n.duration(seconds: age.seconds)
    return age.byReceipt ? L10n.fleetValueAgeReceived(duration) : L10n.fleetValueAge(duration)
}

/// 앞선 값을 보이는 중의 상태 글자: "연결 안 됨 · <이유> · N분 전 값".
private func nasCachedFailureWord(_ failure: FleetFetchFailure, age: NasAge?) -> String {
    var parts = [L10n.fleetDisconnectedShort, fleetFailureReason(failure, nas: true)]
    if let age { parts.append(nasValueAgeText(age)) }
    return parts.joined(separator: " · ")
}

/// 건강을 판정할 관측값이 있는 장치인가. 이름만 있거나 SMART를 못 읽었을 뿐이면 관측이 아니다.
/// smart.available 값 자체(읽을 수 있다는 사실)와 빈 state는 건강을 말하지 않으므로 세지 않는다.
private func nasDeviceObserved(_ device: NasDevice) -> Bool {
    device.tempC != nil || !(device.state ?? "").isEmpty || device.smart.health != nil || !device.partitions.isEmpty
}

/// 관측한 것이 하나라도 있는가. reachable=true여도 관측값이 없으면 건강을 말할 수 없다("상태 모름").
private func nasObserved(_ nas: NasStatus) -> Bool {
    !nas.raid.isEmpty || !nas.volumes.isEmpty || (nas.ssd + nas.disks).contains(where: nasDeviceObserved)
}

/// 한 줄 요약: 가장 나쁜 RAID · SSD 최고 온도 · 첫 볼륨 사용량.
private func nasSummaryLine(_ nas: NasStatus) -> String {
    guard nasObserved(nas) else { return L10n.nasUnknownSummary }
    var parts: [String] = []
    if let worst = nas.raid.min(by: { raidRank($0) < raidRank($1) }) { parts.append(nasRaidSummary(worst)) }
    if let hottest = nas.ssd.compactMap(\.tempC).max() { parts.append(L10n.nasSsdTemp(nasTemp(hottest))) }
    if let hottest = nas.disks.compactMap(\.tempC).max() { parts.append(L10n.nasHddTemp(nasTemp(hottest))) }
    if let volume = nas.volumes.first { parts.append(fleetBytesPair(used: volume.usedBytes, size: volume.sizeBytes)) }
    if parts.isEmpty { parts.append(L10n.nasDevicesSeen((nas.ssd + nas.disks).filter(nasDeviceObserved).count)) }
    return parts.joined(separator: " · ")
}

/// 상태 글자: 대시보드 끊김 > 관측 없음 > RAID 한쪽 빠짐 > SMART 이상 > 일부 조회 실패 > 갱신 지연 > 복제 중 > 정상.
private func nasStatusWord(_ nas: NasStatus, _ state: FleetMonitorState, staleAge: String?, now: Date) -> (String, PanelTone) {
    if let failure = state.nasFailure {
        return (nasCachedFailureWord(failure, age: nasAge(nas, receivedAt: state.nasOkAt, now: now)), .wait)
    }
    if !nasObserved(nas) { return (L10n.nasUnknown, .off) }
    let devices = nas.ssd + nas.disks
    if nas.raid.contains(where: { $0.state == .degraded }) { return (L10n.nasDegraded, .error) }
    if devices.contains(where: { $0.smart.available && $0.smart.health == "failed" }) { return (L10n.nasSmartFailed, .error) }
    if nas.error != nil { return (L10n.nasPartialFailure, .wait) }
    if let staleAge {
        return (staleAge.isEmpty ? L10n.fleetToolStale : "\(L10n.fleetToolStale) · \(L10n.fleetValueAge(staleAge))", .wait)
    }
    if nas.raid.contains(where: { $0.state == .rebuilding }) { return (L10n.nasRebuilding, .wait) }
    return (L10n.nasOk, .ready)
}

private func nasDetails(_ nas: NasStatus, collected: String?) -> [String] {
    var details = nas.raid.map(nasRaidDetail)
    details += nas.ssd.map { nasDeviceDetail($0, hdd: false) }
    details += nas.disks.map { nasDeviceDetail($0, hdd: true) }
    details += nas.volumes.map { volume in
        let percent = fleetPercent(used: volume.usedBytes, size: volume.sizeBytes)
        return "\(volume.mount) · \(fleetBytesPair(used: volume.usedBytes, size: volume.sizeBytes)) (\(percent)%)"
    }
    var footer: [String] = []
    if let collected { footer.append(collected) }
    if let uptime = nas.uptimeSeconds { footer.append(L10n.nasUptime(L10n.duration(seconds: uptime))) }
    if !footer.isEmpty { details.append(footer.joined(separator: " · ")) }
    return details
}

func nasPresentation(_ state: FleetMonitorState, now: Date) -> NasPresentation {
    guard let nas = state.nas else {
        if let failure = state.nasFailure {
            return NasPresentation(summary: "\(L10n.fleetDisconnected) · \(fleetFailureReason(failure, nas: true))",
                                   word: L10n.fleetDisconnectedShort, tone: .wait, note: "", details: [], dimmed: false)
        }
        return NasPresentation(summary: StatusVocabulary.checking, word: StatusVocabulary.checking, tone: .off,
                               note: "", details: [], dimmed: false)
    }
    let collected = nas.collectedAt.map { L10n.nasCollected(fleetClockFormatter.string(from: $0)) }

    // 나이와 신선도는 도달 여부·전송 실패로 나누기 전에 한 번 정한다.
    let age = nasAge(nas, receivedAt: state.nasOkAt, now: now)
    let stale = nasIsStale(nas, now: now)

    guard nas.reachable else {
        let summary = nas.error == "no_snapshot" ? L10n.nasNoSnapshot : L10n.nasNoAnswer(nas.error ?? StatusVocabulary.none)
        // 묵은 연결 실패 기록은 지금의 장애가 아니다. 수집 시각이 있으면 "N분 전 기록", 없으면 나이를 추측하지 않는다.
        let word: String
        let tone: PanelTone
        if let failure = state.nasFailure {
            word = nasCachedFailureWord(failure, age: age); tone = .wait
        } else if stale {
            let record = nas.collectedAt.map { L10n.nasRecordAge(L10n.duration(seconds: fleetSecondsSince($0, now: now))) }
                ?? L10n.nasOldOutageRecord
            word = "\(L10n.nasUnreachable) · \(record)"; tone = .error
        } else {
            word = L10n.nasUnreachable; tone = .error
        }
        return NasPresentation(summary: summary, word: word, tone: tone, note: collected ?? "", details: [],
                               dimmed: state.nasFailure != nil || stale)
    }

    let staleAge = stale ? nasStaleAge(nas, now: now) : nil
    let (word, tone) = nasStatusWord(nas, state, staleAge: staleAge, now: now)
    var note: [String] = []
    // 묵은 값인데 상태 글자가 그 사실을 말하지 않으면(RAID 한쪽 빠짐 등) 부가 설명 맨 앞에 나이를 둔다.
    if let staleAge, !staleAge.isEmpty, !word.hasPrefix(L10n.fleetToolStale), state.nasFailure == nil {
        note.append(L10n.fleetValueAge(staleAge))
    }
    if let error = nas.error { note.append(nasErrorText(error)) }
    if (nas.ssd + nas.disks).contains(where: { !$0.smart.available && $0.smart.reason == "needs_root" }) {
        note.append(L10n.nasSmartNeedsRoot)
    }
    if let collected { note.append(collected) }

    return NasPresentation(summary: nasSummaryLine(nas), word: word, tone: tone, note: note.joined(separator: " · "),
                           details: nasDetails(nas, collected: collected), dimmed: staleAge != nil || state.nasFailure != nil)
}

/// 나스 섹션 머리 오른쪽 요약 = 상태 글자.
func fleetNasSummary(_ state: FleetMonitorState, now: Date = Date()) -> String {
    nasPresentation(state, now: now).word
}
