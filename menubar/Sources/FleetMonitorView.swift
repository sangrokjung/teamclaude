import Cocoa

// CLI 탭의 두 섹션: "도구별 토큰 · 오늘"(Claude Code·Codex·Grok·Antigravity 한 줄씩)과 "나스 저장장치"
// (한 줄 요약, 누르면 세부). 값과 문구는 FleetMonitorText.swift가 만들고 여기서는 그리기만 한다.
// 상태는 점 색과 글자를 함께 쓴다. 앞선 값을 보이는 중이면 값을 fg3로 흐리게 그린다(menubar/DESIGN.md).

private let fleetTotalFont = NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .semibold)

/// 폭을 넘는 글자는 시스템 말줄임(byTruncatingTail)으로 한 번에 그린다. 그린 폭(최대 maxWidth)을 돌려준다.
@discardableResult
private func fleetDrawTruncated(_ value: String, _ x: CGFloat, _ y: CGFloat, _ font: NSFont, _ color: NSColor, maxWidth: CGFloat) -> CGFloat {
    guard maxWidth > 0, !value.isEmpty else { return 0 }
    let style = NSMutableParagraphStyle()
    style.lineBreakMode = .byTruncatingTail
    let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color, .paragraphStyle: style]
    let height = ceil(font.ascender - font.descender + font.leading) + 2
    (value as NSString).draw(with: NSRect(x: x, y: y, width: maxWidth, height: height),
                             options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: attributes, context: nil)
    return min(PanelDraw.width(value, font), maxWidth)
}

final class FleetToolsView: NSView {
    static let rowHeight: CGFloat = 40
    static let noticeHeight: CGFloat = 26
    static let inset: CGFloat = 16

    var state: FleetMonitorState? {
        didSet { if state != oldValue { refreshAccessibility(); needsDisplay = true } }
    }
    /// 스냅샷·테스트가 시각을 고정한다.
    var now: () -> Date = Date.init
    override var isFlipped: Bool { true }

    /// 설정이 없으면(state nil) 0 — 섹션을 숨긴다.
    static func preferredHeight(_ state: FleetMonitorState?, now: Date = Date()) -> CGFloat {
        guard let state else { return 0 }
        let rows = fleetToolRows(state, now: now)
        let notice = rows.isEmpty || fleetToolsNotice(state, now: now) != nil ? noticeHeight : 0
        return notice + CGFloat(rows.count) * rowHeight + 4
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel(L10n.sectionFleetTools)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func refreshAccessibility() {
        guard let state else { return }
        let rows = fleetToolRows(state, now: now()).map { row in
            [row.name, row.total, row.word, row.breakdown, row.meta].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
        }
        let notice = fleetToolsNotice(state, now: now())?.text ?? (rows.isEmpty ? StatusVocabulary.checking : nil)
        setAccessibilityValue(([notice].compactMap { $0 } + rows).joined(separator: "; "))
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let state else { return }
        let now = self.now()
        let left = Self.inset
        let right = bounds.width - Self.inset
        var y: CGFloat = 0
        let rows = fleetToolRows(state, now: now)
        if let notice = fleetToolsNotice(state, now: now) {
            drawNotice(notice.text, tone: notice.tone, y: y, left: left, right: right)
            y += Self.noticeHeight
        } else if rows.isEmpty {
            drawNotice(StatusVocabulary.checking, tone: .off, y: y, left: left, right: right)
            y += Self.noticeHeight
        }
        for (index, row) in rows.enumerated() {
            if index > 0 { PanelDraw.hairline(left, right, y) }
            drawRow(row, y: y, left: left, right: right)
            y += Self.rowHeight
        }
    }

    private func drawNotice(_ text: String, tone: PanelTone, y: CGFloat, left: CGFloat, right: CGFloat) {
        PanelDraw.dot(left, centerY: y + 11, tone.color)
        fleetDrawTruncated(text, left + 14, y + 3, TeamClaudePalette.captionFont, TeamClaudePalette.fg2, maxWidth: right - left - 14)
    }

    private func drawRow(_ row: FleetToolRow, y: CGFloat, left: CGFloat, right: CGFloat) {
        let valueColor = row.dimmed ? TeamClaudePalette.fg3 : TeamClaudePalette.fg
        PanelDraw.dot(left, centerY: y + 12, row.tone.color)
        PanelDraw.text(row.name, left + 14, y + 4, TeamClaudePalette.bodyMediumFont, valueColor)
        PanelDraw.right(row.total, right, y + 4, fleetTotalFont, valueColor)

        // 둘째 줄: 왼쪽 입력·출력·캐시, 오른쪽 상태 글자 · 마지막 사용 · 호출 수.
        let lineY = y + 22
        var metaLeft = right
        if !row.meta.isEmpty {
            metaLeft = PanelDraw.right(row.meta, right, lineY, TeamClaudePalette.legendFont, TeamClaudePalette.fg3)
        }
        if let word = row.word {
            let gap: CGFloat = row.meta.isEmpty ? 0 : 8
            metaLeft = PanelDraw.right(word, metaLeft - gap, lineY, TeamClaudePalette.legendMediumFont,
                                       row.tone == .off ? TeamClaudePalette.fg2 : row.tone.color)
        }
        let room = metaLeft - 12 - (left + 14)
        if !row.breakdown.isEmpty, room > 24 {
            fleetDrawTruncated(row.breakdown, left + 14, lineY, TeamClaudePalette.legendFont, TeamClaudePalette.fg3, maxWidth: room)
        }
    }
}

final class NasStatusView: NSView {
    static let summaryHeight: CGFloat = 44
    static let detailLineHeight: CGFloat = 18
    static let inset: CGFloat = 16

