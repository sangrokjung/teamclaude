import Cocoa

// 패널 셸(menubar/DESIGN.md "패널 구성"): 머리(제목·기준 시각·손볼 것 배지) + 탭 6개 + 본문 + 하단 동작 막대.
// 본문을 그리는 카드들은 각 파일에 있고, 여기는 셸과 탭·단축키 판정만 둔다(main.swift 없이 컴파일된다).

enum DashboardTab: Int, CaseIterable {
    case overview, claude, codex, burn, cli, model

    var title: String {
        switch self {
        case .overview: return L10n.tabOverview
        case .claude: return L10n.tabClaude
        case .codex: return L10n.tabCodex
        case .burn: return L10n.tabBurn
        case .cli: return L10n.tabCli
        case .model: return L10n.tabModel
        }
    }

    /// 숫자 키 1–6.
    var shortcutKey: String { "\(rawValue + 1)" }

    /// 스냅샷 파일 이름·출력에 쓰는 고정 id(언어와 무관).
    var id: String {
        switch self {
        case .overview: return "overview"
        case .claude: return "claude"
        case .codex: return "codex"
        case .burn: return "burn"
        case .cli: return "cli"
        case .model: return "model"
        }
    }

    /// 탭에 들어가는 대시보드 섹션 id(DashboardSection.id). 모든 섹션은 정확히 한 탭에 속한다.
    var sectionIDs: [String] {
        switch self {
        case .overview: return ["overview"]
        case .claude: return ["claude"]
        case .codex: return ["codex"]
        case .burn: return ["burn", "usage"]
        case .cli: return ["cli", "tools", "nas", "higgsfield", "vocabulary"]
        case .model: return ["model"]
        }
    }

    static func containing(section id: String) -> DashboardTab? {
        allCases.first { $0.sectionIDs.contains(id) }
    }
}

/// 패널 단축키(⌘K 동작 목록, R·⌘R 새로고침, 1–6 탭). 판정은 순수 함수이고, 키를 받는 쪽은 AppDelegate다.
/// esc는 메뉴가 스스로 닫히며 처리한다(닫힐 때 동작 목록도 닫는다).
enum DashboardShortcut: Equatable {
    case tab(DashboardTab)
    case refresh
    case toggleActions

    /// 메뉴 항목으로 등록할 키 등가 전부. resolve가 이 목록의 판정을 정한다.
    static let keyEquivalents: [(key: String, command: Bool)] =
        [("r", false), ("r", true), ("k", true)] + DashboardTab.allCases.map { ($0.shortcutKey, false) }

    static func resolve(characters: String, command: Bool, otherModifiers: Bool) -> DashboardShortcut? {
        let key = characters.lowercased()
        guard !otherModifiers else { return nil }
        if key == "r" { return .refresh }
        if command { return key == "k" ? .toggleActions : nil }
        if let number = Int(key), let tab = DashboardTab(rawValue: number - 1) { return .tab(tab) }
        return nil
    }
}

/// NSMenuItem.representedObject에 단축키 판정을 싣는 상자.
final class DashboardShortcutBox: NSObject {
    let shortcut: DashboardShortcut
    init(_ shortcut: DashboardShortcut) { self.shortcut = shortcut }
}

/// 하단 동작 목록의 한 항목. 현재 앱의 동작 행을 그대로 옮긴다(동작을 줄이지 않는다).
struct DashboardAction {
    enum Group { case refresh, account, app }
    let id: String
    let group: Group
    let title: String
    var detail: String
    var keys: [String] = []
    var danger = false
    /// true면 실행 뒤 메뉴를 닫는다. 로그인 시 열기처럼 결과를 그 자리에 보여 주는 항목은 false.
    var closesMenu = true
    let run: () -> String?
}

/// 패널 머리: 앱 표시 · 제목 · 기준 시각 · 손볼 것 배지, 그 아래 탭 세그먼트.
final class DashboardPanelHeaderView: NSView {
    static let preferredHeight: CGFloat = 96

