// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "CodexFeishuMac",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "codex-feishu-keychain", targets: ["KeychainCLI"]),
        .executable(name: "CodexFeishuMenu", targets: ["MenuBarApp"]),
    ],
    targets: [
        .executableTarget(
            name: "KeychainCLI",
            linkerSettings: [.linkedFramework("Security")]
        ),
        .testTarget(name: "KeychainCLITests", dependencies: ["KeychainCLI"]),
        .executableTarget(name: "MenuBarApp"),
        .testTarget(name: "MenuBarAppTests", dependencies: ["MenuBarApp"]),
    ]
)
