import Foundation
import XCTest
@testable import KeychainCLI

final class KeychainCLITests: XCTestCase {
    func testSecretRoundTripAndDelete() throws {
        let store = KeychainStore()
        let service = "test.codex-feishu-sync.\(UUID().uuidString)"
        defer { try? store.delete(service: service, account: "default") }

        try store.set(service: service, account: "default", secret: Data("secret".utf8))
        XCTAssertEqual(try store.get(service: service, account: "default"), Data("secret".utf8))
        try store.delete(service: service, account: "default")
        XCTAssertNil(try store.get(service: service, account: "default"))
    }
}
