#!/bin/bash
# cc-menubar 빌드 스크립트
# swiftc로 메뉴바 앱 바이너리 컴파일

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="$SCRIPT_DIR/.build"
BINARY="$BUILD_DIR/cc-menubar"
SOURCES=("$SCRIPT_DIR"/Sources/*.swift)

echo "▶ cc-menubar 빌드 시작..."
echo "  소스: ${SOURCES[*]}"
echo "  출력: $BINARY"

mkdir -p "$BUILD_DIR"
if [ "${CC_MENUBAR_SKIP_TESTS:-0}" != "1" ]; then
    bash "$SCRIPT_DIR/run-tests.sh"
fi
if command -v git >/dev/null 2>&1; then
    DIRTY="$(git -C "$SCRIPT_DIR" status --porcelain -- Sources 2>/dev/null | wc -l | tr -d ' ')"
    if [ "${DIRTY:-0}" != "0" ]; then
        echo "⚠ 미커밋 소스 ${DIRTY}개 파일로 빌드합니다. 배포 전 커밋하세요."
    fi
fi

CANDIDATE="$(mktemp "$BUILD_DIR/cc-menubar.XXXXXX")"
trap 'rm -f "$CANDIDATE"' EXIT

swiftc \
    -j 1 \
    -num-threads 1 \
    -O \
    -framework Cocoa \
    -framework Foundation \
    -target arm64-apple-macosx13.0 \
    "${SOURCES[@]}" \
    -o "$CANDIDATE"

chmod +x "$CANDIDATE"
if [ "${CC_MENUBAR_SKIP_SNAPSHOT:-0}" != "1" ]; then
    # mv 전에 후보 바이너리로 스모크. 실패하면 set -e가 멈추고 trap이 후보를 지워 기존 바이너리가 남는다.
    CC_MENUBAR_BINARY="$CANDIDATE" python3 "$SCRIPT_DIR/Tests/snapshot_test_teamclaude_table.py"
    # 도구가 하나도 없는 빈 HOME에서 카드마다 미설치 안내가 그려지는지(외부 배포 A1).
    CC_MENUBAR_BINARY="$CANDIDATE" python3 "$SCRIPT_DIR/Tests/snapshot_test_empty_home.py"
    # 영어 화면에 한글 0자, 한국어 화면은 A안 문구(외부 배포 A5).
    CC_MENUBAR_BINARY="$CANDIDATE" python3 "$SCRIPT_DIR/Tests/snapshot_test_locale.py"
    # 머신 줄 픽스처(fleetUsage): 정상은 렌더, 깨진 값은 비정상 종료.
    CC_MENUBAR_BINARY="$CANDIDATE" python3 "$SCRIPT_DIR/Tests/snapshot_test_fleet_fixture.py"
    # CLI 탭 Grok·agy 머신 표(cliFleet·cliLocal)와 하단 링크 버튼(links).
    CC_MENUBAR_BINARY="$CANDIDATE" python3 "$SCRIPT_DIR/Tests/snapshot_test_cli_fleet.py"
    # CLI 탭 도구별 토큰·나스 저장장치(fleetMonitor): 정상·펼침·연결 안 됨·앞선 값·설정 없음·영어.
    CC_MENUBAR_BINARY="$CANDIDATE" python3 "$SCRIPT_DIR/Tests/snapshot_test_fleet_monitor.py"
fi
mv -f "$CANDIDATE" "$BINARY"

echo ""
echo "✅ 빌드 완료"
echo "  바이너리: $BINARY"
echo "  크기: $(du -sh "$BINARY" | cut -f1)"
echo ""
echo "실행 방법:"
echo "  $BINARY &"
echo ""
echo "LaunchAgent 등록 방법:"
echo "  launchctl load ~/Library/LaunchAgents/com.qjc.cc-menubar.plist"