    var selectedTab: DashboardTab = .overview { didSet { if oldValue != selectedTab { needsDisplay = true; updateAccessibility() } } }
    var stamp = "" { didSet { if oldValue != stamp { needsDisplay = true } } }
    var todoCount = 0 { didSet { if oldValue != todoCount { needsDisplay = true; updateAccessibility() } } }
    var onSelectTab: ((DashboardTab) -> Void)?
    var onBadge: (() -> Void)?

    private var badgeRect = NSRect.zero
    private var tabRects: [(DashboardTab, NSRect)] = []

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setAccessibilityElement(true)
        setAccessibilityRole(.tabGroup)
        updateAccessibility()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func updateAccessibility() {
        setAccessibilityLabel("\(L10n.panelTitle), \(selectedTab.title), \(L10n.todoBadge(todoCount))")
    }

    /// 탭 세그먼트 칸. draw·mouseDown이 같은 값을 쓴다.
    static func tabSegmentRects(width: CGFloat) -> [(DashboardTab, NSRect)] {
        let bar = NSRect(x: 16, y: 50, width: width - 32, height: 34)
        let inner = bar.insetBy(dx: 3, dy: 3)
        let segment = inner.width / CGFloat(DashboardTab.allCases.count)
        return DashboardTab.allCases.map { tab in
            (tab, NSRect(x: inner.minX + CGFloat(tab.rawValue) * segment, y: inner.minY, width: segment, height: inner.height))
        }
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if badgeRect.contains(point) { onBadge?(); return }
        if let hit = tabRects.first(where: { $0.1.contains(point) }) { onSelectTab?(hit.0); return }
        super.mouseDown(with: event)
    }

    override func draw(_ dirtyRect: NSRect) {
        TeamClaudePalette.sheet.setFill()
        bounds.fill()
        // 앱 표시 — 풀 용량 띠를 줄인 막대 셋.
        let glyph = NSRect(x: 16, y: 14, width: 22, height: 22)
        PanelDraw.fillRound(glyph, TeamClaudePalette.overlay, 6)
        PanelDraw.strokeRound(glyph, NSColor.white.withAlphaComponent(0.08), 6)
        for (index, (height, color)) in [(6.0, TeamClaudePalette.fg), (10.0, TeamClaudePalette.fg), (8.0, TeamClaudePalette.amber)].enumerated() {
            PanelDraw.fillRound(NSRect(x: glyph.minX + 5.5 + CGFloat(index) * 4, y: glyph.maxY - 5 - CGFloat(height),
                                       width: 3, height: CGFloat(height)), color.withAlphaComponent(0.9), 1)
        }
        let titleWidth = PanelDraw.text(L10n.panelTitle, 46, 16, TeamClaudePalette.panelTitleFont, TeamClaudePalette.fg)
        PanelDraw.text(stamp, 46 + titleWidth + 8, 18.5, TeamClaudePalette.microFont, TeamClaudePalette.fg3)

        badgeRect = .zero
        if todoCount > 0 {
            let label = L10n.todoBadge(todoCount)
            let w = PanelDraw.width(label, TeamClaudePalette.captionFont) + 26
            badgeRect = NSRect(x: bounds.width - 16 - w, y: 14, width: w, height: 22)
            PanelDraw.fillRound(badgeRect, TeamClaudePalette.amber.withAlphaComponent(0.10), 6)
            PanelDraw.dot(badgeRect.minX + 8, centerY: badgeRect.midY, TeamClaudePalette.amber)
            PanelDraw.text(label, badgeRect.minX + 19, badgeRect.minY + 3.5, TeamClaudePalette.captionFont, TeamClaudePalette.amber)
        }

        tabRects = Self.tabSegmentRects(width: bounds.width)
        if let first = tabRects.first?.1, let last = tabRects.last?.1 {
            let bar = NSRect(x: first.minX - 3, y: first.minY - 3, width: last.maxX - first.minX + 6, height: first.height + 6)
            PanelDraw.fillRound(bar, NSColor.white.withAlphaComponent(0.03), 9)
            PanelDraw.strokeRound(bar, TeamClaudePalette.line, 9)
        }
        for (tab, rect) in tabRects {
            let selected = tab == selectedTab
            if selected {
                PanelDraw.fillRound(rect, TeamClaudePalette.overlay, 7)
                PanelDraw.strokeRound(rect, NSColor.white.withAlphaComponent(0.08), 7)
            }
            let font = selected ? TeamClaudePalette.bodyMediumFont : TeamClaudePalette.bodyFont
            let w = PanelDraw.width(tab.title, font)
            PanelDraw.text(tab.title, rect.midX - w / 2, rect.midY - 8, font, selected ? TeamClaudePalette.fg : TeamClaudePalette.fg2)
        }
        PanelDraw.hairline(0, bounds.width, bounds.height - 1)
    }
}

