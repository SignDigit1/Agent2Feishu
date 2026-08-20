import Foundation

struct SetupPayload: Codable, Equatable {
    let appId: String
    let appSecret: String
    let mobile: String
}

struct SetupCheckPayload: Codable, Equatable {
    let appId: String
    let appSecret: String
}

enum SetupCheckStatus: String, Codable, Equatable {
    case passed
    case missing
    case warning
    case pending
}

struct SetupCheckItem: Codable, Equatable {
    let id: String
    let status: SetupCheckStatus
    let title: String
    let detail: String
    let actionTitle: String?
    let actionUrl: String?
}

struct SetupGuide: Codable, Equatable {
    let validated: Bool
    let checks: [SetupCheckItem]

    static func parse(_ data: Data) throws -> SetupGuide {
        try JSONDecoder().decode(SetupGuide.self, from: data)
    }

    var hasBlockingIssues: Bool { checks.contains(where: { $0.status == .missing }) }
}

struct SetupFailure: Codable, Equatable {
    let code: String
    let message: String
}

struct SetupStatus: Codable, Equatable {
    let configured: Bool

    static func parse(_ data: Data) throws -> SetupStatus {
        try JSONDecoder().decode(SetupStatus.self, from: data)
    }
}

struct SetupInvocation: Equatable {
    let arguments: [String]
    let standardInput: Data
}

struct SetupPresentationState: Equatable {
    static let setupFailureMessage = "验证失败，请检查手机号、应用权限和数据范围后重试。"

    var appSecret: String = ""
    var mobile: String = ""
    private(set) var isSubmitting = false

    static func shouldAutoPresent(_ status: SetupStatus) -> Bool { !status.configured }

    static func userAuthorizationConfigurationURL(appId: String) -> URL? {
        let appId = appId.trimmingCharacters(in: .whitespacesAndNewlines)
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "_-"))
        guard !appId.isEmpty,
              let encodedAppId = appId.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return URL(string: "https://open.feishu.cn/app/\(encodedAppId)/safe")
    }

    static func validationFailureMessage(for payload: SetupPayload) -> String? {
        payload.appId.isEmpty || payload.appSecret.isEmpty || payload.mobile.isEmpty ? setupFailureMessage : nil
    }

    static func credentialsValidationFailureMessage(appId: String, appSecret: String) -> String? {
        appId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || appSecret.isEmpty
            ? "请输入 App ID 和 App Secret。"
            : nil
    }

    static func setupFailureMessage(for error: Error) -> String {
        guard case let ControlClientError.failed(_, data) = error,
              let failure = try? JSONDecoder().decode(SetupFailure.self, from: data),
              !failure.message.isEmpty else {
            return setupFailureMessage
        }
        return failure.message
    }

    mutating func beginSubmission() -> Bool {
        guard !isSubmitting else { return false }
        isSubmitting = true
        return true
    }

    mutating func finishSubmission(succeeded: Bool) {
        isSubmitting = false
        if succeeded {
            appSecret = ""
            mobile = ""
        }
    }
}

enum BridgeMenuStatus: String, Codable, Equatable {
    case connected
    case paused
    case feishuDisconnected = "feishu_disconnected"
    case codexUnavailable = "codex_unavailable"
    case bridgeUnavailable = "bridge_unavailable"

    var label: String {
        switch self {
        case .connected: return "已连接"
        case .paused: return "同步已暂停"
        case .feishuDisconnected: return "飞书断线"
        case .codexUnavailable: return "Codex 不可用"
        case .bridgeUnavailable: return "桥接未运行"
        }
    }

    static func parse(_ data: Data) throws -> BridgeMenuStatus {
        struct Payload: Decodable { let state: BridgeMenuStatus }
        return try JSONDecoder().decode(Payload.self, from: data).state
    }
}

struct ProjectSummary: Codable, Equatable, Sendable {
    let threadId: String
    let chatId: String
    let name: String
    let accessMode: String

    var displayName: String {
        let mode: String
        switch accessMode {
        case "read-only": mode = "只读"
        case "full-access": mode = "完全访问"
        default: mode = "工作区写入"
        }
        return "\(name)（\(mode)）"
    }
}

struct ProjectList: Codable, Equatable {
    let projects: [ProjectSummary]

    static func parse(_ data: Data) throws -> ProjectList {
        try JSONDecoder().decode(ProjectList.self, from: data)
    }
}

enum NotificationMode: String, Codable, CaseIterable, Equatable, Sendable {
    case smart
    case always
    case never

    var label: String {
        switch self {
        case .smart: return "智能提醒（锁屏时 @我）"
        case .always: return "始终提醒"
        case .never: return "从不提醒"
        }
    }
}

struct NotificationPreference: Codable, Equatable {
    let mode: NotificationMode

    static func parse(_ data: Data) throws -> NotificationPreference {
        try JSONDecoder().decode(NotificationPreference.self, from: data)
    }
}

struct FolderPermissionPreflight: Codable, Equatable, Sendable {
    struct Folder: Codable, Equatable, Sendable {
        let id: String
        let name: String
        let status: String
    }

