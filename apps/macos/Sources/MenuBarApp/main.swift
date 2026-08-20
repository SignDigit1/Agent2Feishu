import AppKit
import Foundation

@MainActor
final class MenuBarApplication: NSObject, NSApplicationDelegate {
    private let client = ControlClient()
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let statusMenuItem = NSMenuItem(title: BridgeMenuStatus.codexUnavailable.label, action: nil, keyEquivalent: "")
    private var notificationItems: [NotificationMode: NSMenuItem] = [:]
    private var timer: Timer?
    private lazy var setupWindowController = SetupWindowController(client: client)

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApplication.shared.mainMenu = EditingMenuFactory.make()
        menu.autoenablesItems = false
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        menu.addItem(.separator())
        add("配置机器人…", action: #selector(configureBot))
        add("暂停同步", action: #selector(pause))
        add("恢复同步", action: #selector(resume))
        addNotificationMenu()
        add("重新授权飞书用户身份…", action: #selector(authorizeUser))
        add("检查本机目录权限…", action: #selector(checkFolderPermissions))
        add("项目设置", action: #selector(projectSettings))
        add("权限设置", action: #selector(permissionSettings))
        add("查看脱敏日志", action: #selector(redactedLogs))
        menu.addItem(.separator())
        add("退出", action: #selector(quit))
        statusItem.menu = menu
        statusItem.button?.title = "Codex ↔ 飞书"
        refreshStatus()
        setupWindowController.presentIfNeeded()
        runFolderPermissionCheck(showSuccess: false)
        timer = Timer(timeInterval: 2, target: self, selector: #selector(refreshStatus), userInfo: nil, repeats: true)
        RunLoop.main.add(timer!, forMode: .common)
    }

    private func add(_ title: String, action: Selector) {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        menu.addItem(item)
    }

    private func addNotificationMenu() {
        let root = NSMenuItem(title: "提醒方式", action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: "提醒方式")
        for mode in NotificationMode.allCases {
            let item = NSMenuItem(title: mode.label, action: #selector(selectNotification(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = mode.rawValue
            item.state = mode == .smart ? .on : .off
            submenu.addItem(item)
            notificationItems[mode] = item
        }
        root.submenu = submenu
        menu.addItem(root)
    }

    @objc private func refreshStatus() {
        let client = self.client
        Task.detached(priority: .utility) { [weak self] in
            let status = (try? client.status()) ?? .bridgeUnavailable
            let notificationMode = (try? client.notificationPreference().mode) ?? .smart
            await MainActor.run {
                self?.statusMenuItem.title = status.label
                self?.statusItem.button?.toolTip = status.label
                for (mode, item) in self?.notificationItems ?? [:] {
                    item.state = mode == notificationMode ? .on : .off
                }
            }
        }
    }

    private func invoke(_ action: MenuAction) {
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            _ = try? client.perform(action)
            await self?.refreshStatus()
        }
    }

    @objc private func pause() { invoke(.pause) }
    @objc private func configureBot() { setupWindowController.present() }
    @objc private func resume() { invoke(.resume) }
    @objc private func selectNotification(_ sender: NSMenuItem) {
        guard let rawValue = sender.representedObject as? String, let mode = NotificationMode(rawValue: rawValue) else { return }
        invoke(.notification(mode))
    }
    @objc private func authorizeUser() { invoke(.authorizeUser) }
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
                    : "尚未授权：\(result.deniedNames.joined(separator: "、"))。请在系统设置 → 隐私与安全性 → 文件与文件夹中允许 Codex Feishu Sync Runtime。"
                await MainActor.run { self?.showMessage(title: "本机目录权限", text: text) }
            } catch {
                guard showSuccess else { return }
                await MainActor.run { self?.showMessage(title: "无法检查目录权限", text: "请确认本机桥接已正确安装。") }
            }
        }
    }
    @objc private func projectSettings() { presentProjectPicker(kind: .openChat) }
    @objc private func permissionSettings() { presentProjectPicker(kind: .permissions) }
    @objc private func redactedLogs() { invoke(.redactedLogs) }
    @objc private func quit() { NSApplication.shared.terminate(nil) }

    private enum ProjectPickerKind { case openChat, permissions }

    private func presentProjectPicker(kind: ProjectPickerKind) {
        let client = self.client
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                let projects = try client.projects()
                await MainActor.run { self?.showProjectPicker(projects, kind: kind) }
            } catch {
                await MainActor.run { self?.showMessage(title: "无法读取项目", text: "请确认本机桥接正在运行。") }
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
        alert.messageText = kind == .permissions ? "权限设置" : "项目设置"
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

    private func showMessage(title: String, text: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.runModal()
    }
}

let application = NSApplication.shared
let applicationDelegate = MenuBarApplication()
application.delegate = applicationDelegate
application.setActivationPolicy(.accessory)
application.run()
withExtendedLifetime(applicationDelegate) {}