/// 하단 동작 막대: 왼쪽은 지금 탭의 한 줄 요약, 오른쪽은 "새로고침 R"과 "동작 ⌘K".
/// 하단 막대 왼쪽에 잠깐 뜨는 처리 결과(구독 처리). 성공이면 "되돌리기"가 붙는다.
struct DashboardFooterNotice: Equatable {
    let text: String
    let failed: Bool
    let undo: Bool
}

final class DashboardPanelFooterView: NSView {
    static let preferredHeight: CGFloat = 44

    var context = "" { didSet { if oldValue != context { needsDisplay = true } } }
    /// 있으면 요약 대신 이 결과를 보인다(대시보드가 6초 뒤 지운다).
    var notice: DashboardFooterNotice? {
        didSet {
            guard oldValue != notice else { return }
            undoRect = .zero
            setAccessibilityValue(notice?.text)
            needsDisplay = true
        }
    }
    var onUndo: (() -> Void)?
    private(set) var undoRect = NSRect.zero
    var refreshDetail = "" { didSet { if oldValue != refreshDetail { toolTip = refreshDetail } } }
    var actionsOpen = false { didSet { if oldValue != actionsOpen { needsDisplay = true } } }
    var onRefresh: (() -> Void)?
    var onActions: (() -> Void)?
    /// 링크 버튼(links.json의 첫 항목). 비면 버튼을 그리지 않는다. 나머지는 동작 목록에 있다.
    var links: [DashboardLink] = [] {
        didSet {
            guard oldValue != links else { return }
            updateAccessibilityLabel()
            needsDisplay = true
        }
    }
    var onOpenLink: ((DashboardLink) -> Void)?

    private var refreshRect = NSRect.zero
    private var actionsRect = NSRect.zero
    private(set) var linkRect = NSRect.zero
    private var trackingAreaRef: NSTrackingArea?
    /// 링크 버튼 위 마우스(hover)·누르는 중(pressed). 다른 하단 버튼처럼 mouseDown에서 연다.
    private var linkHovered = false { didSet { if oldValue != linkHovered { needsDisplay = true } } }
    private var linkPressed = false { didSet { if oldValue != linkPressed { needsDisplay = true } } }

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setAccessibilityElement(true)
        setAccessibilityRole(.toolbar)
        updateAccessibilityLabel()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func updateAccessibilityLabel() {
        let link = links.first.map { "\($0.title), " } ?? ""
        setAccessibilityLabel("\(link)\(L10n.refresh) R, \(L10n.actions) ⌘K")
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingAreaRef { removeTrackingArea(trackingAreaRef) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(area)
        trackingAreaRef = area
    }

    override func mouseMoved(with event: NSEvent) {
        linkHovered = !linkRect.isEmpty && linkRect.contains(convert(event.locationInWindow, from: nil))
    }

    override func mouseExited(with event: NSEvent) { linkHovered = false; linkPressed = false }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        // 되돌리기가 먼저다. 링크 칸은 그 칸을 비켜 그리지만, 판정 순서로도 한 번 더 지킨다(검토 M2).
        if notice?.undo == true, undoRect.contains(point) { onUndo?(); return }
        if !linkRect.isEmpty, linkRect.contains(point), links.first != nil {
            // 메뉴 추적 중에는 mouseUp이 오지 않을 수 있다. 눌림을 보인 뒤 바로 연다(메뉴가 닫히며 상태도 사라진다).
            linkPressed = true
            displayIfNeeded()
            linkPressed = false
            if let link = links.first { onOpenLink?(link) }
            return
        }
        if refreshRect.contains(point) { onRefresh?(); return }
        if actionsRect.contains(point) { onActions?(); return }
        super.mouseDown(with: event)
    }

