# Feishu Native Setup Window Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a native macOS menu-bar setup window that validates and stores Feishu robot credentials without requiring Terminal.

**Architecture:** The Swift menu owns only presentation and passes one JSON payload over stdin to the installed control CLI. The control CLI validates the strict payload, reuses `SetupController` for Feishu verification and Keychain promotion, writes only bot Open ID to disk, and restarts the bridge. A status-only CLI operation lets the menu auto-open setup without reading or exposing credential values.

**Tech Stack:** Swift 6/AppKit/XCTest, TypeScript 6/Node.js/Vitest, macOS Keychain helper, Feishu Node SDK.

## Global Constraints

- App Secret must not appear in arguments, environment variables, plist, disk config, stdout, logs, or UI error details.
- The menu must always retain a “配置机器人…” action and auto-open setup only when active credentials are incomplete.
- Setup accepts exactly non-empty App ID, App Secret, and owner Open ID; one submission may be in flight per window.
- Setup failure preserves existing active credentials and shows a stable redacted message.
- Robot replacement, project settings, and permission settings are outside this change.

---

### Task 1: Add status and JSON-stdin setup commands

**Files:**
- Modify: `apps/control-cli/src/main.ts`
- Modify: `apps/control-cli/test/setup.test.ts`

**Interfaces:**
- Produces: `readInstalledSetupStatus(store): Promise<{configured:boolean}>`
- Produces: `runInstalledSetupJson(json, options): Promise<{botOpenId:string}>`
- Consumes: existing `runInstalledSetup()` and `CredentialManager`.

- [ ] **Step 1: Write failing tests**

Add tests proving incomplete Keychain state returns `{configured:false}`, complete state returns `{configured:true}` without secret material, valid strict JSON invokes safe setup, and missing/extra/empty fields fail before staging.

- [ ] **Step 2: Run tests to verify RED**

Run: `pnpm exec vitest run apps/control-cli/test/setup.test.ts`

Expected: FAIL because the two exported functions do not exist.

- [ ] **Step 3: Implement minimal CLI boundary**

Implement strict JSON parsing, status checks, `setup --status --json`, and `setup --json-stdin`. Entry-point failures print one stable redacted sentence without stack traces.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `pnpm exec vitest run apps/control-cli/test/setup.test.ts && pnpm --filter @codex-feishu/control-cli typecheck`

Expected: PASS.

### Task 2: Add native AppKit configuration window

**Files:**
- Create: `apps/macos/Sources/MenuBarApp/SetupWindowController.swift`
- Modify: `apps/macos/Sources/MenuBarApp/ControlClient.swift`
- Modify: `apps/macos/Sources/MenuBarApp/main.swift`
- Modify: `apps/macos/Tests/MenuBarAppTests/ControlClientTests.swift`

**Interfaces:**
- Produces: `SetupPayload`, `SetupStatus`, `SetupPresentationState`.
- Produces: `ControlClient.setupStatus()` and `ControlClient.configureBot(_:)`.
- Consumes: CLI commands `setup --status --json` and `setup --json-stdin`.

- [ ] **Step 1: Write failing Swift tests**

Test that setup status parses only a boolean, Secret is present only in stdin JSON and never in arguments, unconfigured startup requests presentation, duplicate submit is rejected, and success clears Secret.

- [ ] **Step 2: Run tests to verify RED**

Run: `swift test --package-path apps/macos`

Expected: FAIL because setup types and invocation behavior do not exist.

- [ ] **Step 3: Implement minimal client and window**

Add the permanent menu action and AppKit window with App ID, secure App Secret field, owner Open ID, validation state, redacted error label, and one in-flight submission. Auto-present only when `setupStatus().configured == false`.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `swift test --package-path apps/macos && swift build -c release --package-path apps/macos`

Expected: PASS.

### Task 3: Reinstall and verify the native setup path

**Files:**
- Modify: `docs/setup-feishu.md`
- Modify: `plugins/codex-feishu-sync/skills/codex-feishu-sync/SKILL.md`

**Interfaces:**
- Consumes: installed menu app and setup CLI.
- Produces: terminal-free documented setup flow.

- [ ] **Step 1: Update setup guidance**

Make the menu window the primary setup flow; keep the terminal command only as an optional recovery path.

- [ ] **Step 2: Run complete verification**

Run: `pnpm typecheck && pnpm test && pnpm build && swift test --package-path apps/macos && swift build -c release --package-path apps/macos && pnpm validate:plugin && git diff --check`

Expected: PASS.

- [ ] **Step 3: Reinstall and smoke-test**

Run: `pnpm --filter @codex-feishu/installer start -- install`, then verify LaunchAgent/menu state and invoke only the status-only setup command. Do not request or print real credentials.

Expected: menu installed; status reports unconfigured until the user submits the native window.

- [ ] **Step 4: Commit**

```bash
git add apps/control-cli apps/macos docs/setup-feishu.md plugins/codex-feishu-sync/skills pnpm-lock.yaml
git commit -m "feat: add native Feishu robot setup"
```

Expected: local commit on `feature/codex-feishu-sync`; no push.
