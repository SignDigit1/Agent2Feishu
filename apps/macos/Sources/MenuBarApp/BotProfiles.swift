import Foundation

enum AgentKind: String, CaseIterable, Sendable {
    case codex
    case antigravity

    var displayName: String {
        switch self {
        case .codex: return "Codex"
        case .antigravity: return "Antigravity"
        }
    }

    var badgeLabel: String {
        switch self {
        case .codex: return "CX"
        case .antigravity: return "AG"
        }
    }

    var defaultChatPrefix: String {
        switch self {
        case .codex: return ""
        case .antigravity: return "[AG]"
        }
    }

    var launchAgentLabel: String {
        switch self {
        case .codex: return "com.codex-feishu-sync.bridge"
        case .antigravity: return "com.antigravity-feishu-sync.bridge"
        }
    }

    func applicationSupportDirectory(homeDirectory: URL) -> URL {
        let appSupport = homeDirectory
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
        switch self {
        case .codex:
            return appSupport.appendingPathComponent("Codex Feishu Sync", isDirectory: true)
        case .antigravity:
            return appSupport.appendingPathComponent("Antigravity Feishu Sync", isDirectory: true)
        }
    }
}

enum BotRuntimeState: Equatable, Sendable {
    case running(pid: Int?)
    case stopped
    case unconfigured

    var label: String {
        switch self {
        case .running: return "运行中"
        case .stopped: return "已停止"
        case .unconfigured: return "未配置"
        }
    }

    var indicator: String {
        switch self {
        case .running: return "●"
        case .stopped: return "○"
        case .unconfigured: return "◌"
        }
    }
}

struct BotProfileSnapshot: Equatable, Sendable {
    let kind: AgentKind
    let appId: String?
    let botOpenId: String?
    let chatNamePrefix: String
    let defaultModel: String?
    let state: BotRuntimeState

    var menuTitle: String {
        switch state {
        case .running:
            return kind.displayName
        case .stopped:
            return "\(kind.displayName)（已停止）"
        case .unconfigured:
            return "\(kind.displayName)（未配置）"
        }
    }
}

struct AntigravityBotConfigUpdate: Sendable {
    let appId: String
    let appSecret: String
    let chatNamePrefix: String
    let defaultModel: String
}

struct NotificationSettingsState: Equatable, Sendable {
    let defaultMode: NotificationMode
    let overrides: [AgentKind: NotificationMode]

    func effectiveMode(for kind: AgentKind) -> NotificationMode {
        overrides[kind] ?? defaultMode
    }

    func followsDefault(for kind: AgentKind) -> Bool {
        overrides[kind] == nil
    }
}

final class BotProfileStore: Sendable {
    typealias LaunchctlRunner = @Sendable (_ arguments: [String]) -> (exitCode: Int32, stdout: String)

    private let homeDirectory: URL
    private let uid: uid_t
    private let runLaunchctl: LaunchctlRunner

    init(
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        uid: uid_t = getuid(),
        runLaunchctl: @escaping LaunchctlRunner = BotProfileStore.defaultLaunchctlRunner
    ) {
        self.homeDirectory = homeDirectory
        self.uid = uid
        self.runLaunchctl = runLaunchctl
    }

    func loadAll() -> [BotProfileSnapshot] {
        AgentKind.allCases.map(load(kind:))
    }

