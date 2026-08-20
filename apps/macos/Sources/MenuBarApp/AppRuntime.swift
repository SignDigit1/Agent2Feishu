import Foundation

enum CodexFeishuAppRuntime {
    struct BridgeInvocation: Equatable {
        let runtimePath: String
        let scriptPath: String
    }

    static func bridgeInvocation(arguments: [String]) -> BridgeInvocation? {
        guard arguments.count == 3 else { return nil }
        return BridgeInvocation(runtimePath: arguments[1], scriptPath: arguments[2])
    }

    static func runBridge(_ invocation: BridgeInvocation) -> Int32 {
        let bridge = Process()
        bridge.executableURL = URL(fileURLWithPath: invocation.runtimePath)
        bridge.arguments = [invocation.scriptPath]
        bridge.standardInput = FileHandle.standardInput
        bridge.standardOutput = FileHandle.standardOutput
        bridge.standardError = FileHandle.standardError

        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        let terminationSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
        let interruptSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
        for source in [terminationSource, interruptSource] {
            source.setEventHandler {
                if bridge.isRunning { bridge.terminate() }
            }
            source.resume()
        }

        do {
            try bridge.run()
            bridge.waitUntilExit()
            terminationSource.cancel()
            interruptSource.cancel()
            return bridge.terminationStatus
        } catch {
            FileHandle.standardError.write(Data("Codex Feishu Sync bridge could not start\n".utf8))
            return 70
        }
    }
}
