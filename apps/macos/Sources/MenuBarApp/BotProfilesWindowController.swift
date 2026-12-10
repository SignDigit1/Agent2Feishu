import AppKit
import Foundation

@MainActor
final class BotProfilesWindowController: NSWindowController {
    private let store: BotProfileStore
    private let openCodexSetup: () -> Void
    private let onChanged: () -> Void
    private let listStack = NSStackView()
    private let subtitleLabel = NSTextField(wrappingLabelWithString: "每个 Agent 绑定独立的飞书机器人、数据库和后台进程，互不干扰。")
    private var snapshots: [BotProfileSnapshot] = []

    init(
        store: BotProfileStore,
        openCodexSetup: @escaping () -> Void,
        onChanged: @escaping () -> Void
    ) {
        self.store = store
        self.openCodexSetup = openCodexSetup
        self.onChanged = onChanged
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 620, height: 420),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Agent2Feishu — 机器人列表"
        window.center()
        super.init(window: window)
        configureContent(in: window)
    }

    required init?(coder: NSCoder) { nil }

    func present() {
        reload()
        NSApplication.shared.activate(ignoringOtherApps: true)
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
    }

    @objc func reload() {
        let store = self.store
        Task.detached(priority: .userInitiated) { [weak self] in
            let loaded = store.loadAll()
            await MainActor.run {
                self?.snapshots = loaded
                self?.renderRows()
            }
        }
    }

    private func configureContent(in window: NSWindow) {
        let header = NSTextField(labelWithString: "已配置的 Agent 飞书机器人")
        header.font = .systemFont(ofSize: 17, weight: .semibold)
        subtitleLabel.textColor = .secondaryLabelColor

        listStack.orientation = .vertical
        listStack.alignment = .leading
        listStack.spacing = 12

        let refreshButton = NSButton(title: "刷新状态", target: self, action: #selector(reload))
        let closeButton = NSButton(title: "关闭", target: self, action: #selector(closeWindow))
        let footer = NSStackView(views: [refreshButton, closeButton])
        footer.orientation = .horizontal
        footer.spacing = 10

        let root = NSStackView(views: [header, subtitleLabel, listStack, footer])
        root.orientation = .vertical
        root.alignment = .leading
        root.spacing = 14
        root.translatesAutoresizingMaskIntoConstraints = false
        window.contentView?.addSubview(root)
        NSLayoutConstraint.activate([
            root.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 24),
            root.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -24),
            root.topAnchor.constraint(equalTo: window.contentView!.topAnchor, constant: 20),
            root.bottomAnchor.constraint(lessThanOrEqualTo: window.contentView!.bottomAnchor, constant: -20),
        ])
    }

    private func renderRows() {
        listStack.arrangedSubviews.forEach {
            listStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        for profile in snapshots {
            listStack.addArrangedSubview(makeProfileCard(profile))
        }
    }

    private func makeProfileCard(_ profile: BotProfileSnapshot) -> NSView {
        let box = NSBox()
        box.boxType = .custom
        box.cornerRadius = 10
        box.borderWidth = 1
        box.borderColor = .separatorColor
        box.fillColor = .controlBackgroundColor
        box.contentViewMargins = .zero
        box.translatesAutoresizingMaskIntoConstraints = false
        box.widthAnchor.constraint(equalToConstant: 572).isActive = true
        box.setContentHuggingPriority(.required, for: .vertical)

        let title = NSTextField(labelWithString: "[\(profile.kind.badgeLabel)] \(profile.kind.displayName)")
        title.font = .systemFont(ofSize: 14, weight: .semibold)

        let status = NSTextField(labelWithString: "\(profile.state.indicator) \(profile.state.label)")
        status.font = .systemFont(ofSize: 12, weight: .medium)
        switch profile.state {
        case .running: status.textColor = .systemGreen
        case .stopped: status.textColor = .systemOrange
        case .unconfigured: status.textColor = .secondaryLabelColor
        }

        let topRow = NSStackView(views: [title, status])
        topRow.orientation = .horizontal
        topRow.alignment = .centerY
        topRow.spacing = 10

        let appIdText: String
        if let appId = profile.appId, !appId.isEmpty {
            appIdText = appId
        } else if profile.kind == .codex, case .running = profile.state {
            appIdText = "Keychain 已配置"
        } else {
            appIdText = "未配置"
        }
        let prefixText = profile.chatNamePrefix.isEmpty ? "无前缀" : profile.chatNamePrefix
        let detail = NSTextField(labelWithString: "App ID：\(appIdText)   ·   群名前缀：\(prefixText)")
        detail.font = .systemFont(ofSize: 12)
        detail.textColor = .secondaryLabelColor

        let configButton = NSButton(
            title: profile.kind == .codex ? "配置 Codex 机器人…" : "编辑配置…",
            target: self,
            action: #selector(configureBot(_:))
        )
        configButton.identifier = NSUserInterfaceItemIdentifier(profile.kind.rawValue)

        let restartButton = NSButton(title: "启动 / 重启", target: self, action: #selector(restartBot(_:)))
        restartButton.identifier = NSUserInterfaceItemIdentifier(profile.kind.rawValue)

        let stopButton = NSButton(title: "停止", target: self, action: #selector(stopBot(_:)))
        stopButton.identifier = NSUserInterfaceItemIdentifier(profile.kind.rawValue)

        let actions = NSStackView(views: [configButton, restartButton, stopButton])
        actions.orientation = .horizontal
        actions.spacing = 8

        let content = NSStackView(views: [topRow, detail, actions])
        content.orientation = .vertical
        content.alignment = .leading
        content.spacing = 8
        content.translatesAutoresizingMaskIntoConstraints = false
        content.setContentHuggingPriority(.required, for: .vertical)

        if let container = box.contentView {
            container.addSubview(content)
            NSLayoutConstraint.activate([
                content.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 14),
                content.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -14),
                content.topAnchor.constraint(equalTo: container.topAnchor, constant: 12),
                content.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -12),
            ])
        }
        return box
    }

    @objc private func configureBot(_ sender: NSButton) {
        guard let raw = sender.identifier?.rawValue, let kind = AgentKind(rawValue: raw) else { return }
        if kind == .codex {
            openCodexSetup()
            return
        }
        presentAntigravityConfigEditor()
    }

    func presentAntigravityConfigEditor() {
        let current = snapshots.first { $0.kind == .antigravity } ?? store.load(kind: .antigravity)
        let appIdField = NSTextField(string: current.appId ?? "")
        let appSecretField = NSSecureTextField()
        appSecretField.placeholderString = "留空则保留已有 App Secret"
        let prefixField = NSTextField(string: current.chatNamePrefix)
        let modelField = NSTextField(string: current.defaultModel ?? "flash")

        let grid = NSGridView(views: [
            [NSTextField(labelWithString: "App ID"), appIdField],
            [NSTextField(labelWithString: "App Secret"), appSecretField],
            [NSTextField(labelWithString: "群名前缀"), prefixField],
            [NSTextField(labelWithString: "默认模型"), modelField],
        ])
        grid.column(at: 0).xPlacement = .trailing
        grid.column(at: 1).width = 280
        grid.rowSpacing = 8
        grid.frame = NSRect(x: 0, y: 0, width: 390, height: 132)

        let alert = NSAlert()
        alert.messageText = "编辑 Antigravity 飞书机器人"
        alert.informativeText = "保存后将自动重启 Antigravity 独立桥接服务（不影响 Codex）。"
        alert.accessoryView = grid
        alert.addButton(withTitle: "保存并重启")
        alert.addButton(withTitle: "取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }

        let update = AntigravityBotConfigUpdate(
            appId: appIdField.stringValue,
            appSecret: appSecretField.stringValue,
            chatNamePrefix: prefixField.stringValue,
            defaultModel: modelField.stringValue
        )
        let store = self.store
        Task.detached(priority: .userInitiated) { [weak self] in
            try? store.saveAntigravityConfig(update)
            store.restart(kind: .antigravity)
            await MainActor.run {
                self?.reload()
                self?.onChanged()
            }
        }
    }

    @objc private func restartBot(_ sender: NSButton) {
        guard let raw = sender.identifier?.rawValue, let kind = AgentKind(rawValue: raw) else { return }
        let store = self.store
        Task.detached(priority: .userInitiated) { [weak self] in
            store.restart(kind: kind)
            await MainActor.run {
                self?.reload()
                self?.onChanged()
            }
        }
    }

    @objc private func stopBot(_ sender: NSButton) {
        guard let raw = sender.identifier?.rawValue, let kind = AgentKind(rawValue: raw) else { return }
        let store = self.store
        Task.detached(priority: .userInitiated) { [weak self] in
            store.stop(kind: kind)
            await MainActor.run {
                self?.reload()
                self?.onChanged()
            }
        }
    }

    @objc private func closeWindow() {
        window?.close()
    }
}