    override func draw(_ dirtyRect: NSRect) {
        TeamClaudePalette.sheet.setFill()
        bounds.fill()
        NSColor.black.withAlphaComponent(0.25).setFill()
        bounds.fill()
        PanelDraw.hairline(0, bounds.width, 0)
        let midY = bounds.midY
        let fg2 = TeamClaudePalette.fg2
        let font = NSFont.systemFont(ofSize: 12.5)

        // 오른쪽부터: [동작 ⌘ K]  |  [↻ 새로고침 R]
        var x = bounds.width - 6
        let actionKeys = ["⌘", "K"]
        let actionsWidth = 8 + PanelDraw.width(L10n.actions, font) + 8 + PanelDraw.keycapsWidth(actionKeys) + 8
        actionsRect = NSRect(x: x - actionsWidth, y: midY - 16, width: actionsWidth, height: 32)
        if actionsOpen { PanelDraw.fillRound(actionsRect, NSColor.white.withAlphaComponent(0.06), 8) }
        let actionsTextWidth = PanelDraw.text(L10n.actions, actionsRect.minX + 8, midY - 8, font, actionsOpen ? TeamClaudePalette.fg : fg2)
        PanelDraw.keycaps(actionKeys, actionsRect.minX + 16 + actionsTextWidth, centerY: midY, active: actionsOpen)
        x = actionsRect.minX - 6
        TeamClaudePalette.lineStrong.setFill()
        NSRect(x: x - 1, y: midY - 8, width: 1, height: 16).fill()
        x -= 6

        let refreshWidth = 8 + 14 + 8 + PanelDraw.width(L10n.refresh, font) + 8 + PanelDraw.keycapWidth("R") + 8
        refreshRect = NSRect(x: x - refreshWidth, y: midY - 16, width: refreshWidth, height: 32)
        let iconConfig = NSImage.SymbolConfiguration(pointSize: 11.5, weight: .medium)
            .applying(NSImage.SymbolConfiguration(paletteColors: [fg2]))
        if let icon = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: nil)?.withSymbolConfiguration(iconConfig) {
            let size = icon.size
            icon.draw(in: NSRect(x: refreshRect.minX + 8 + (14 - size.width) / 2, y: midY - size.height / 2,
                                 width: size.width, height: size.height),
                      from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        }
        let refreshTextWidth = PanelDraw.text(L10n.refresh, refreshRect.minX + 30, midY - 8, font, fg2)
        PanelDraw.keycap("R", refreshRect.minX + 38 + refreshTextWidth, centerY: midY)

        // 처리 결과의 "되돌리기" 칸을 먼저 잡는다. 링크 버튼(ghost: 바깥 화살표 · 제목)은 남은 폭에 맞춰 제목을 줄이고,
        // 너무 좁으면 처리 결과가 떠 있는 동안 숨긴다(검토 M2: 긴 제목이 되돌리기를 덮던 문제).
        let undoTitle = L10n.subActionUndo
        let undoWidth = notice?.undo == true ? ceil(PanelDraw.width(undoTitle, TeamClaudePalette.buttonFont)) + 20 : 0
        let noticeReserve: CGFloat = notice == nil ? 0
            : 30 + min(PanelDraw.width(notice?.text ?? "", TeamClaudePalette.legendFont), 120) + (undoWidth > 0 ? 8 + undoWidth : 0) + 12
        linkRect = .zero
        var contextRight = refreshRect.minX
        if let link = links.first {
            let rightEdge = refreshRect.minX - 8
            if let rect = Self.linkButtonRect(title: link.title, rightEdge: rightEdge, midY: midY, maxWidth: rightEdge - max(noticeReserve, 16)) {
                linkRect = rect.frame
                drawLinkButton(rect.title, in: linkRect)
                contextRight = linkRect.minX
            }
        }

        let contextMax = contextRight - 16 - 12
        if let notice {
            // 처리 결과: 점(성공 민트·실패 빨강) · 결과 문장 · "되돌리기" 테두리 버튼.
            let textMax = contextMax - 14 - (notice.undo ? undoWidth + 8 : 0)
            PanelDraw.dot(16, centerY: midY, notice.failed ? TeamClaudePalette.ember : TeamClaudePalette.mint)
            let textWidth = PanelDraw.text(PanelDraw.clipped(notice.text, TeamClaudePalette.legendFont, maxWidth: textMax), 30, midY - 7.5,
                                           TeamClaudePalette.legendFont, notice.failed ? TeamClaudePalette.ember : TeamClaudePalette.fg)
            if notice.undo {
                undoRect = NSRect(x: 30 + textWidth + 8, y: midY - 12, width: undoWidth, height: 24)
                PanelDraw.strokeRound(undoRect, TeamClaudePalette.graphite, 8)
                PanelDraw.text(undoTitle, undoRect.minX + 10, undoRect.minY + 4, TeamClaudePalette.buttonFont, TeamClaudePalette.fg)
            }
            return
        }
        PanelDraw.text(PanelDraw.clipped(context, TeamClaudePalette.legendFont, maxWidth: contextMax), 16, midY - 7.5,
                       TeamClaudePalette.legendFont, TeamClaudePalette.fg3)
    }
}

