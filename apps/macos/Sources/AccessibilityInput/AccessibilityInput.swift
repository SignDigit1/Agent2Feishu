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

enum AccessibilityKeyboardAction: Equatable {
    case focusComposer
    case selectAll
    case type(String)
    case pressCommandReturn
}

func keyboardSubmissionActions(text: String) -> [AccessibilityKeyboardAction] {
    [.focusComposer, .selectAll, .type(text), .pressCommandReturn]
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
            if let composer = locateComposer() {
                guard performKeyboardSubmission(composer: composer, text: text) else {
                    return .notIssued("keyboard_input_unavailable")
                }
                let confirmationDeadline = clock.now.advanced(by: .seconds(1))
                while clock.now < confirmationDeadline {
                    if stringAttribute(composer, kAXValueAttribute)?.isEmpty == true { return .sent }
                    try? await Task.sleep(for: .milliseconds(50))
                }
                return .issuedButUnconfirmed("send_confirmation_failed")
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return .notIssued("composer_unavailable")
    }

    private func locateComposer() -> AXUIElement? {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex").first else { return nil }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        let elements = descendants(of: root, limit: 2_000)
        let composers = elements.filter { element in
            role(of: element) == kAXTextAreaRole && boolAttribute(element, kAXEnabledAttribute) != false && isSettable(element, kAXValueAttribute)
        }
        return composers.max(by: { frame(of: $0).maxY < frame(of: $1).maxY })
    }

    private func performKeyboardSubmission(composer: AXUIElement, text: String) -> Bool {
        guard AXUIElementSetAttributeValue(composer, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success,
              let source = CGEventSource(stateID: .combinedSessionState)
        else { return false }
        for action in keyboardSubmissionActions(text: text) {
            switch action {
            case .focusComposer:
                continue
            case .selectAll:
                guard postKey(source: source, keyCode: 0, flags: .maskCommand) else { return false }
            case let .type(value):
                for chunk in value.unicodeChunks(maxUtf16Count: 256) {
                    guard postUnicode(source: source, value: chunk) else { return false }
                }
            case .pressCommandReturn:
                guard postKey(source: source, keyCode: 36, flags: .maskCommand) else { return false }
            }
        }
        return true
    }
}

private func postKey(source: CGEventSource, keyCode: CGKeyCode, flags: CGEventFlags = []) -> Bool {
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
    else { return false }
    down.flags = flags
    up.flags = flags
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    return true
}

private func postUnicode(source: CGEventSource, value: String) -> Bool {
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
    else { return false }
    let characters = Array(value.utf16)
    characters.withUnsafeBufferPointer { buffer in
        guard let baseAddress = buffer.baseAddress else { return }
        down.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: baseAddress)
    }
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    return true
}

private extension String {
    func unicodeChunks(maxUtf16Count: Int) -> [String] {
        guard !isEmpty else { return [""] }
        var result: [String] = []
        var start = startIndex
        while start < endIndex {
            var end = start
            var count = 0
            while end < endIndex {
                let next = index(after: end)
                let width = self[end..<next].utf16.count
                if count + width > maxUtf16Count && end > start { break }
                count += width
                end = next
            }
            result.append(String(self[start..<end]))
            start = end
        }
        return result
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
