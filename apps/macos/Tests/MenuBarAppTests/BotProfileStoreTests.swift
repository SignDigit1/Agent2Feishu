import Foundation
import XCTest
@testable import MenuBarApp

final class BotProfileStoreTests: XCTestCase {
    func testParsesRunningAndStoppedLaunchctlOutput() {
        let runningOutput = """
        gui/501/com.antigravity-feishu-sync.bridge = {
            state = running
            pid = 95048
        }
        """
        XCTAssertEqual(BotProfileStore.parseLaunchctlState(output: runningOutput), .running(pid: 95048))

        let stoppedOutput = """
        gui/501/com.antigravity-feishu-sync.bridge = {
            state = not running
        }
        """
        XCTAssertEqual(BotProfileStore.parseLaunchctlState(output: stoppedOutput), .stopped)
    }

    func testLoadsIsolatedCodexAndAntigravityProfiles() throws {
        let tempHome = FileManager.default.temporaryDirectory.appendingPathComponent("a2f-profiles-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempHome, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempHome) }

        let store = BotProfileStore(homeDirectory: tempHome, uid: 501) { args in
            if args.last == "gui/501/com.antigravity-feishu-sync.bridge" {
                return (0, "state = running\npid = 4242\n")
            }
            return (113, "")
        }

        try store.saveAntigravityConfig(
            AntigravityBotConfigUpdate(
                appId: "cli_ag_test",
                appSecret: "sec_ag_test",
                chatNamePrefix: "[AG]",
                defaultModel: "flash"
            )
        )

        let profiles = store.loadAll()
        XCTAssertEqual(profiles.count, 2)

        let codex = profiles.first { $0.kind == .codex }
        XCTAssertEqual(codex?.state, .unconfigured)
        XCTAssertEqual(codex?.chatNamePrefix, "")

        let antigravity = profiles.first { $0.kind == .antigravity }
        XCTAssertEqual(antigravity?.appId, "cli_ag_test")
        XCTAssertEqual(antigravity?.chatNamePrefix, "[AG]")
        XCTAssertEqual(antigravity?.state, .running(pid: 4242))
        XCTAssertEqual(antigravity?.menuTitle, "Antigravity")
    }

    func testDefaultNotificationModeAndPerAgentFollowDefaultOverride() throws {
        let tempHome = FileManager.default.temporaryDirectory.appendingPathComponent("a2f-notif-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempHome, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempHome) }

        let store = BotProfileStore(homeDirectory: tempHome, uid: 501) { _ in (113, "") }

        let initial = store.loadNotificationSettings()
        XCTAssertEqual(initial.defaultMode, .smart)
        XCTAssertTrue(initial.followsDefault(for: .codex))
        XCTAssertTrue(initial.followsDefault(for: .antigravity))

        let afterDefault = try store.saveDefaultNotificationMode(.always)
        XCTAssertEqual(afterDefault.effectiveMode(for: .codex), .always)
        XCTAssertEqual(afterDefault.effectiveMode(for: .antigravity), .always)
        XCTAssertEqual(store.antigravityNotificationMode(), .always)

        let afterOverride = try store.saveAgentNotificationOverride(kind: .antigravity, mode: .never)
        XCTAssertFalse(afterOverride.followsDefault(for: .antigravity))
        XCTAssertEqual(afterOverride.effectiveMode(for: .antigravity), .never)
        XCTAssertEqual(afterOverride.effectiveMode(for: .codex), .always)

        let afterReset = try store.saveAgentNotificationOverride(kind: .antigravity, mode: nil)
        XCTAssertTrue(afterReset.followsDefault(for: .antigravity))
        XCTAssertEqual(afterReset.effectiveMode(for: .antigravity), .always)
    }
}
