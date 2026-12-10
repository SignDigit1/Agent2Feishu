import AppKit
import Foundation

@MainActor
final class MenuBarApplication: NSObject, NSApplicationDelegate {
    private let client = ControlClient()
    private let botProfileStore = BotProfileStore()
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var botRootItems: [AgentKind: NSMenuItem] = [:]
    private var defaultNotificationItems: [NotificationMode: NSMenuItem] = [:]
    private var codexFollowDefaultItem: NSMenuItem?
    private var antigravityFollowDefaultItem: NSMenuItem?
    private var codexNotificationItems: [NotificationMode: NSMenuItem] = [:]
    private var antigravityNotificationItems: [NotificationMode: NSMenuItem] = [:]
    private var timer: Timer?
    private lazy var setupWindowController = SetupWindowController(client: client)
    private lazy var botProfilesWindowController = BotProfilesWindowController(
        store: botProfileStore,
        openCodexSetup: { [weak self] in self?.setupWindowController.present() },
        onChanged: { [weak self] in self?.refreshStatus() }
    )

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApplication.shared.mainMenu = EditingMenuFactory.make()
        menu.autoenablesItems = false

        add("机器人列表与配置…", action: #selector(manageBots), to: menu)
        addDefaultNotificationSubmenu()
        menu.addItem(.separator())
        addCodexSubmenu()
        addAntigravitySubmenu()
        menu.addItem(.separator())
        add("检查本机目录权限…", action: #selector(checkFolderPermissions), to: menu)
        add("退出 Agent2Feishu", action: #selector(quit), to: menu)

        statusItem.menu = menu
        statusItem.button?.image = makeMenuBarIcon()
        statusItem.button?.title = ""
        statusItem.button?.toolTip = "Agent2Feishu"
        refreshStatus()
        setupWindowController.presentIfNeeded()
        runFolderPermissionCheck(showSuccess: false)
        timer = Timer(timeInterval: 2, target: self, selector: #selector(refreshStatus), userInfo: nil, repeats: true)
        RunLoop.main.add(timer!, forMode: .common)
    }

    private func add(_ title: String, action: Selector, to targetMenu: NSMenu, representedObject: Any? = nil) {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        item.representedObject = representedObject
        targetMenu.addItem(item)
    }

    private func addCodexSubmenu() {
        let root = NSMenuItem(title: "Codex", action: nil, keyEquivalent: "")
        root.image = makeStatusDotImage(for: .unconfigured)
        let submenu = NSMenu(title: "Codex")
        submenu.autoenablesItems = false

        add("配置机器人…", action: #selector(configureCodexBot), to: submenu)
        add("重新授权飞书用户身份…", action: #selector(authorizeCodexUser), to: submenu)
        codexFollowDefaultItem = addAgentNotificationSubmenu(into: submenu, selector: #selector(selectCodexNotification(_:)), storage: &codexNotificationItems)
        add("项目设置", action: #selector(codexProjectSettings), to: submenu)
        add("权限设置", action: #selector(codexPermissionSettings), to: submenu)
        submenu.addItem(.separator())
        add("启动 / 重启", action: #selector(restartBot(_:)), to: submenu, representedObject: AgentKind.codex.rawValue)
        add("停止", action: #selector(stopBot(_:)), to: submenu, representedObject: AgentKind.codex.rawValue)

        root.submenu = submenu
        menu.addItem(root)
        botRootItems[.codex] = root
    }

    private func addAntigravitySubmenu() {
        let root = NSMenuItem(title: "Antigravity", action: nil, keyEquivalent: "")
        root.image = makeStatusDotImage(for: .unconfigured)
        let submenu = NSMenu(title: "Antigravity")
        submenu.autoenablesItems = false

        add("编辑配置…", action: #selector(configureAntigravityBot), to: submenu)
        add("重新授权飞书用户身份…", action: #selector(authorizeAntigravityUser), to: submenu)
        antigravityFollowDefaultItem = addAgentNotificationSubmenu(into: submenu, selector: #selector(selectAntigravityNotification(_:)), storage: &antigravityNotificationItems)
        submenu.addItem(.separator())
        add("启动 / 重启", action: #selector(restartBot(_:)), to: submenu, representedObject: AgentKind.antigravity.rawValue)
        add("停止", action: #selector(stopBot(_:)), to: submenu, representedObject: AgentKind.antigravity.rawValue)

        root.submenu = submenu
        menu.addItem(root)
        botRootItems[.antigravity] = root
    }

    private func addDefaultNotificationSubmenu() {
        let root = NSMenuItem(title: "默认提醒方式", action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: "默认提醒方式")
        for mode in NotificationMode.allCases {
            let item = NSMenuItem(title: mode.label, action: #selector(selectDefaultNotification(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = mode.rawValue
            item.state = mode == .smart ? .on : .off
            submenu.addItem(item)
            defaultNotificationItems[mode] = item
        }
        root.submenu = submenu
        menu.addItem(root)
    }

    private func addAgentNotificationSubmenu(
        into parent: NSMenu,
        selector: Selector,
        storage: inout [NotificationMode: NSMenuItem]
    ) -> NSMenuItem {
        let root = NSMenuItem(title: "提醒方式", action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: "提醒方式")
        let followItem = NSMenuItem(title: "跟随默认", action: selector, keyEquivalent: "")
        followItem.target = self
        followItem.representedObject = "default"
        followItem.state = .on
        submenu.addItem(followItem)
        submenu.addItem(.separator())
        for mode in NotificationMode.allCases {
            let item = NSMenuItem(title: mode.label, action: selector, keyEquivalent: "")
            item.target = self
            item.representedObject = mode.rawValue
            item.state = .off
            submenu.addItem(item)
            storage[mode] = item
        }
        root.submenu = submenu
        parent.addItem(root)
        return followItem
    }

    @objc private func refreshStatus() {
        let botProfileStore = self.botProfileStore
        Task.detached(priority: .utility) { [weak self] in
            let notificationSettings = botProfileStore.loadNotificationSettings()
            let profiles = botProfileStore.loadAll()
            await MainActor.run {
                let summary = profiles.map { "\($0.kind.displayName): \($0.state.label)" }.joined(separator: " | ")
                self?.statusItem.button?.toolTip = "Agent2Feishu · \(summary)"
                for profile in profiles {
                    self?.botRootItems[profile.kind]?.title = profile.menuTitle
                    self?.botRootItems[profile.kind]?.image = self?.makeStatusDotImage(for: profile.state)
                }
                for (mode, item) in self?.defaultNotificationItems ?? [:] {
                    item.state = mode == notificationSettings.defaultMode ? .on : .off
                }
                let followTitle = "跟随默认（\(notificationSettings.defaultMode.label)）"
                self?.codexFollowDefaultItem?.title = followTitle
                self?.codexFollowDefaultItem?.state = notificationSettings.followsDefault(for: .codex) ? .on : .off
                for (mode, item) in self?.codexNotificationItems ?? [:] {
                    item.state = notificationSettings.overrides[.codex] == mode ? .on : .off
                }
                self?.antigravityFollowDefaultItem?.title = followTitle
                self?.antigravityFollowDefaultItem?.state = notificationSettings.followsDefault(for: .antigravity) ? .on : .off
                for (mode, item) in self?.antigravityNotificationItems ?? [:] {
                    item.state = notificationSettings.overrides[.antigravity] == mode ? .on : .off
                }
            }
        }
    }

    private func invokeCodex(_ action: MenuAction) {
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            _ = try? client.perform(action)
            await self?.refreshStatus()
        }
    }

    @objc private func manageBots() { botProfilesWindowController.present() }
    @objc private func configureCodexBot() { setupWindowController.present() }
    @objc private func configureAntigravityBot() {
        NSApplication.shared.activate(ignoringOtherApps: true)
        botProfilesWindowController.presentAntigravityConfigEditor()
    }
    @objc private func authorizeCodexUser() { invokeCodex(.authorizeUser) }
    @objc private func authorizeAntigravityUser() {
        let store = self.botProfileStore
        Task.detached(priority: .userInitiated) {
            store.triggerAntigravityUserOAuth()
        }
    }

    @objc private func selectDefaultNotification(_ sender: NSMenuItem) {
        guard let rawValue = sender.representedObject as? String, let mode = NotificationMode(rawValue: rawValue) else { return }
        let store = self.botProfileStore
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            if let updated = try? store.saveDefaultNotificationMode(mode) {
                if updated.followsDefault(for: .codex) {
                    _ = try? client.perform(.notification(mode))
                }
                if updated.followsDefault(for: .antigravity) {
                    store.restart(kind: .antigravity)
                }
            }
            await self?.refreshStatus()
        }
    }

    @objc private func selectCodexNotification(_ sender: NSMenuItem) {
        guard let rawValue = sender.representedObject as? String else { return }
        let overrideMode = rawValue == "default" ? nil : NotificationMode(rawValue: rawValue)
        guard rawValue == "default" || overrideMode != nil else { return }
        let store = self.botProfileStore
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            if let updated = try? store.saveAgentNotificationOverride(kind: .codex, mode: overrideMode) {
                _ = try? client.perform(.notification(updated.effectiveMode(for: .codex)))
            }
            await self?.refreshStatus()
        }
    }

    @objc private func selectAntigravityNotification(_ sender: NSMenuItem) {
        guard let rawValue = sender.representedObject as? String else { return }
        let overrideMode = rawValue == "default" ? nil : NotificationMode(rawValue: rawValue)
        guard rawValue == "default" || overrideMode != nil else { return }
        let store = self.botProfileStore
        Task.detached(priority: .userInitiated) { [weak self] in
            _ = try? store.saveAgentNotificationOverride(kind: .antigravity, mode: overrideMode)
            store.restart(kind: .antigravity)
            await self?.refreshStatus()
        }
    }

    @objc private func restartBot(_ sender: NSMenuItem) {
        guard let rawValue = sender.representedObject as? String, let kind = AgentKind(rawValue: rawValue) else { return }
        let store = self.botProfileStore
        Task.detached(priority: .userInitiated) { [weak self] in
            store.restart(kind: kind)
            await self?.refreshStatus()
        }
    }

    @objc private func stopBot(_ sender: NSMenuItem) {
        guard let rawValue = sender.representedObject as? String, let kind = AgentKind(rawValue: rawValue) else { return }
        let store = self.botProfileStore
        Task.detached(priority: .userInitiated) { [weak self] in
            store.stop(kind: kind)
            await self?.refreshStatus()
        }
    }

    @objc private func checkFolderPermissions() {
        runFolderPermissionCheck(showSuccess: true)
    }

    private func runFolderPermissionCheck(showSuccess: Bool) {
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                let result = try client.preflightFolderPermissions()
                guard showSuccess || result.shouldNotifyOnLaunch else { return }
                let text = result.allGranted
                    ? "桌面、文稿和下载目录均可访问。"
                    : "尚未授权：\(result.deniedNames.joined(separator: "、"))。请在系统设置 → 隐私与安全性 → 文件与文件夹中允许 Agent2Feishu。"
                await MainActor.run { self?.showMessage(title: "本机目录权限", text: text) }
            } catch {
                guard showSuccess else { return }
                await MainActor.run { self?.showMessage(title: "无法检查目录权限", text: "请确认本机桥接已正确安装。") }
            }
        }
    }

    @objc private func codexProjectSettings() { presentProjectPicker(kind: .openChat) }
    @objc private func codexPermissionSettings() { presentProjectPicker(kind: .permissions) }
    @objc private func quit() { NSApplication.shared.terminate(nil) }

    private enum ProjectPickerKind { case openChat, permissions }

    private func presentProjectPicker(kind: ProjectPickerKind) {
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                let projects = try client.projects()
                await MainActor.run { self?.showProjectPicker(projects, kind: kind) }
            } catch {
                await MainActor.run { self?.showMessage(title: "无法读取项目", text: "请确认 Codex 桥接正在运行。") }
            }
        }
    }

    private func showProjectPicker(_ projects: [ProjectSummary], kind: ProjectPickerKind) {
        guard !projects.isEmpty else {
            showMessage(title: "暂无可用项目", text: "Codex 任务首次同步到飞书后会显示在这里。")
            return
        }
        let picker = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 360, height: 28))
        for project in projects { picker.addItem(withTitle: project.displayName) }
        let alert = NSAlert()
        alert.messageText = kind == .permissions ? "Codex 权限设置" : "Codex 项目设置"
        alert.informativeText = "请选择一个正在同步的任务。"
        alert.accessoryView = picker
        alert.addButton(withTitle: kind == .permissions ? "发送权限卡" : "打开飞书群")
        alert.addButton(withTitle: "取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let selected = projects[picker.indexOfSelectedItem]
        if kind == .openChat {
            var components = URLComponents(string: "https://applink.feishu.cn/client/chat/open")
            components?.queryItems = [URLQueryItem(name: "openChatId", value: selected.chatId)]
            if let url = components?.url { NSWorkspace.shared.open(url) }
            return
        }
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                try client.sendPermissions(threadId: selected.threadId)
                await MainActor.run { self?.showMessage(title: "已发送", text: "权限设置卡已发送到对应飞书群。") }
            } catch {
                await MainActor.run { self?.showMessage(title: "发送失败", text: "请确认桥接和飞书机器人连接正常。") }
            }
        }
    }

    private func makeMenuBarIcon() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: true) { rect in
            let s = min(rect.width, rect.height) / 24.0
            func pt(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
                NSPoint(x: rect.minX + x * s, y: rect.minY + y * s)
            }
            func rc(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> NSRect {
                NSRect(x: rect.minX + x * s, y: rect.minY + y * s, width: w * s, height: h * s)
            }

            NSColor.labelColor.setFill()
            NSColor.labelColor.setStroke()

            // Antenna stem & tip
            NSBezierPath(roundedRect: rc(11.1, 1.6, 1.8, 3.2), xRadius: 0.9 * s, yRadius: 0.9 * s).fill()
            NSBezierPath(ovalIn: rc(10.5, 0.4, 3.0, 3.0)).fill()

            // Side ears
            NSBezierPath(roundedRect: rc(1.2, 10.4, 2.0, 5.2), xRadius: 1.0 * s, yRadius: 1.0 * s).fill()
            NSBezierPath(roundedRect: rc(20.8, 10.4, 2.0, 5.2), xRadius: 1.0 * s, yRadius: 1.0 * s).fill()

            // Bot frame
            let framePath = NSBezierPath(roundedRect: rc(3.8, 5.0, 16.4, 16.0), xRadius: 4.2 * s, yRadius: 4.2 * s)
            framePath.lineWidth = 2.0 * s
            framePath.stroke()

            // Feishu wing inside (3 petals)
            let upperWing = NSBezierPath()
            upperWing.move(to: pt(7.6, 8.6))
            upperWing.line(to: pt(12.8, 8.6))
            upperWing.curve(to: pt(11.5, 13.1), controlPoint1: pt(13.2, 9.9), controlPoint2: pt(13.0, 11.6))
            upperWing.line(to: pt(9.7, 11.4))
            upperWing.close()
            upperWing.fill()

            let middlePetal = NSBezierPath()
            middlePetal.move(to: pt(11.1, 14.7))
            middlePetal.curve(to: pt(16.7, 11.7), controlPoint1: pt(12.2, 12.4), controlPoint2: pt(14.3, 11.4))
            middlePetal.curve(to: pt(11.1, 14.7), controlPoint1: pt(15.8, 14.2), controlPoint2: pt(13.8, 15.3))
            middlePetal.close()
            middlePetal.fill()

            let lowerBody = NSBezierPath()
            lowerBody.move(to: pt(6.4, 12.2))
            lowerBody.curve(to: pt(14.8, 16.0), controlPoint1: pt(8.3, 14.5), controlPoint2: pt(11.2, 15.8))
            lowerBody.curve(to: pt(7.0, 16.8), controlPoint1: pt(12.9, 17.9), controlPoint2: pt(9.5, 18.4))
            lowerBody.curve(to: pt(6.4, 12.2), controlPoint1: pt(6.1, 15.7), controlPoint2: pt(6.0, 13.7))
            lowerBody.close()
            lowerBody.fill()

            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "Agent2Feishu"
        return image
    }

    private func makeStatusDotImage(for state: BotRuntimeState) -> NSImage {
        let size = NSSize(width: 9, height: 9)
        let color: NSColor
        switch state {
        case .running: color = .systemGreen
        case .stopped: color = .systemOrange
        case .unconfigured: color = .tertiaryLabelColor
        }
        let image = NSImage(size: size, flipped: false) { rect in
            color.setFill()
            NSBezierPath(ovalIn: rect.insetBy(dx: 0.5, dy: 0.5)).fill()
            return true
        }
        image.isTemplate = false
        return image
    }

    private func showMessage(title: String, text: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.runModal()
    }
}

if let bridgeInvocation = CodexFeishuAppRuntime.bridgeInvocation(arguments: CommandLine.arguments) {
    exit(CodexFeishuAppRuntime.runBridge(bridgeInvocation))
} else {
    let application = NSApplication.shared
    let applicationDelegate = MenuBarApplication()
    application.delegate = applicationDelegate
    application.setActivationPolicy(.accessory)
    application.run()
    withExtendedLifetime(applicationDelegate) {}
}