extension DashboardPanelFooterView {
    static let linkButtonHeight: CGFloat = 26
    static let linkIconWidth: CGFloat = 12

    /// 링크 버튼 칸과 그릴 제목. 제목은 buttonFont, 높이 26pt(DESIGN.md 버튼). maxWidth 안에 들지 않으면 제목을 줄이고,
    /// 줄여도 글자 몇 자가 안 들어가면 nil(그리지도 누르지도 않는다).
    static func linkButtonRect(title: String, rightEdge: CGFloat, midY: CGFloat,
                               maxWidth: CGFloat = .greatestFiniteMagnitude) -> (frame: NSRect, title: String)? {
        let chrome = 10 + linkIconWidth + 6 + 12
        let font = TeamClaudePalette.buttonFont
        guard maxWidth - chrome >= PanelDraw.width("가나…", font) else { return nil }
        let shown = PanelDraw.clipped(title, font, maxWidth: maxWidth - chrome)
        let width = chrome + ceil(PanelDraw.width(shown, font))
        return (NSRect(x: rightEdge - width, y: midY - linkButtonHeight / 2, width: width, height: linkButtonHeight), shown)
    }

    fileprivate func drawLinkButton(_ title: String, in rect: NSRect) {
        // 평소 테두리만, 마우스를 올리면 흰 6% 면, 누르는 동안 흰 10% 면.
        if linkPressed {
            PanelDraw.fillRound(rect, NSColor.white.withAlphaComponent(0.10), 8)
        } else if linkHovered {
            PanelDraw.fillRound(rect, NSColor.white.withAlphaComponent(0.06), 8)
        }
        PanelDraw.strokeRound(rect, linkHovered ? TeamClaudePalette.graphite : TeamClaudePalette.lineStrong, 8)
        let color = TeamClaudePalette.fg
        let config = NSImage.SymbolConfiguration(pointSize: 10.5, weight: .semibold)
            .applying(NSImage.SymbolConfiguration(paletteColors: [TeamClaudePalette.fg2]))
        if let icon = NSImage(systemSymbolName: "arrow.up.right", accessibilityDescription: nil)?.withSymbolConfiguration(config) {
            let size = icon.size
            icon.draw(in: NSRect(x: rect.minX + 10 + (Self.linkIconWidth - size.width) / 2, y: rect.midY - size.height / 2,
                                 width: size.width, height: size.height),
                      from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        }
        PanelDraw.text(title, rect.minX + 10 + Self.linkIconWidth + 6, rect.midY - 7.5, TeamClaudePalette.buttonFont, color)
    }
}

/// ⌘K 동작 목록. 하단 막대 위에 뜨고, 항목을 누르면 실행한다.
final class DashboardActionListView: NSView {
    static let width: CGFloat = 320
    static let rowHeight: CGFloat = 36
    static let groupHeadHeight: CGFloat = 26

