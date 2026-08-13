import Foundation
import XCTest
@testable import MenuBarApp

final class ControlClientTests: XCTestCase {
    func testParsesOnlyTheFourSupportedStatusLabels() throws {
        // Break caught: menu text drifting from the four user-facing states.
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"connected"}"#.utf8)), .connected)
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"paused"}"#.utf8)), .paused)
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"feishu_disconnected"}"#.utf8)), .feishuDisconnected)
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"codex_unavailable"}"#.utf8)), .codexUnavailable)
        XCTAssertThrowsError(try BridgeMenuStatus.parse(Data(#"{"state":"unknown"}"#.utf8)))
    }

    func testMenuActionsMapToControlCLIWithoutCredentials() throws {
        // Break caught: passing App Secret to the menu process or invoking the wrong control operation.
        XCTAssertEqual(ControlClient.arguments(for: .pause), ["pause", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .resume), ["resume", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .projectSettings), ["project"])
        XCTAssertEqual(ControlClient.arguments(for: .permissionSettings), ["project", "--permissions"])
        XCTAssertEqual(ControlClient.arguments(for: .replaceBot), ["replace-bot"])
        XCTAssertEqual(ControlClient.arguments(for: .redactedLogs), ["doctor", "--logs", "--redacted"])
        XCTAssertFalse(ControlClient.arguments(for: .replaceBot).joined().localizedCaseInsensitiveContains("secret"))
    }
}
