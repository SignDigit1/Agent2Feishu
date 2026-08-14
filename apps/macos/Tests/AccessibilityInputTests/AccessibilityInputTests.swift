import Foundation
import XCTest
@testable import AccessibilityInput

final class AccessibilityInputTests: XCTestCase {
    func testKeyboardSubmissionUsesRealInputEventsAndReturn() {
        XCTAssertEqual(
            keyboardSubmissionActions(text: "from Feishu"),
            [.focusComposer, .selectAll, .type("from Feishu"), .pressReturn]
        )
    }

    func testQueuedKeyboardSubmissionDoesNotRequireComposerToClear() {
        XCTAssertEqual(keyboardSubmissionResult(eventsPosted: true), .sent)
        XCTAssertEqual(keyboardSubmissionResult(eventsPosted: false), .notIssued("keyboard_input_unavailable"))
    }

    func testSendsOnlyAfterOpeningTheExactThreadAndFindingTheComposer() async {
        let environment = FakeAccessibilityEnvironment()
        let sender = AccessibilityInputSender(environment: environment)

        let result = await sender.send(.init(threadId: "thr-1", text: "from Feishu"))

        XCTAssertEqual(result, .sent)
        XCTAssertEqual(environment.openedURL?.absoluteString, "codex://threads/thr-1")
        XCTAssertEqual(environment.assignedText, "from Feishu")
        XCTAssertEqual(environment.pressCount, 1)
    }

    func testFailsBeforeOpeningWhenLockedOrAccessibilityIsUnavailable() async {
        let locked = FakeAccessibilityEnvironment(isLocked: true)
        let lockedResult = await AccessibilityInputSender(environment: locked).send(.init(threadId: "thr", text: "x"))
        XCTAssertEqual(lockedResult, .retryable("screen_locked"))
        XCTAssertNil(locked.openedURL)

        let denied = FakeAccessibilityEnvironment(isTrusted: false)
        let deniedResult = await AccessibilityInputSender(environment: denied).send(.init(threadId: "thr", text: "x"))
        XCTAssertEqual(deniedResult, .retryable("accessibility_permission_required"))
        XCTAssertNil(denied.openedURL)
    }

    func testDistinguishesFailuresBeforeAndAfterPress() async {
        let missing = FakeAccessibilityEnvironment(composerAvailable: false)
        let missingResult = await AccessibilityInputSender(environment: missing).send(.init(threadId: "thr", text: "x"))
        XCTAssertEqual(missingResult, .retryable("composer_unavailable"))

        let issued = FakeAccessibilityEnvironment(failAfterPress: true)
        let issuedResult = await AccessibilityInputSender(environment: issued).send(.init(threadId: "thr", text: "x"))
        XCTAssertEqual(issuedResult, .ambiguous("send_confirmation_failed"))
        XCTAssertEqual(issued.pressCount, 1)
    }
}

private final class FakeAccessibilityEnvironment: AccessibilityInputEnvironment, @unchecked Sendable {
    let isLocked: Bool
    let isTrusted: Bool
    let composerAvailable: Bool
    let failAfterPress: Bool
    var openedURL: URL?
    var assignedText: String?
    var pressCount = 0

    init(isLocked: Bool = false, isTrusted: Bool = true, composerAvailable: Bool = true, failAfterPress: Bool = false) {
        self.isLocked = isLocked
        self.isTrusted = isTrusted
        self.composerAvailable = composerAvailable
        self.failAfterPress = failAfterPress
    }

    func screenIsLocked() -> Bool { isLocked }
    func accessibilityIsTrusted(prompt: Bool) -> Bool { isTrusted }
    func openThread(_ url: URL) async -> Bool { openedURL = url; return true }
    func assignAndSend(text: String, deadline: ContinuousClock.Instant) async -> AccessibilitySendAttempt {
        guard composerAvailable else { return .notIssued("composer_unavailable") }
        assignedText = text
        pressCount += 1
        return failAfterPress ? .issuedButUnconfirmed("send_confirmation_failed") : .sent
    }
}
