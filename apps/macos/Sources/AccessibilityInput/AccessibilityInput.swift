import AppKit
import ApplicationServices
import Foundation

public struct AccessibilityInputRequest: Codable, Equatable, Sendable {
    public let threadId: String
    public let text: String

    public init(threadId: String, text: String) {
        self.threadId = threadId
        self.text = text
    }
}

public enum AccessibilityInputResult: Equatable, Sendable {
    case sent
    case retryable(String)
    case ambiguous(String)
}

public enum AccessibilitySendAttempt: Equatable, Sendable {
    case sent
    case notIssued(String)
    case issuedButUnconfirmed(String)
}

public protocol AccessibilityInputEnvironment: Sendable {
    func screenIsLocked() -> Bool
    func accessibilityIsTrusted(prompt: Bool) -> Bool
    func openThread(_ url: URL) async -> Bool
    func assignAndSend(text: String, deadline: ContinuousClock.Instant) async -> AccessibilitySendAttempt
}

public struct AccessibilityInputSender: Sendable {
    private let environment: any AccessibilityInputEnvironment
    private let clock = ContinuousClock()

    public init(environment: any AccessibilityInputEnvironment = MacAccessibilityInputEnvironment()) {
        self.environment = environment
    }

    public func send(_ request: AccessibilityInputRequest) async -> AccessibilityInputResult {
        guard !environment.screenIsLocked() else { return .retryable("screen_locked") }
        guard environment.accessibilityIsTrusted(prompt: true) else { return .retryable("accessibility_permission_required") }
        guard !request.threadId.isEmpty, !request.text.isEmpty,
              let url = URL(string: "codex://threads/\(request.threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? "")")
        else { return .retryable("invalid_input") }
        guard await environment.openThread(url) else { return .retryable("codex_unavailable") }
        switch await environment.assignAndSend(text: request.text, deadline: clock.now.advanced(by: .seconds(5))) {
        case .sent: return .sent
        case let .notIssued(reason): return .retryable(reason)
        case let .issuedButUnconfirmed(reason): return .ambiguous(reason)
        }
    }
}

public final class MacAccessibilityInputEnvironment: AccessibilityInputEnvironment, @unchecked Sendable {
    public init() {}

    public func screenIsLocked() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return true }
        return (session["CGSSessionScreenIsLocked"] as? Bool) ?? false
    }

    public func accessibilityIsTrusted(prompt: Bool) -> Bool {
        let options = ["AXTrustedCheckOptionPrompt": prompt] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    public func openThread(_ url: URL) async -> Bool {
        guard NSWorkspace.shared.open(url) else { return false }
        try? await Task.sleep(for: .milliseconds(250))
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex").first else { return false }
        return app.activate(options: [.activateAllWindows])
    }

    public func assignAndSend(text: String, deadline: ContinuousClock.Instant) async -> AccessibilitySendAttempt {
        let clock = ContinuousClock()
        while clock.now < deadline {
            if screenIsLocked() { return .notIssued("screen_locked") }
            if let controls = locateControls() {
                let setResult = AXUIElementSetAttributeValue(controls.composer, kAXValueAttribute as CFString, text as CFTypeRef)
                guard setResult == .success else { return .notIssued("composer_not_writable") }
                let pressResult = AXUIElementPerformAction(controls.sendButton, kAXPressAction as CFString)
                guard pressResult == .success else { return .notIssued("send_unavailable") }
                let confirmationDeadline = clock.now.advanced(by: .seconds(1))
                while clock.now < confirmationDeadline {
                    if stringAttribute(controls.composer, kAXValueAttribute)?.isEmpty == true { return .sent }
                    try? await Task.sleep(for: .milliseconds(50))
                }
                return .issuedButUnconfirmed("send_confirmation_failed")
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return .notIssued("composer_unavailable")
    }

    private func locateControls() -> (composer: AXUIElement, sendButton: AXUIElement)? {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex").first else { return nil }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        let elements = descendants(of: root, limit: 2_000)
        let composers = elements.filter { element in
            role(of: element) == kAXTextAreaRole && boolAttribute(element, kAXEnabledAttribute) != false && isSettable(element, kAXValueAttribute)
        }
        guard let composer = composers.max(by: { frame(of: $0).maxY < frame(of: $1).maxY }) else { return nil }
        let sendButton = elements.first { element in
            guard role(of: element) == kAXButtonRole, boolAttribute(element, kAXEnabledAttribute) != false else { return false }
            let label = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXIdentifierAttribute]
                .compactMap { stringAttribute(element, $0) }.joined(separator: " ").lowercased()
            return label.contains("send") || label.contains("发送")
        }
        guard let sendButton else { return nil }
        return (composer, sendButton)
    }
}

private func descendants(of root: AXUIElement, limit: Int) -> [AXUIElement] {
    var result: [AXUIElement] = []
    var queue: [AXUIElement] = [root]
    while !queue.isEmpty && result.count < limit {
        let current = queue.removeFirst()
        result.append(current)
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(current, kAXChildrenAttribute as CFString, &value) == .success,
           let children = value as? [AXUIElement] { queue.append(contentsOf: children) }
    }
    return result
}

private func role(of element: AXUIElement) -> String? { stringAttribute(element, kAXRoleAttribute) }

private func stringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
    return value as? String
}

private func boolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
    return value as? Bool
}

private func isSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
}

private func frame(of element: AXUIElement) -> CGRect {
    var positionValue: CFTypeRef?
    var sizeValue: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionValue) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeValue) == .success,
          let positionAx = positionValue as! AXValue?, let sizeAx = sizeValue as! AXValue? else { return .zero }
    var position = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionAx, .cgPoint, &position), AXValueGetValue(sizeAx, .cgSize, &size) else { return .zero }
    return CGRect(origin: position, size: size)
}
