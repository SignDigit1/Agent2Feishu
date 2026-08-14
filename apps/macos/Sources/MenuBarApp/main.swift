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
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        menu.addItem(.separator())
        add("配置机器人…", action: #selector(configureBot))
        add("暂停同步", action: #selector(pause))
        add("恢复同步", action: #selector(resume))
        addNotificationMenu()
        add("重新授权飞书用户身份…", action: #selector(authorizeUser))
        add("项目设置", action: #selector(projectSettings))
        add("权限设置", action: #selector(permissionSettings))
        add("更换机器人", action: #selector(replaceBot))
        add("查看脱敏日志", action: #selector(redactedLogs))
        menu.addItem(.separator())
        add("退出", action: #selector(quit))
        statusItem.menu = menu
        statusItem.button?.title = "Codex ↔ 飞书"
        refreshStatus()
        setupWindowController.presentIfNeeded()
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
            let status = (try? client.status()) ?? .codexUnavailable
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
    @objc private func projectSettings() { invoke(.projectSettings) }
    @objc private func permissionSettings() { invoke(.permissionSettings) }
    @objc private func replaceBot() { invoke(.replaceBot) }
    @objc private func redactedLogs() { invoke(.redactedLogs) }
    @objc private func quit() { NSApplication.shared.terminate(nil) }
}

let application = NSApplication.shared
let applicationDelegate = MenuBarApplication()
application.delegate = applicationDelegate
application.setActivationPolicy(.accessory)
application.run()
withExtendedLifetime(applicationDelegate) {}
