import AppKit
import Foundation
import XCTest
@testable import MenuBarApp

final class ControlClientTests: XCTestCase {
    func testParsesSupportedStatusLabelsAndLocalBridgeFailure() throws {
        // Break caught: menu text drifting from the four user-facing states.
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"connected"}"#.utf8)), .connected)
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"paused"}"#.utf8)), .paused)
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"feishu_disconnected"}"#.utf8)), .feishuDisconnected)
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"codex_unavailable"}"#.utf8)), .codexUnavailable)
        XCTAssertEqual(try BridgeMenuStatus.parse(Data(#"{"state":"bridge_unavailable"}"#.utf8)), .bridgeUnavailable)
        XCTAssertThrowsError(try BridgeMenuStatus.parse(Data(#"{"state":"unknown"}"#.utf8)))
    }

    func testParsesProjectListWithoutExposingCredentials() throws {
        let list = try ProjectList.parse(Data(#"{"projects":[{"threadId":"thr-1","chatId":"oc-1","name":"项目 | 任务","accessMode":"workspace-write"}]}"#.utf8))
        XCTAssertEqual(list.projects.first?.displayName, "项目 | 任务（工作区写入）")
    }

    func testMenuActionsMapToControlCLIWithoutCredentials() throws {
        // Break caught: passing App Secret to the menu process or invoking the wrong control operation.
        XCTAssertEqual(ControlClient.arguments(for: .pause), ["pause", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .resume), ["resume", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .replaceBot), ["replace-bot"])
        XCTAssertEqual(ControlClient.arguments(for: .redactedLogs), ["doctor", "--logs", "--redacted"])
        XCTAssertEqual(ControlClient.arguments(for: .notification(.smart)), ["notification", "smart", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .notification(.always)), ["notification", "always", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .notification(.never)), ["notification", "never", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .authorizeUser), ["authorize-user", "--json"])
        XCTAssertFalse(ControlClient.arguments(for: .replaceBot).joined().localizedCaseInsensitiveContains("secret"))
    }

    func testParsesTheThreeUserSelectableNotificationModes() throws {
        XCTAssertEqual(try NotificationPreference.parse(Data(#"{"mode":"smart"}"#.utf8)).mode, .smart)
        XCTAssertEqual(try NotificationPreference.parse(Data(#"{"mode":"always"}"#.utf8)).mode, .always)
        XCTAssertEqual(try NotificationPreference.parse(Data(#"{"mode":"never"}"#.utf8)).mode, .never)
        XCTAssertThrowsError(try NotificationPreference.parse(Data(#"{"mode":"locked_only"}"#.utf8)))
    }

    func testSetupPayloadTravelsOnlyThroughStandardInput() throws {
        // Break caught: a phone number leaking into argv or being omitted from the protected stdin payload.
        let payload = SetupPayload(appId: "cli-app", appSecret: "secret-value", mobile: "13800138000")
        let invocation = try ControlClient.setupInvocation(for: payload)

        XCTAssertEqual(invocation.arguments, ["setup", "--json-stdin"])
        XCTAssertFalse(invocation.arguments.joined().contains("secret-value"))
        XCTAssertFalse(invocation.arguments.joined().contains("13800138000"))
        XCTAssertEqual(try JSONDecoder().decode(SetupPayload.self, from: invocation.standardInput), payload)
    }

    func testUnconfiguredStatusAutoPresentsSetupAndConfiguredStatusDoesNot() throws {
        // Break caught: first launch remaining invisible, or repeatedly opening setup after a successful binding.
        XCTAssertTrue(SetupPresentationState.shouldAutoPresent(SetupStatus(configured: false)))
        XCTAssertFalse(SetupPresentationState.shouldAutoPresent(SetupStatus(configured: true)))
        XCTAssertEqual(try SetupStatus.parse(Data(#"{"configured":false}"#.utf8)), SetupStatus(configured: false))
    }

    func testPresentationStatePreventsDuplicateSubmissionAndClearsSensitiveFieldsOnSuccess() {
        // Break caught: two setup processes racing, or native fields retaining a promoted Secret or phone number.
        var state = SetupPresentationState(appSecret: "secret-value", mobile: "13800138000")
        XCTAssertTrue(state.beginSubmission())
        XCTAssertFalse(state.beginSubmission())
        state.finishSubmission(succeeded: true)
        XCTAssertFalse(state.isSubmitting)
        XCTAssertEqual(state.appSecret, "")
        XCTAssertEqual(state.mobile, "")
    }

    func testPresentationStateRetainsFieldsForRetryAfterFailure() {
        // Break caught: a validation failure discarding the form before the user can correct it.
        var state = SetupPresentationState(appSecret: "secret-value", mobile: "13800138000")
        XCTAssertTrue(state.beginSubmission())
        state.finishSubmission(succeeded: false)
        XCTAssertFalse(state.isSubmitting)
        XCTAssertEqual(state.appSecret, "secret-value")
        XCTAssertEqual(state.mobile, "13800138000")
    }

    func testIncompleteSetupPayloadUsesTheFixedRedactedFailureMessage() {
        // Break caught: local validation exposing a different error than a failed phone binding.
        let incomplete = SetupPayload(appId: "cli-app", appSecret: "secret-value", mobile: "")

        XCTAssertEqual(SetupPresentationState.validationFailureMessage(for: incomplete), SetupPresentationState.setupFailureMessage)
        XCTAssertEqual(SetupPresentationState.setupFailureMessage, "验证失败，请检查手机号、应用权限和数据范围后重试。")
    }

    func testStandardEditingMenuRoutesCommandPasteToNativeFields() throws {
        // Break caught: the accessory menu app swallowing Command-V in App ID, Secret, and phone fields.
        let menu = EditingMenuFactory.make()
        let editMenu = try XCTUnwrap(menu.items.first?.submenu)
        let paste = try XCTUnwrap(editMenu.items.first(where: { $0.action == #selector(NSText.paste(_:)) }))
        XCTAssertEqual(paste.keyEquivalent, "v")
        XCTAssertEqual(paste.keyEquivalentModifierMask, .command)
    }
}