    var state: FleetMonitorState? {
        didSet { if state != oldValue { refreshAccessibility(); needsDisplay = true } }
    }
    var expanded = false {
        didSet { if expanded != oldValue { refreshAccessibility(); needsDisplay = true } }
    }
    /// 요약 줄을 누르면 부른다. 소유자가 expanded를 바꾸고 높이를 다시 잡는다.
    var onToggle: (() -> Void)?
    var now: () -> Date = Date.init
    override var isFlipped: Bool { true }

    static func preferredHeight(_ state: FleetMonitorState?, expanded: Bool, now: Date = Date()) -> CGFloat {
        guard let state else { return 0 }
        let details = nasPresentation(state, now: now).details
        guard expanded, !details.isEmpty else { return summaryHeight }
        return summaryHeight + 8 + CGFloat(details.count) * detailLineHeight + 4
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(L10n.sectionNas)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func refreshAccessibility() {
        guard let state else { return }
        let text = nasPresentation(state, now: now())
        var parts = [text.summary, text.word, text.note].filter { !$0.isEmpty }
        if expanded { parts += text.details }
        setAccessibilityValue(parts.joined(separator: "; "))
        setAccessibilityExpanded(expanded)
    }

    override func accessibilityPerformPress() -> Bool {
        guard let state, !nasPresentation(state, now: now()).details.isEmpty else { return false }
        onToggle?()
        return true
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard point.y <= Self.summaryHeight, let state, !nasPresentation(state, now: now()).details.isEmpty else {
            super.mouseDown(with: event)
            return
        }
        onToggle?()
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let state else { return }
        let text = nasPresentation(state, now: now())
        let left = Self.inset
        let right = bounds.width - Self.inset
        let valueColor = text.dimmed ? TeamClaudePalette.fg3 : TeamClaudePalette.fg
        let toggle = text.details.isEmpty ? nil : (expanded ? L10n.nasDetailsClose : L10n.nasDetailsOpen)

        PanelDraw.dot(left, centerY: 12, text.tone.color)
        var summaryRight = right
        if let toggle {
            summaryRight = PanelDraw.right(toggle, right, 5, TeamClaudePalette.captionFont, TeamClaudePalette.fg2) - 10
        }
        fleetDrawTruncated(text.summary, left + 14, 4, TeamClaudePalette.bodyFont, valueColor, maxWidth: summaryRight - (left + 14))

        // 둘째 줄: 상태 글자(톤 색) · 부가 설명(fg3).
        let wordColor = text.tone == .off || text.tone == .ready ? TeamClaudePalette.fg2 : text.tone.color
        let wordWidth = fleetDrawTruncated(text.word, left + 14, 23, TeamClaudePalette.legendMediumFont, wordColor,
                                           maxWidth: right - left - 14)
        if !text.note.isEmpty {
            let x = left + 14 + wordWidth + 6
            let note = "· " + text.note
            fleetDrawTruncated(note, x, 23, TeamClaudePalette.legendFont, TeamClaudePalette.fg3, maxWidth: right - x)
        }

        guard expanded, !text.details.isEmpty else { return }
        PanelDraw.hairline(left, right, Self.summaryHeight)
        var y = Self.summaryHeight + 8
        for line in text.details {
            fleetDrawTruncated(line, left + 14, y, TeamClaudePalette.legendFont, text.dimmed ? TeamClaudePalette.fg3 : TeamClaudePalette.fg2, maxWidth: right - (left + 14))
            y += Self.detailLineHeight
        }
    }
}
