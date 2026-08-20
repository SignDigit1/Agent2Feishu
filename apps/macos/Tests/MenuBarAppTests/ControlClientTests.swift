import AppKit
import Foundation
import XCTest
@testable import MenuBarApp

final class ControlClientTests: XCTestCase {
    func testNativeFolderPreflightUsesTheAppProcessAndClassifiesProtectedDirectories() throws {
        var visited: [String] = []
        let result = FolderPermissionPreflight.check(
            homeDirectory: URL(fileURLWithPath: "/Users/test"),
            readDirectory: { url in
                visited.append(url.path)
                if url.lastPathComponent == "Documents" {
                    throw CocoaError(.fileReadNoPermission)
                }
                if url.lastPathComponent == "Downloads" {
                    throw CocoaError(.fileNoSuchFile)
                }
            }
        )

        XCTAssertEqual(visited, ["/Users/test/Desktop", "/Users/test/Documents", "/Users/test/Downloads"])
        XCTAssertEqual(result.folders, [
            .init(id: "desktop", name: "桌面", status: "granted"),
            .init(id: "documents", name: "文稿", status: "denied"),
            .init(id: "downloads", name: "下载", status: "unavailable"),
        ])
        XCTAssertFalse(result.allGranted)
    }

    func testAppRuntimeRecognizesTheBridgeModeWithoutStartingTheMenuUI() {
        XCTAssertEqual(
            CodexFeishuAppRuntime.bridgeInvocation(arguments: ["app", "/runtime/node", "/runtime/bridge.cjs"]),
            .init(runtimePath: "/runtime/node", scriptPath: "/runtime/bridge.cjs")
        )
        XCTAssertNil(CodexFeishuAppRuntime.bridgeInvocation(arguments: ["app"]))
        XCTAssertNil(CodexFeishuAppRuntime.bridgeInvocation(arguments: ["app", "/runtime/node"]))
    }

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
        XCTAssertEqual(ControlClient.arguments(for: .notification(.smart)), ["notification", "smart", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .notification(.always)), ["notification", "always", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .notification(.never)), ["notification", "never", "--json"])
        XCTAssertEqual(ControlClient.arguments(for: .authorizeUser), ["authorize-user", "--json"])
    }

    func testParsesFolderPermissionPreflightWithoutDirectoryContents() throws {
        let result = try FolderPermissionPreflight.parse(Data(#"{"folders":[{"id":"desktop","name":"桌面","status":"granted"},{"id":"documents","name":"文稿","status":"denied"}],"allGranted":false}"#.utf8))
        XCTAssertFalse(result.allGranted)
        XCTAssertEqual(result.deniedNames, ["文稿"])
        XCTAssertTrue(result.shouldNotifyOnLaunch)

        let granted = try FolderPermissionPreflight.parse(Data(#"{"folders":[{"id":"desktop","name":"桌面","status":"granted"}],"allGranted":true}"#.utf8))
        XCTAssertFalse(granted.shouldNotifyOnLaunch)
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

    func testSetupCheckKeepsSecretOutOfArgumentsAndParsesGuidedActions() throws {
        let payload = SetupCheckPayload(appId: "cli-app", appSecret: "secret-value")
        let invocation = try ControlClient.setupCheckInvocation(for: payload)

        XCTAssertEqual(invocation.arguments, ["setup", "--check-json-stdin"])
        XCTAssertFalse(invocation.arguments.joined().contains("secret-value"))
        XCTAssertEqual(try JSONDecoder().decode(SetupCheckPayload.self, from: invocation.standardInput), payload)

        let guide = try SetupGuide.parse(Data(#"{"validated":true,"checks":[{"id":"credentials","status":"passed","title":"应用凭证与机器人","detail":"已验证","actionTitle":null,"actionUrl":null},{"id":"events","status":"warning","title":"事件与回调","detail":"缺少可选事件","actionTitle":"查看事件","actionUrl":"https://open.feishu.cn/app/cli-app/event"},{"id":"permissions","status":"missing","title":"应用权限","detail":"缺少权限","actionTitle":"去配置","actionUrl":"https://open.feishu.cn/app/cli-app/auth"}]}"#.utf8))
        XCTAssertTrue(guide.validated)
        XCTAssertTrue(guide.hasBlockingIssues)
        XCTAssertEqual(guide.checks.map(\.status), [.passed, .warning, .missing])
        XCTAssertEqual(guide.checks[2].actionTitle, "去配置")

        let warningsOnly = SetupGuide(validated: true, checks: [guide.checks[1]])
        XCTAssertFalse(warningsOnly.hasBlockingIssues)
    }

    func testSetupFailureUsesStructuredRedactedMessage() {
        let data = Data(#"{"code":"owner_permission","message":"请开通权限后重试。"}"#.utf8)
        XCTAssertEqual(SetupPresentationState.setupFailureMessage(for: ControlClientError.failed(1, data)), "请开通权限后重试。")
        XCTAssertEqual(SetupPresentationState.setupFailureMessage(for: ControlClientError.setupNotConfigured), SetupPresentationState.setupFailureMessage)
    }

    func testUnconfiguredStatusAutoPresentsSetupAndConfiguredStatusDoesNot() throws {
        // Break caught: first launch remaining invisible, or repeatedly opening setup after a successful binding.
        XCTAssertTrue(SetupPresentationState.shouldAutoPresent(SetupStatus(configured: false)))
        XCTAssertFalse(SetupPresentationState.shouldAutoPresent(SetupStatus(configured: true)))
        XCTAssertEqual(try SetupStatus.parse(Data(#"{"configured":false}"#.utf8)), SetupStatus(configured: false))
    }

    func testUserAuthorizationOpensTheExactFeishuSafeSettingsPage() {
        XCTAssertEqual(
            SetupPresentationState.userAuthorizationConfigurationURL(appId: " cli_example_app_id ")?.absoluteString,
            "https://open.feishu.cn/app/cli_example_app_id/safe"
        )
        XCTAssertNil(SetupPresentationState.userAuthorizationConfigurationURL(appId: ""))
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