    let folders: [Folder]
    let allGranted: Bool

    static func parse(_ data: Data) throws -> FolderPermissionPreflight {
        try JSONDecoder().decode(FolderPermissionPreflight.self, from: data)
    }

    static func check(
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        readDirectory: (URL) throws -> Void = { url in
            _ = try FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)
        }
    ) -> FolderPermissionPreflight {
        let targets = [
            (id: "desktop", name: "桌面", url: homeDirectory.appendingPathComponent("Desktop", isDirectory: true)),
            (id: "documents", name: "文稿", url: homeDirectory.appendingPathComponent("Documents", isDirectory: true)),
            (id: "downloads", name: "下载", url: homeDirectory.appendingPathComponent("Downloads", isDirectory: true)),
        ]
        let folders = targets.map { target -> Folder in
            do {
                try readDirectory(target.url)
                return Folder(id: target.id, name: target.name, status: "granted")
            } catch {
                let code = (error as NSError).code
                let status: String
                if code == NSFileReadNoPermissionError || code == NSFileWriteNoPermissionError {
                    status = "denied"
                } else if code == NSFileNoSuchFileError {
                    status = "unavailable"
                } else {
                    status = "error"
                }
                return Folder(id: target.id, name: target.name, status: status)
            }
        }
        return FolderPermissionPreflight(
            folders: folders,
            allGranted: folders.allSatisfy { $0.status == "granted" || $0.status == "unavailable" }
        )
    }

    var deniedNames: [String] {
        folders.filter { $0.status == "denied" || $0.status == "error" }.map(\.name)
    }

    var shouldNotifyOnLaunch: Bool { !allGranted }
}

enum MenuAction: Sendable {
    case notification(NotificationMode)
    case authorizeUser
}

enum ControlClientError: Error {
    case failed(Int32, Data)
    case setupNotConfigured
}

final class ControlClient: @unchecked Sendable {
    private let executableURL: URL

    init(executableURL: URL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ctl")) {
        self.executableURL = executableURL
    }

    static func arguments(for action: MenuAction) -> [String] {
        switch action {
        case .notification(let mode): return ["notification", mode.rawValue, "--json"]
        case .authorizeUser: return ["authorize-user", "--json"]
        }
    }

    static func setupInvocation(for payload: SetupPayload) throws -> SetupInvocation {
        SetupInvocation(arguments: ["setup", "--json-stdin"], standardInput: try JSONEncoder().encode(payload))
    }

    static func setupCheckInvocation(for payload: SetupCheckPayload) throws -> SetupInvocation {
        SetupInvocation(arguments: ["setup", "--check-json-stdin"], standardInput: try JSONEncoder().encode(payload))
    }

    func setupStatus() throws -> SetupStatus {
        try SetupStatus.parse(run(arguments: ["setup", "--status", "--json"]))
    }

    func configureBot(_ payload: SetupPayload) throws {
        let invocation = try Self.setupInvocation(for: payload)
        guard try SetupStatus.parse(run(arguments: invocation.arguments, standardInput: invocation.standardInput)).configured else {
            throw ControlClientError.setupNotConfigured
        }
    }

    func checkBot(_ payload: SetupCheckPayload) throws -> SetupGuide {
        let invocation = try Self.setupCheckInvocation(for: payload)
        return try SetupGuide.parse(run(arguments: invocation.arguments, standardInput: invocation.standardInput))
    }

    func status() throws -> BridgeMenuStatus {
        try BridgeMenuStatus.parse(run(arguments: ["status", "--json"]))
    }

    func notificationPreference() throws -> NotificationPreference {
        try NotificationPreference.parse(run(arguments: ["notification", "--json"]))
    }

    func preflightFolderPermissions() throws -> FolderPermissionPreflight {
        FolderPermissionPreflight.check()
    }

    func projects() throws -> [ProjectSummary] {
        try ProjectList.parse(run(arguments: ["project", "--list", "--json"])).projects
    }

    func sendPermissions(threadId: String) throws {
        _ = try run(arguments: ["project", threadId, "--permissions", "--json"])
    }

    @discardableResult
    func perform(_ action: MenuAction) throws -> Data {
        try run(arguments: Self.arguments(for: action))
    }

    private func run(arguments: [String], standardInput: Data? = nil) throws -> Data {
        let process = Process()
        let stdout = Pipe()
        let stderr = Pipe()
        let stdin = standardInput == nil ? nil : Pipe()
        process.executableURL = executableURL
        process.arguments = arguments
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = stderr
        try process.run()
        if let standardInput, let stdin {
            stdin.fileHandleForWriting.write(standardInput)
            try? stdin.fileHandleForWriting.close()
        }
        process.waitUntilExit()
        let output = stdout.fileHandleForReading.readDataToEndOfFile()
        let errorOutput = stderr.fileHandleForReading.readDataToEndOfFile()
        guard process.terminationStatus == 0 else { throw ControlClientError.failed(process.terminationStatus, errorOutput) }
        return output
    }
}