    func load(kind: AgentKind) -> BotProfileSnapshot {
        let dir = kind.applicationSupportDirectory(homeDirectory: homeDirectory)
        let configURL = dir.appendingPathComponent("config.json")
        let config = readJsonDictionary(at: configURL)

        let appId = (config["appId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let botOpenId = (config["botOpenId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawPrefix = (config["chatNamePrefix"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let chatNamePrefix = rawPrefix ?? kind.defaultChatPrefix
        let defaultModel = (config["defaultModel"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

        let configured = (botOpenId != nil && !(botOpenId?.isEmpty ?? true)) || (appId != nil && !(appId?.isEmpty ?? true))
        let state = inspectLaunchAgentState(label: kind.launchAgentLabel, configured: configured)

        return BotProfileSnapshot(
            kind: kind,
            appId: appId?.isEmpty == true ? nil : appId,
            botOpenId: botOpenId?.isEmpty == true ? nil : botOpenId,
            chatNamePrefix: chatNamePrefix,
            defaultModel: defaultModel?.isEmpty == true ? nil : defaultModel,
            state: state
        )
    }

    func saveAntigravityConfig(_ update: AntigravityBotConfigUpdate) throws {
        let dir = AgentKind.antigravity.applicationSupportDirectory(homeDirectory: homeDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let configURL = dir.appendingPathComponent("config.json")
        var config = readJsonDictionary(at: configURL)
        config["appId"] = update.appId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !update.appSecret.isEmpty {
            config["appSecret"] = update.appSecret
        }
        config["chatNamePrefix"] = update.chatNamePrefix.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedModel = update.defaultModel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedModel.isEmpty {
            config["defaultModel"] = trimmedModel
        }
        if (config["installNonce"] as? String)?.isEmpty ?? true {
            config["installNonce"] = UUID().uuidString
        }
        let data = try JSONSerialization.data(withJSONObject: config, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: configURL, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: configURL.path)
    }

    @discardableResult
    func restart(kind: AgentKind) -> Bool {
        let target = "gui/\(uid)/\(kind.launchAgentLabel)"
        let result = runLaunchctl(["kickstart", "-k", target])
        return result.exitCode == 0
    }

    @discardableResult
    func stop(kind: AgentKind) -> Bool {
        let target = "gui/\(uid)/\(kind.launchAgentLabel)"
        let result = runLaunchctl(["kill", "SIGTERM", target])
        return result.exitCode == 0
    }

    func loadNotificationSettings() -> NotificationSettingsState {
        let url = agent2FeishuSettingsURL()
        let dict = readJsonDictionary(at: url)
        let defaultMode = (dict["defaultNotificationMode"] as? String).flatMap(NotificationMode.init(rawValue:)) ?? .smart
        var overrides: [AgentKind: NotificationMode] = [:]
        if let rawOverrides = dict["overrides"] as? [String: String] {
            for kind in AgentKind.allCases {
                if let raw = rawOverrides[kind.rawValue], let mode = NotificationMode(rawValue: raw) {
                    overrides[kind] = mode
                }
            }
        }
        return NotificationSettingsState(defaultMode: defaultMode, overrides: overrides)
    }

    func saveDefaultNotificationMode(_ mode: NotificationMode) throws -> NotificationSettingsState {
        var current = loadNotificationSettings()
        current = NotificationSettingsState(defaultMode: mode, overrides: current.overrides)
        try writeNotificationSettings(current)
        if current.followsDefault(for: .antigravity) {
            try saveAntigravityNotificationMode(mode)
        }
        return current
    }

    func saveAgentNotificationOverride(kind: AgentKind, mode: NotificationMode?) throws -> NotificationSettingsState {
        let current = loadNotificationSettings()
        var overrides = current.overrides
        if let mode {
            overrides[kind] = mode
        } else {
            overrides.removeValue(forKey: kind)
        }
        let updated = NotificationSettingsState(defaultMode: current.defaultMode, overrides: overrides)
        try writeNotificationSettings(updated)
        if kind == .antigravity {
            try saveAntigravityNotificationMode(updated.effectiveMode(for: .antigravity))
        }
        return updated
    }

    private func agent2FeishuSettingsURL() -> URL {
        homeDirectory
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
            .appendingPathComponent("Agent2Feishu", isDirectory: true)
            .appendingPathComponent("settings.json")
    }

    private func writeNotificationSettings(_ state: NotificationSettingsState) throws {
        let url = agent2FeishuSettingsURL()
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var rawOverrides: [String: String] = [:]
        for (kind, mode) in state.overrides {
            rawOverrides[kind.rawValue] = mode.rawValue
        }
        let payload: [String: Any] = [
            "defaultNotificationMode": state.defaultMode.rawValue,
            "overrides": rawOverrides,
        ]
        let data = try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    func antigravityNotificationMode() -> NotificationMode {
        let dir = AgentKind.antigravity.applicationSupportDirectory(homeDirectory: homeDirectory)
        let url = dir.appendingPathComponent("notification-mode.json")
        let dict = readJsonDictionary(at: url)
        if let raw = dict["mode"] as? String, let mode = NotificationMode(rawValue: raw) {
            return mode
        }
        return .always
    }

    func saveAntigravityNotificationMode(_ mode: NotificationMode) throws {
        let dir = AgentKind.antigravity.applicationSupportDirectory(homeDirectory: homeDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let url = dir.appendingPathComponent("notification-mode.json")
        let data = try JSONSerialization.data(withJSONObject: ["mode": mode.rawValue], options: [.prettyPrinted])
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    func triggerAntigravityUserOAuth() {
        let oauthBundlePath = AgentKind.antigravity
            .applicationSupportDirectory(homeDirectory: homeDirectory)
            .appendingPathComponent("current/js/oauth.cjs")
            .path
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = [
            "-lc",
            "export PATH=\"/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/$(ls -1 \"$HOME/.nvm/versions/node\" 2>/dev/null | tail -n 1)/bin:$PATH\"; node \"\(oauthBundlePath)\" && /bin/launchctl kickstart -k \"gui/\(uid)/\(AgentKind.antigravity.launchAgentLabel)\"",
        ]
        process.standardOutput = Pipe()
        process.standardError = Pipe()
        try? process.run()
    }

    static func parseLaunchctlState(output: String) -> BotRuntimeState {
        var isRunning = false
        var pid: Int?
        for rawLine in output.split(separator: "\n") {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line == "state = running" {
                isRunning = true
            } else if line.hasPrefix("pid = ") {
                let value = line.replacingOccurrences(of: "pid = ", with: "").trimmingCharacters(in: .whitespaces)
                pid = Int(value)
            }
        }
        return isRunning ? .running(pid: pid) : .stopped
    }

    private func inspectLaunchAgentState(label: String, configured: Bool) -> BotRuntimeState {
        let target = "gui/\(uid)/\(label)"
        let result = runLaunchctl(["print", target])
        guard result.exitCode == 0 else {
            return configured ? .stopped : .unconfigured
        }
        let parsed = Self.parseLaunchctlState(output: result.stdout)
        if case .stopped = parsed, !configured {
            return .unconfigured
        }
        return parsed
    }

    private func readJsonDictionary(at url: URL) -> [String: Any] {
        guard let data = try? Data(contentsOf: url),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return [:]
        }
        return object
    }

    static func defaultLaunchctlRunner(arguments: [String]) -> (exitCode: Int32, stdout: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = arguments
        let outPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = Pipe()
        do {
            try process.run()
            process.waitUntilExit()
            let data = outPipe.fileHandleForReading.readDataToEndOfFile()
            return (process.terminationStatus, String(data: data, encoding: .utf8) ?? "")
        } catch {
            return (1, "")
        }
    }
}
