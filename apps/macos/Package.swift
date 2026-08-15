// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "CodexFeishuMac",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "codex-feishu-keychain", targets: ["KeychainCLI"]),
        .executable(name: "CodexFeishuMenu", targets: ["MenuBarApp"]),
        .executable(name: "CodexFeishuBridge", targets: ["BridgeLauncher"]),
        .library(name: "AccessibilityInput", targets: ["AccessibilityInput"]),
        .executable(name: "codex-feishu-ui-send", targets: ["AccessibilityInputCLI"]),
    ],
    targets: [
        .executableTarget(
            name: "KeychainCLI",
            linkerSettings: [.linkedFramework("Security")]
        ),
        .testTarget(name: "KeychainCLITests", dependencies: ["KeychainCLI"]),
        .executableTarget(name: "MenuBarApp"),
        .executableTarget(name: "BridgeLauncher"),
        .testTarget(name: "MenuBarAppTests", dependencies: ["MenuBarApp"]),
        .target(
            name: "AccessibilityInput",
            linkerSettings: [.linkedFramework("AppKit"), .linkedFramework("ApplicationServices")]
        ),
        .executableTarget(name: "AccessibilityInputCLI", dependencies: ["AccessibilityInput"]),
        .testTarget(name: "AccessibilityInputTests", dependencies: ["AccessibilityInput"]),
    ]
)