    var actions: [DashboardAction] = [] { didSet { clampScrollOffset(); needsDisplay = true } }
    /// 목록이 패널보다 길 때 내려간 거리. 휠로 바꾸며 0...maxScrollOffset 안에 둔다(작은 패널에서도 마지막 행까지 누를 수 있게).
    private(set) var scrollOffset: CGFloat = 0 { didSet { if oldValue != scrollOffset { needsDisplay = true } } }
    var onRun: ((DashboardAction) -> Void)?
    private var rowRects: [(Int, NSRect)] = []
    private var hovered: Int? { didSet { if oldValue != hovered { needsDisplay = true } } }
    private var trackingAreaRef: NSTrackingArea?

    override var isFlipped: Bool { true }

    static func groupTitle(_ group: DashboardAction.Group) -> String {
        switch group {
        case .refresh: return L10n.actionGroupRefresh
        case .account: return L10n.actionGroupAccount
        case .app: return L10n.actionGroupApp
        }
    }

    static func preferredHeight(_ actions: [DashboardAction]) -> CGFloat {
        var height: CGFloat = 12
        var last: DashboardAction.Group?
        for action in actions {
            if action.group != last { height += groupHeadHeight; last = action.group }
            height += rowHeight
        }
        return height
    }

    /// 패널 안에서 목록 틀이 차지할 높이. 내용이 남은 공간보다 길면 남은 공간까지만 쓰고 나머지는 스크롤한다.
    static func frameHeight(contentHeight: CGFloat, panelHeight: CGFloat, footerHeight: CGFloat) -> CGFloat {
        let available = max(rowHeight + 12, panelHeight - footerHeight - 6 - 8)
        return min(contentHeight, available)
    }

    static func maxScrollOffset(contentHeight: CGFloat, viewHeight: CGFloat) -> CGFloat {
        max(0, contentHeight - viewHeight)
    }

    /// 그룹 제목과 행의 위치(스크롤 반영). 틀 밖으로 완전히 나간 행은 누를 수 없게 rows에서 뺀다.
    static func rowLayout(_ actions: [DashboardAction], offset: CGFloat, width: CGFloat, viewHeight: CGFloat)
        -> (heads: [(DashboardAction.Group, CGFloat)], rows: [(Int, NSRect)]) {
        var heads: [(DashboardAction.Group, CGFloat)] = []
        var rows: [(Int, NSRect)] = []
        var y: CGFloat = 6 - offset
        var last: DashboardAction.Group?
        for (index, action) in actions.enumerated() {
            if action.group != last {
                heads.append((action.group, y))
                y += groupHeadHeight
                last = action.group
            }
            let row = NSRect(x: 6, y: y, width: width - 12, height: rowHeight)
            if row.maxY > 0 && row.minY < viewHeight { rows.append((index, row)) }
            y += rowHeight
        }
        return (heads, rows)
    }

    private func clampScrollOffset() {
        let limit = Self.maxScrollOffset(contentHeight: Self.preferredHeight(actions), viewHeight: bounds.height)
        scrollOffset = min(max(0, scrollOffset), limit)
    }

    /// 휠·트랙패드로 목록을 내린다. 테스트와 접근성 경로도 이 함수로 스크롤한다.
    func scroll(by delta: CGFloat) {
        scrollOffset += delta
        clampScrollOffset()
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        clampScrollOffset()
    }

    override func scrollWheel(with event: NSEvent) {
        let step = event.hasPreciseScrollingDeltas ? event.scrollingDeltaY : event.scrollingDeltaY * 10
        scroll(by: -step)
        let point = convert(event.locationInWindow, from: nil)
        hovered = Self.rowLayout(actions, offset: scrollOffset, width: bounds.width, viewHeight: bounds.height).rows
            .first { $0.1.contains(point) }?.0
    }

