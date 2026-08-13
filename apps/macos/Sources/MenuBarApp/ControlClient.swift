import Foundation

enum BridgeMenuStatus: String, Codable, Equatable {
    case connected
    case paused
    case feishuDisconnected = "feishu_disconnected"
    case codexUnavailable = "codex_unavailable"

    var label: String {
        switch self {
        case .connected: return "已连接"
        case .paused: return "同步已暂停"
        case .feishuDisconnected: return "飞书断线"
        case .codexUnavailable: return "Codex 不可用"
        }
    }

    static func parse(_ data: Data) throws -> BridgeMenuStatus {
        struct Payload: Decodable { let state: BridgeMenuStatus }
        return try JSONDecoder().decode(Payload.self, from: data).state
    }
}

enum MenuAction {
    case pause
    case resume
    case projectSettings
    case permissionSettings
    case replaceBot
    case redactedLogs
}

enum ControlClientError: Error {
    case failed(Int32, Data)
}

final class ControlClient: @unchecked Sendable {
    private let executableURL: URL

    init(executableURL: URL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ctl")) {
        self.executableURL = executableURL
    }

    static func arguments(for action: MenuAction) -> [String] {
        switch action {
        case .pause: return ["pause", "--json"]
        case .resume: return ["resume", "--json"]
        case .projectSettings: return ["project"]
        case .permissionSettings: return ["project", "--permissions"]
        case .replaceBot: return ["replace-bot"]
        case .redactedLogs: return ["doctor", "--logs", "--redacted"]
        }
    }

    func status() throws -> BridgeMenuStatus {
        try BridgeMenuStatus.parse(run(arguments: ["status", "--json"]))
    }

    @discardableResult
    func perform(_ action: MenuAction) throws -> Data {
        try run(arguments: Self.arguments(for: action))
    }

    private func run(arguments: [String]) throws -> Data {
        let process = Process()
        let stdout = Pipe()
        let stderr = Pipe()
        process.executableURL = executableURL
        process.arguments = arguments
        process.standardOutput = stdout
        process.standardError = stderr
        try process.run()
        process.waitUntilExit()
        let output = stdout.fileHandleForReading.readDataToEndOfFile()
        let errorOutput = stderr.fileHandleForReading.readDataToEndOfFile()
        guard process.terminationStatus == 0 else { throw ControlClientError.failed(process.terminationStatus, errorOutput) }
        return output
    }
}
