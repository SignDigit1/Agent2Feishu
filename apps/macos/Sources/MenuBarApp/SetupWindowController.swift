import AppKit
import Foundation

private let userAuthorizationRedirectURL = "http://127.0.0.1:48121/oauth/callback"

@MainActor
final class SetupWindowController: NSWindowController, NSWindowDelegate {
    private let client: ControlClient
    private let appIdField = NSTextField()
    private let appSecretField = NSSecureTextField()
    private let mobileField = NSTextField()
    private let statusLabel = NSTextField(labelWithString: "")
    private let titleLabel = NSTextField(labelWithString: "1. 验证飞书应用")
    private let credentialsView = NSStackView()
    private let guideView = NSStackView()
    private let primaryButton = NSButton(title: "检查并继续", target: nil, action: nil)
    private let backButton = NSButton(title: "返回修改", target: nil, action: nil)
    private var presentationState = SetupPresentationState()
    private var currentGuide: SetupGuide?
    private var awaitingUserAuthorization = false

    init(client: ControlClient) {
        self.client = client
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 650, height: 680), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Agent2Feishu — 配置 Codex 机器人"
        window.center()
        super.init(window: window)
        window.delegate = self
        configureContent(in: window)
    }

    required init?(coder: NSCoder) { nil }

    func present() {
        showCredentialsStep()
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
        titleLabel.font = .systemFont(ofSize: 17, weight: .semibold)

        let explanation = NSTextField(wrappingLabelWithString: "先验证应用身份，再检查权限和核心事件。App Secret 只发送给本机配置进程。")
        explanation.textColor = .secondaryLabelColor

        let form = NSGridView(views: [
            [NSTextField(labelWithString: "App ID"), appIdField],
            [NSTextField(labelWithString: "App Secret"), appSecretField],
        ])
        form.column(at: 0).xPlacement = .trailing
        form.column(at: 1).width = 380
        form.rowSpacing = 12
        credentialsView.orientation = .vertical
        credentialsView.alignment = .leading
        credentialsView.spacing = 14
        credentialsView.addArrangedSubview(explanation)
        credentialsView.addArrangedSubview(form)

        guideView.orientation = .vertical
        guideView.alignment = .leading
        guideView.spacing = 10
        guideView.isHidden = true

        mobileField.placeholderString = "13800138000 或 +41446681800"
        statusLabel.textColor = .systemRed
        statusLabel.maximumNumberOfLines = 3

        primaryButton.target = self
        primaryButton.action = #selector(primaryAction)
        primaryButton.keyEquivalent = "\r"
        backButton.target = self
        backButton.action = #selector(showCredentialsStep)
        backButton.isHidden = true
        let cancel = NSButton(title: "取消", target: self, action: #selector(cancel))
        let buttons = NSStackView(views: [cancel, backButton, primaryButton])
        buttons.orientation = .horizontal
        buttons.alignment = .centerY
        buttons.spacing = 10

        let stack = NSStackView(views: [titleLabel, credentialsView, guideView, statusLabel, buttons])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView?.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 28),
            stack.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -28),
            stack.topAnchor.constraint(equalTo: window.contentView!.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: window.contentView!.bottomAnchor, constant: -24),
        ])
    }

    @objc private func primaryAction() {
        if awaitingUserAuthorization { authorizeUser() }
        else if guideView.isHidden { checkCredentials() }
        else if currentGuide?.hasBlockingIssues == true { checkCredentials() }
        else { configureBot() }
    }

    private func checkCredentials() {
        let appId = appIdField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let appSecret = appSecretField.stringValue
        if let message = SetupPresentationState.credentialsValidationFailureMessage(appId: appId, appSecret: appSecret) {
            statusLabel.stringValue = message
            return
        }
        guard presentationState.beginSubmission() else { return }
        presentationState.appSecret = appSecret
        primaryButton.isEnabled = false
        statusLabel.stringValue = "正在验证应用和机器人…"
        statusLabel.textColor = .secondaryLabelColor
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                let guide = try client.checkBot(SetupCheckPayload(appId: appId, appSecret: appSecret))
                await self?.showGuide(guide)
            } catch {
                await self?.finishCheck(message: SetupPresentationState.setupFailureMessage(for: error))
            }
        }
    }

    private func showGuide(_ guide: SetupGuide) {
        presentationState.finishSubmission(succeeded: false)
        currentGuide = guide
        guideView.arrangedSubviews.forEach {
            guideView.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        for item in guide.checks {
            guideView.addArrangedSubview(makeGuideRow(item))
        }

        let separator = NSBox()
        separator.boxType = .separator
        separator.translatesAutoresizingMaskIntoConstraints = false
        separator.widthAnchor.constraint(equalToConstant: 594).isActive = true
        guideView.addArrangedSubview(separator)

        let phoneTitle = NSTextField(labelWithString: "完成以上配置后，输入飞书手机号")
        phoneTitle.font = .systemFont(ofSize: 13, weight: .medium)
        let phoneRow = NSGridView(views: [[NSTextField(labelWithString: "飞书手机号"), mobileField]])
        phoneRow.column(at: 0).xPlacement = .trailing
        phoneRow.column(at: 1).width = 360
        guideView.addArrangedSubview(phoneTitle)
        guideView.addArrangedSubview(phoneRow)

        credentialsView.isHidden = true
        guideView.isHidden = false
        titleLabel.stringValue = "2. 飞书后台配置检测"
        primaryButton.title = guide.hasBlockingIssues ? "重新检测" : "检测手机号并连接"
        primaryButton.isEnabled = true
        backButton.isHidden = false
        statusLabel.stringValue = guide.hasBlockingIssues
            ? "红色项目需要处理；完成后点击“重新检测”。"
            : "后台配置已通过；输入手机号后检查通讯录范围并连接。"
        statusLabel.textColor = .secondaryLabelColor
    }

    private func makeGuideRow(_ item: SetupCheckItem) -> NSView {
        let marker: String
        let color: NSColor
        switch item.status {
        case .passed:
            marker = "✓"
            color = .systemGreen
        case .missing:
            marker = "✕"
            color = .systemRed
        case .warning:
            marker = "!"
            color = .systemOrange
        case .pending:
            marker = "…"
            color = .systemOrange
        }
        let title = NSTextField(labelWithString: "\(marker)  \(item.title)")
        title.font = .systemFont(ofSize: 13, weight: .medium)
        title.textColor = color
        let detail = NSTextField(wrappingLabelWithString: item.detail)
        detail.textColor = .secondaryLabelColor
        detail.maximumNumberOfLines = 8
        detail.translatesAutoresizingMaskIntoConstraints = false
        detail.widthAnchor.constraint(equalToConstant: 445).isActive = true
        let labels = NSStackView(views: [title, detail])
        labels.orientation = .vertical
        labels.alignment = .leading
        labels.spacing = 2

        var views: [NSView] = [labels]
        if let actionTitle = item.actionTitle, let actionUrl = item.actionUrl {
            let button = NSButton(title: actionTitle, target: self, action: #selector(openGuideLink(_:)))
            button.bezelStyle = .rounded
            button.identifier = NSUserInterfaceItemIdentifier(actionUrl)
            views.append(button)
        }
        let row = NSStackView(views: views)
        row.orientation = .horizontal
        row.alignment = .centerY
        row.distribution = .fill
        row.spacing = 12
        row.translatesAutoresizingMaskIntoConstraints = false
        row.widthAnchor.constraint(equalToConstant: 594).isActive = true
        return row
    }

    @objc private func openGuideLink(_ sender: NSButton) {
        guard let value = sender.identifier?.rawValue, let url = URL(string: value) else { return }
        NSWorkspace.shared.open(url)
    }

    private func finishCheck(message: String) {
        presentationState.finishSubmission(succeeded: false)
        primaryButton.isEnabled = true
        statusLabel.textColor = .systemRed
        statusLabel.stringValue = message
    }

    private func configureBot() {
        presentationState.appSecret = appSecretField.stringValue
        presentationState.mobile = mobileField.stringValue
        guard presentationState.beginSubmission() else { return }
        let payload = SetupPayload(
            appId: appIdField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines),
            appSecret: appSecretField.stringValue,
            mobile: mobileField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        if let validationMessage = SetupPresentationState.validationFailureMessage(for: payload) {
            finishSetup(succeeded: false, message: validationMessage)
            return
        }
        primaryButton.isEnabled = false
        statusLabel.stringValue = "正在复检权限、通讯录范围并连接…"
        statusLabel.textColor = .secondaryLabelColor
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                try client.configureBot(payload)
                let folderPermissions = try? client.preflightFolderPermissions()
                await self?.showUserAuthorizationStep(folderPermissions: folderPermissions)
            } catch {
                await self?.finishSetup(succeeded: false, message: SetupPresentationState.setupFailureMessage(for: error))
            }
        }
    }

    private func showUserAuthorizationStep(folderPermissions: FolderPermissionPreflight?) {
        presentationState.finishSubmission(succeeded: true)
        awaitingUserAuthorization = true
        currentGuide = nil
        appSecretField.stringValue = ""
        mobileField.stringValue = ""
        guideView.arrangedSubviews.forEach {
            guideView.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }

        let explanation = NSTextField(wrappingLabelWithString: "机器人已连接。先在飞书开放平台的“安全设置 → 重定向 URL”中添加以下地址，然后再开始授权。")
        explanation.maximumNumberOfLines = 4
        explanation.translatesAutoresizingMaskIntoConstraints = false
        explanation.widthAnchor.constraint(equalToConstant: 594).isActive = true
        guideView.addArrangedSubview(explanation)

        let redirectField = NSTextField(string: userAuthorizationRedirectURL)
        redirectField.isEditable = false
        redirectField.isSelectable = true
        redirectField.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        redirectField.translatesAutoresizingMaskIntoConstraints = false
        redirectField.widthAnchor.constraint(equalToConstant: 360).isActive = true
        let copyButton = NSButton(title: "复制地址", target: self, action: #selector(copyUserAuthorizationRedirectURL))
        let configureButton = NSButton(title: "打开飞书配置", target: self, action: #selector(openUserAuthorizationConfiguration))
        let redirectRow = NSStackView(views: [redirectField, copyButton, configureButton])
        redirectRow.orientation = .horizontal
        redirectRow.alignment = .centerY
        redirectRow.spacing = 8
        guideView.addArrangedSubview(redirectRow)

        let folderNotice: String
        if folderPermissions?.allGranted == true {
            folderNotice = "本机桌面、文稿和下载目录权限已提前检查。"
        } else if let denied = folderPermissions?.deniedNames, !denied.isEmpty {
            folderNotice = "尚未授权：\(denied.joined(separator: "、"))；可从菜单栏“检查本机目录权限…”重新检查。"
        } else {
            folderNotice = "可从菜单栏“检查本机目录权限…”提前检查目录访问。"
        }
        let purpose = NSTextField(wrappingLabelWithString: "该授权用于设置群免打扰和按所选提醒方式发送通知。回调只监听本机 127.0.0.1。\n\(folderNotice)")
        purpose.textColor = .secondaryLabelColor
        purpose.maximumNumberOfLines = 3
        purpose.translatesAutoresizingMaskIntoConstraints = false
        purpose.widthAnchor.constraint(equalToConstant: 594).isActive = true
        guideView.addArrangedSubview(purpose)

        titleLabel.stringValue = "3. 授权飞书用户身份"
        primaryButton.title = "已配置，开始授权"
        primaryButton.isEnabled = true
        backButton.isHidden = true
        statusLabel.stringValue = "保存飞书后台配置后，点击“已配置，开始授权”。"
        statusLabel.textColor = .secondaryLabelColor
    }

    @objc private func copyUserAuthorizationRedirectURL() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(userAuthorizationRedirectURL, forType: .string)
        statusLabel.stringValue = "回调地址已复制。"
        statusLabel.textColor = .secondaryLabelColor
    }

    @objc private func openUserAuthorizationConfiguration() {
        guard let url = SetupPresentationState.userAuthorizationConfigurationURL(appId: appIdField.stringValue) else { return }
        NSWorkspace.shared.open(url)
    }

    private func authorizeUser() {
        guard presentationState.beginSubmission() else { return }
        primaryButton.isEnabled = false
        statusLabel.stringValue = "正在打开飞书授权页面…"
        statusLabel.textColor = .secondaryLabelColor
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                _ = try client.perform(.authorizeUser)
                await self?.finishUserAuthorization(succeeded: true)
            } catch {
                await self?.finishUserAuthorization(succeeded: false)
            }
        }
    }

    private func finishUserAuthorization(succeeded: Bool) {
        presentationState.finishSubmission(succeeded: succeeded)
        primaryButton.isEnabled = true
        if succeeded {
            close()
        } else {
            statusLabel.textColor = .systemRed
            statusLabel.stringValue = "授权未完成。请确认飞书后台已开通所需用户权限后重试。"
        }
    }

    private func finishSetup(succeeded: Bool, message: String) {
        presentationState.finishSubmission(succeeded: succeeded)
        primaryButton.isEnabled = true
        statusLabel.textColor = .systemRed
        statusLabel.stringValue = message
        if succeeded {
            appSecretField.stringValue = ""
            mobileField.stringValue = ""
            close()
        }
    }

    @objc private func showCredentialsStep() {
        awaitingUserAuthorization = false
        currentGuide = nil
        credentialsView.isHidden = false
        guideView.isHidden = true
        titleLabel.stringValue = "1. 验证飞书应用"
        primaryButton.title = "检查并继续"
        primaryButton.isEnabled = true
        backButton.isHidden = true
        statusLabel.stringValue = ""
    }

    @objc private func cancel() { close() }
}
