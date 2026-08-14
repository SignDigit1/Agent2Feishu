import AccessibilityInput
import Foundation

struct Output: Encodable {
    let status: String
    let reason: String
}

do {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    let request = try JSONDecoder().decode(AccessibilityInputRequest.self, from: data)
    let result = await AccessibilityInputSender().send(request)
    let output: Output
    switch result {
    case .sent: output = Output(status: "sent", reason: "sent")
    case let .retryable(reason): output = Output(status: "retryable", reason: reason)
    case let .ambiguous(reason): output = Output(status: "ambiguous", reason: reason)
    }
    FileHandle.standardOutput.write(try JSONEncoder().encode(output))
} catch {
    FileHandle.standardOutput.write(try JSONEncoder().encode(Output(status: "retryable", reason: "invalid_input")))
    exit(2)
}
