import AppKit
import Foundation

@MainActor
final class SetupWindowController: NSWindowController, NSWindowDelegate {
    private let client: ControlClient
    private let appIdField = NSTextField()
    private let appSecretField = NSSecureTextField()
    private let mobileField = NSTextField()
    private let statusLabel = NSTextField(labelWithString: "")
    private let submitButton = NSButton(title: "验证并连接", target: nil, action: nil)
    private var presentationState = SetupPresentationState()

    init(client: ControlClient) {
        self.client = client
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 260), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "配置飞书机器人"
        window.center()
        super.init(window: window)
        window.delegate = self
        configureContent(in: window)
    }

    required init?(coder: NSCoder) { nil }

    func present() {
        NSApplication.shared.activate(ignoringOtherApps: true)
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
    }

    func presentIfNeeded() {
        let client = self.client
        Task.detached(priority: .utility) { [weak self] in
            let shouldPresent = (try? client.setupStatus()).map(SetupPresentationState.shouldAutoPresent) ?? true
            if shouldPresent { await self?.present() }
        }
    }

    private func configureContent(in window: NSWindow) {
        let form = NSGridView(views: [
            [NSTextField(labelWithString: "App ID"), appIdField],
            [NSTextField(labelWithString: "App Secret"), appSecretField],
            [NSTextField(labelWithString: "飞书手机号"), mobileField],
        ])
        form.column(at: 0).xPlacement = .trailing
        form.column(at: 1).width = 285
        form.rowSpacing = 12
        mobileField.placeholderString = "13800138000 或 +41446681800"
        statusLabel.textColor = .systemRed
        statusLabel.maximumNumberOfLines = 2
        submitButton.target = self
        submitButton.action = #selector(submit)
        submitButton.keyEquivalent = "\r"
        let cancel = NSButton(title: "取消", target: self, action: #selector(cancel))
        let buttons = NSStackView(views: [cancel, submitButton])
        buttons.orientation = .horizontal
        buttons.alignment = .centerY
        buttons.distribution = .gravityAreas
        let stack = NSStackView(views: [form, statusLabel, buttons])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView?.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: window.contentView!.topAnchor, constant: 24),
        ])
    }

    @objc private func submit() {
        presentationState.appSecret = appSecretField.stringValue
        presentationState.mobile = mobileField.stringValue
        guard presentationState.beginSubmission() else { return }
        let payload = SetupPayload(appId: appIdField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines), appSecret: appSecretField.stringValue, mobile: mobileField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines))
        if let validationMessage = SetupPresentationState.validationFailureMessage(for: payload) {
            finish(succeeded: false, message: validationMessage)
            return
        }
        submitButton.isEnabled = false
        statusLabel.stringValue = "正在验证…"
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                try client.configureBot(payload)
                await self?.finish(succeeded: true, message: "")
            } catch {
                await self?.finish(succeeded: false, message: SetupPresentationState.setupFailureMessage)
            }
        }
    }

    private func finish(succeeded: Bool, message: String) {
        presentationState.finishSubmission(succeeded: succeeded)
        submitButton.isEnabled = true
        statusLabel.stringValue = message
        if succeeded {
            appSecretField.stringValue = ""
            mobileField.stringValue = ""
            close()
        }
    }

    @objc private func cancel() { close() }
}
