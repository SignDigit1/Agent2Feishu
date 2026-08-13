import Foundation
import Security

enum KeychainStoreError: Error, CustomStringConvertible {
    case status(OSStatus)

    var description: String {
        switch self {
        case .status(let status):
            return "Keychain operation failed (\(status))"
        }
    }
}

struct KeychainStore {
    func set(service: String, account: String, secret: Data) throws {
        try delete(service: service, account: account)
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData: secret,
        ]
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainStoreError.status(status) }
    }

    func get(service: String, account: String) throws -> Data? {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecReturnData: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw KeychainStoreError.status(status)
        }
        return data
    }

    func delete(service: String, account: String) throws {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainStoreError.status(status)
        }
    }
}

private func run(arguments: [String]) throws {
    guard arguments.count == 4 else {
        throw NSError(domain: "KeychainCLI", code: 2, userInfo: [NSLocalizedDescriptionKey: "Usage: codex-feishu-keychain <set|get|delete> <service> <account>"])
    }
    let command = arguments[1]
    let service = arguments[2]
    let account = arguments[3]
    let store = KeychainStore()
    switch command {
    case "set":
        let secret = FileHandle.standardInput.readDataToEndOfFile()
        try store.set(service: service, account: account, secret: secret)
    case "get":
        guard let secret = try store.get(service: service, account: account) else { exit(3) }
        try FileHandle.standardOutput.write(contentsOf: secret)
    case "delete":
        try store.delete(service: service, account: account)
    default:
        throw NSError(domain: "KeychainCLI", code: 2, userInfo: [NSLocalizedDescriptionKey: "Unknown Keychain command"])
    }
}

if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil {
    do {
        try run(arguments: CommandLine.arguments)
    } catch {
        FileHandle.standardError.write(Data("Keychain helper failed\n".utf8))
        exit(1)
    }
}
