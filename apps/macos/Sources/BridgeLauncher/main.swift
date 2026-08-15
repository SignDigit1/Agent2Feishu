import Foundation

let arguments = CommandLine.arguments
guard arguments.count == 3 else {
    FileHandle.standardError.write(Data("Codex Feishu Sync bridge launcher received invalid arguments\n".utf8))
    exit(64)
}

let bridge = Process()
bridge.executableURL = URL(fileURLWithPath: arguments[1])
bridge.arguments = [arguments[2]]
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
    exit(bridge.terminationStatus)
} catch {
    FileHandle.standardError.write(Data("Codex Feishu Sync bridge could not start\n".utf8))
    exit(70)
}