    /// 눌린 지점의 동작 번호. 그리기 전에도 같은 배치로 판단한다(그린 결과에 기대지 않는다).
    func actionIndex(at point: NSPoint) -> Int? {
        Self.rowLayout(actions, offset: scrollOffset, width: bounds.width, viewHeight: bounds.height).rows
            .first { $0.1.contains(point) }?.0
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setAccessibilityElement(true)
        setAccessibilityRole(.list)
        setAccessibilityLabel(L10n.actions)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingAreaRef { removeTrackingArea(trackingAreaRef) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(area)
        trackingAreaRef = area
    }

    override func mouseMoved(with event: NSEvent) {
        hovered = actionIndex(at: convert(event.locationInWindow, from: nil))
    }

    override func mouseExited(with event: NSEvent) { hovered = nil }

    override func mouseDown(with event: NSEvent) {
        guard let index = actionIndex(at: convert(event.locationInWindow, from: nil)), actions.indices.contains(index) else { return }
        onRun?(actions[index])
    }

    func updateDetail(id: String, detail: String) {
        guard let index = actions.firstIndex(where: { $0.id == id }) else { return }
        actions[index].detail = detail
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.black.withAlphaComponent(0.45).setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1).offsetBy(dx: 0, dy: 3), xRadius: 11, yRadius: 11).fill()
        PanelDraw.fillRound(bounds, TeamClaudePalette.raised, 11)
        PanelDraw.strokeRound(bounds, TeamClaudePalette.lineStrong, 11)
        let layout = Self.rowLayout(actions, offset: scrollOffset, width: bounds.width, viewHeight: bounds.height)
        rowRects = layout.rows
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 10, yRadius: 10).addClip()
        for (group, headY) in layout.heads where headY + Self.groupHeadHeight > 0 && headY < bounds.height {
            PanelDraw.meta(Self.groupTitle(group), 16, headY + 8)
        }
        for (index, row) in layout.rows {
            let action = actions[index]
            let active = index == hovered
            if active { PanelDraw.fillRound(row, NSColor.white.withAlphaComponent(0.07), 8) }
            let titleColor = active ? (action.danger ? TeamClaudePalette.ember : TeamClaudePalette.fg) : TeamClaudePalette.fg2
            var right = row.maxX - 10
            if !action.keys.isEmpty {
                right -= PanelDraw.keycapsWidth(action.keys)
                PanelDraw.keycaps(action.keys, right, centerY: row.midY)
                right -= 8
            }
            if !action.detail.isEmpty {
                let detailFont = TeamClaudePalette.legendFont
                let detail = PanelDraw.clipped(action.detail, detailFont, maxWidth: 130)
                right = PanelDraw.right(detail, right, row.midY - 7.5, detailFont, TeamClaudePalette.fg3) - 10
            }
            let title = PanelDraw.clipped(action.title, TeamClaudePalette.bodyFont, maxWidth: right - row.minX - 10)
            PanelDraw.text(title, row.minX + 10, row.midY - 8, TeamClaudePalette.bodyFont, titleColor)
        }
    }
}

/// 그릴 데이터가 없는 탭의 빈 상태: 정보 표시 · 제목 · 무엇이 여기 올지.
final class PanelEmptyStateView: NSView {
    static let preferredHeight: CGFloat = 150
    var title = "" { didSet { needsDisplay = true; setAccessibilityLabel(title) } }
    var detail = "" { didSet { needsDisplay = true; setAccessibilityHelp(detail) } }
    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func draw(_ dirtyRect: NSRect) {
        let badge = NSRect(x: 16, y: 32, width: 32, height: 32)
        PanelDraw.fillRound(badge, TeamClaudePalette.overlay, 8)
        let mark = "i"
        let markFont = NSFont.systemFont(ofSize: 15, weight: .semibold)
        PanelDraw.text(mark, badge.midX - PanelDraw.width(mark, markFont) / 2, badge.minY + 7, markFont, TeamClaudePalette.fg2)
        PanelDraw.text(title, 16, 76, NSFont.systemFont(ofSize: 15, weight: .semibold), TeamClaudePalette.fg)
        PanelDraw.text(PanelDraw.clipped(detail, TeamClaudePalette.bodyFont, maxWidth: bounds.width - 32), 16, 100,
                       TeamClaudePalette.bodyFont, TeamClaudePalette.fg2)
    }
}
