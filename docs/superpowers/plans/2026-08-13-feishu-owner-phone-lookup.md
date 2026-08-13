# Feishu Owner Phone Lookup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace manual Owner Open ID entry with a native phone-number field that resolves and safely stores the matching Feishu Open ID.

**Architecture:** A focused TypeScript resolver validates one phone number, calls Feishu SDK `contact.user.batchGetId`, and accepts exactly one active user. The existing setup controller stages credentials, resolves the owner, and promotes Keychain values only after all remote checks pass. The Swift menu continues to pass a single strict JSON payload over stdin and never puts the App Secret or phone number in argv, environment variables, plist, config, or logs.

**Tech Stack:** TypeScript 6, Node.js, Vitest 4, `@larksuiteoapi/node-sdk` 1.73.0, Swift 6, AppKit, XCTest, macOS Keychain helper.

## Global Constraints

- The only new Feishu application scope is `contact:user.id:readonly`; owner lookup adds no event subscription and does not require `im:message.p2p_msg:readonly`.
- Mainland China input is exactly 11 digits beginning with `1`; other regions use an E.164-style `+` followed by 8–15 digits.
- The SDK request is exactly `contact.user.batchGetId({params:{user_id_type:"open_id"},data:{mobiles:[mobile],include_resigned:false}})`.
- Accept exactly one response user whose `user_id` is a non-empty `ou_` Open ID, `is_activated === true`, and whose frozen, resigned, exited, and unjoined flags are not true.
- App Secret and mobile travel only through stdin and transient memory. They must not appear in argv, environment variables, plist, config, Keychain mobile entries, stdout, or persistent logs.
- Any validation, lookup, write, or restart failure preserves existing active credentials and removes staged credentials.
- The CLI returns only `{configured:true}` on success and fixed redacted errors on failure.
- Robot replacement, group mapping, Codex task synchronization, and approval behavior are outside this change.

## File Map

- `apps/control-cli/src/owner-lookup.ts`: phone normalization, SDK request adapter, strict response parsing.
- `apps/control-cli/test/owner-lookup.test.ts`: phone, request-envelope, user-count, user-state, and malformed-response tests.
- `apps/control-cli/src/main.ts`: setup orchestration, strict stdin payload, Keychain promotion, installed CLI wiring.
- `apps/control-cli/test/setup.test.ts`: transaction-like setup behavior and privacy boundary tests.
- `apps/control-cli/test/runtime-bundle.test.ts`: built JavaScript setup/status smoke tests.
- `apps/macos/Sources/MenuBarApp/ControlClient.swift`: Codable phone payload and stdin-only invocation.
- `apps/macos/Sources/MenuBarApp/SetupWindowController.swift`: native phone field and redacted submission state.
- `apps/macos/Tests/MenuBarAppTests/ControlClientTests.swift`: payload, state, privacy, and input tests.
- `docs/setup-feishu.md`: exact scope, data-range, and native setup instructions.
- `plugins/codex-feishu-sync/skills/codex-feishu-sync/SKILL.md`: installed plugin setup guidance.
- `plugins/codex-feishu-sync/.codex-plugin/plugin.json`: cachebuster version for local plugin refresh.

---

### Task 1: Add a strict Feishu owner lookup unit

**Files:**
- Create: `apps/control-cli/src/owner-lookup.ts`
- Create: `apps/control-cli/test/owner-lookup.test.ts`

**Interfaces:**
- Produces: `normalizeFeishuMobile(value: string): string`
- Produces: `parseOwnerLookupResponse(value: unknown): { ownerOpenId: string }`
- Produces: `requestOfficialOwnerLookup(credentials: {appId:string; appSecret:string}, mobile: string): Promise<unknown>`
- Consumes: `Client.contact.user.batchGetId` from `@larksuiteoapi/node-sdk` 1.73.0.

- [ ] **Step 1: Write phone-format failing tests**

```ts
expect(normalizeFeishuMobile(" 13800138000 ")).toBe("13800138000");
expect(normalizeFeishuMobile("+41446681800")).toBe("+41446681800");
for (const invalid of ["138 0013 8000", "8613800138000", "+012345678", "123", ""]) {
  expect(() => normalizeFeishuMobile(invalid)).toThrow("Invalid Feishu mobile");
}
```

- [ ] **Step 2: Run the phone tests to verify RED**

Run: `pnpm exec vitest run apps/control-cli/test/owner-lookup.test.ts -t "normalizes supported phone numbers"`

Expected: FAIL because `owner-lookup.ts` does not exist.

- [ ] **Step 3: Implement minimal phone normalization**

```ts
export function normalizeFeishuMobile(value: string): string {
  const mobile = value.trim();
  if (/^1\d{10}$/u.test(mobile) || /^\+[1-9]\d{7,14}$/u.test(mobile)) return mobile;
  throw new Error("Invalid Feishu mobile");
}
```

- [ ] **Step 4: Add failing response and official-envelope tests**

Cover `code !== 0`, absent `data.user_list`, zero users, two users, missing/non-`ou_` IDs, missing activation, and every unsafe status flag. Inject a fake SDK client and assert the exact payload:

```ts
expect(batchGetId).toHaveBeenCalledWith({
  params: { user_id_type: "open_id" },
  data: { mobiles: ["13800138000"], include_resigned: false },
});
```

- [ ] **Step 5: Run response tests to verify RED**

Run: `pnpm exec vitest run apps/control-cli/test/owner-lookup.test.ts`

Expected: FAIL because response parsing and the official adapter are missing.

- [ ] **Step 6: Implement strict parsing and SDK adapter**

Use structural runtime checks; do not include `msg`, mobile, or the raw SDK response in thrown errors. `parseOwnerLookupResponse` returns only `{ownerOpenId}`. Construct `new Client(credentials)` inside `requestOfficialOwnerLookup` and call the exact SDK method and envelope from Global Constraints.

- [ ] **Step 7: Verify and commit the resolver**

Run: `pnpm exec vitest run apps/control-cli/test/owner-lookup.test.ts && pnpm --filter @codex-feishu/control-cli typecheck`

Expected: PASS.

```bash
git add apps/control-cli/src/owner-lookup.ts apps/control-cli/test/owner-lookup.test.ts
git commit -m "feat: resolve Feishu owner by phone"
```

### Task 2: Integrate phone lookup into safe setup promotion

**Files:**
- Modify: `apps/control-cli/src/main.ts`
- Modify: `apps/control-cli/test/setup.test.ts`
- Modify: `apps/control-cli/test/runtime-bundle.test.ts`

**Interfaces:**
- Consumes: `normalizeFeishuMobile`, `parseOwnerLookupResponse`, and `requestOfficialOwnerLookup` from Task 1.
- Produces: `SetupController.setup(input: {appId:string; appSecret:string; mobile:string}): Promise<{botOpenId:string}>`.
- Produces: `runInstalledSetupJson(text, options): Promise<{configured:true}>` with strict `{appId,appSecret,mobile}` input.
- Preserves: `replaceBot(input: {appId:string; appSecret:string; ownerOpenId:string})` and its existing confirmation flow.

- [ ] **Step 1: Write failing controller transaction tests**

Change the setup fake gateway to expose:

```ts
lookupOwnerByMobile(input: { appId: string; appSecret: string; mobile: string }): Promise<{ ownerOpenId: string }>;
```

Assert the order `stage → validateCredentials → lookupOwnerByMobile → promote → writeConfig`, and assert the stored owner is the lookup result rather than user input. For bot validation failure, lookup failure, malformed response, and config write failure, assert staged keys are removed and pre-existing active keys remain byte-for-byte unchanged.

- [ ] **Step 2: Run setup tests to verify RED**

Run: `pnpm exec vitest run apps/control-cli/test/setup.test.ts -t "phone|owner lookup|strict JSON"`

Expected: FAIL because setup still consumes `ownerOpenId`.

- [ ] **Step 3: Implement the controller and installed adapters**

Change initial setup only:

```ts
const identity = await this.#robot.validateCredentials(credentials);
const { ownerOpenId } = await this.#robot.lookupOwnerByMobile({ ...credentials, mobile: input.mobile });
await this.#credentials.promote({ ownerOpenId, installNonce: this.#createInstallNonce() });
await this.#writeConfig({ botOpenId: identity.botOpenId });
```

Wire the installed gateway through `requestOfficialOwnerLookup` and `parseOwnerLookupResponse`. Keep `confirmOwner` only for `replaceBot`. Replace the interactive `Owner Open ID` prompt with `Feishu Mobile`.

- [ ] **Step 4: Enforce the strict JSON and redacted result boundary**

Accept exactly three non-empty string keys sorted as `appId,appSecret,mobile`; normalize the phone before staging. Reject old `ownerOpenId`, extra keys, whitespace-only values, malformed JSON, and payloads above the existing 64 KiB stdin limit. Return only:

```ts
return { configured: true as const };
```

- [ ] **Step 5: Add built-runtime privacy coverage**

Extend `runtime-bundle.test.ts` to run the built status operation and inspect the generated launcher inputs. Assert neither a fixture mobile nor Secret appears in argv, environment additions, config JSON, stdout, or stderr. Do not perform a real network request.

- [ ] **Step 6: Verify and commit CLI integration**

Run: `pnpm exec vitest run apps/control-cli/test && pnpm --filter @codex-feishu/control-cli typecheck && pnpm --filter @codex-feishu/control-cli build`

Expected: PASS.

```bash
git add apps/control-cli/src/main.ts apps/control-cli/test/setup.test.ts apps/control-cli/test/runtime-bundle.test.ts
git commit -m "feat: configure Feishu owner from mobile"
```

### Task 3: Replace the native Open ID field with a phone field

**Files:**
- Modify: `apps/macos/Sources/MenuBarApp/ControlClient.swift`
- Modify: `apps/macos/Sources/MenuBarApp/SetupWindowController.swift`
- Modify: `apps/macos/Tests/MenuBarAppTests/ControlClientTests.swift`

**Interfaces:**
- Produces: `SetupPayload(appId: String, appSecret: String, mobile: String)`.
- Produces: `SetupPresentationState` that clears both `appSecret` and `mobile` after success.
- Consumes: CLI `setup --json-stdin` and `{configured:true}` response from Task 2.

- [ ] **Step 1: Write failing Swift payload and state tests**

```swift
let payload = SetupPayload(appId: "cli-app", appSecret: "secret-value", mobile: "13800138000")
let invocation = try ControlClient.setupInvocation(for: payload)
XCTAssertEqual(invocation.arguments, ["setup", "--json-stdin"])
XCTAssertFalse(invocation.arguments.joined().contains("13800138000"))
XCTAssertEqual(try JSONDecoder().decode(SetupPayload.self, from: invocation.standardInput), payload)
```

Also assert successful `SetupPresentationState.finishSubmission(succeeded:true)` clears Secret and mobile, while failure retains both for correction.

- [ ] **Step 2: Run Swift tests to verify RED**

Run: `swift test --package-path apps/macos --filter ControlClientTests`

Expected: FAIL because `SetupPayload` and state still use Owner Open ID.

- [ ] **Step 3: Implement the native form change**

Rename the field to `mobileField`, label it `飞书手机号`, set a placeholder such as `13800138000 或 +41446681800`, and build `SetupPayload` with trimmed mobile. Keep App Secret in `NSSecureTextField`, preserve standard Command-V support, one in-flight submission, the generic validation failure, and asynchronous process execution.

- [ ] **Step 4: Clear transient sensitive values on success**

On successful setup, clear both `appSecretField.stringValue` and `mobileField.stringValue` before closing. On failure, retain values and show only `验证失败，请检查手机号、应用权限和数据范围后重试。`.

- [ ] **Step 5: Verify and commit the native UI**

Run: `swift test --package-path apps/macos && swift build -c release --package-path apps/macos`

Expected: PASS.

```bash
git add apps/macos/Sources/MenuBarApp/ControlClient.swift apps/macos/Sources/MenuBarApp/SetupWindowController.swift apps/macos/Tests/MenuBarAppTests/ControlClientTests.swift
git commit -m "feat: add phone owner setup field"
```

### Task 4: Update guidance, refresh the plugin, and reinstall

**Files:**
- Modify: `docs/setup-feishu.md`
- Modify: `plugins/codex-feishu-sync/skills/codex-feishu-sync/SKILL.md`
- Modify: `plugins/codex-feishu-sync/.codex-plugin/plugin.json`

**Interfaces:**
- Consumes: completed CLI and native window from Tasks 1–3.
- Produces: installed terminal-free phone setup flow and a fresh plugin cachebuster.

- [ ] **Step 1: Update exact Feishu setup guidance**

Add `contact:user.id:readonly` to the scope list, state that the app data range must include the owner, replace Owner Open ID instructions with phone entry, and state that mainland numbers use 11 digits while overseas numbers need `+` country/region code. Do not add the p2p message scope or a binding event.

- [ ] **Step 2: Update the installed skill and cachebuster**

Make the skill direct first-time users to App ID, App Secret, and phone in the menu window. Then run:

```bash
python3 $HOME/.codex/skills/.system/plugin-creator/scripts/update_plugin_cachebuster.py plugins/codex-feishu-sync
pnpm validate:plugin
```

Expected: strict-semver plugin version with one fresh `+codex.<timestamp>` suffix; validation PASS.

- [ ] **Step 3: Run complete verification**

Run:

```bash
pnpm typecheck
pnpm test
pnpm build
swift test --package-path apps/macos
swift build -c release --package-path apps/macos
pnpm validate:plugin
git diff --check
```

Expected: every command exits 0.

- [ ] **Step 4: Reinstall and smoke-test without credentials**

Run:

```bash
pnpm --filter @codex-feishu/installer start -- install
"$HOME/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ctl" setup --status --json
```

Expected: installer succeeds, LaunchAgents are loaded, the native menu contains the phone field, and the status command returns only `{configured:false}` or `{configured:true}`. Do not enter or print the real App Secret or phone during automated verification.

- [ ] **Step 5: Commit documentation and installed-plugin source state**

```bash
git add docs/setup-feishu.md plugins/codex-feishu-sync/skills/codex-feishu-sync/SKILL.md plugins/codex-feishu-sync/.codex-plugin/plugin.json
git commit -m "docs: configure Feishu owner by phone"
```

Expected: local commits on `feature/codex-feishu-sync`; no push.

## Plan Self-Review

- Spec coverage: phone formats, official SDK envelope, exact user/state checks, Keychain promotion, rollback, privacy, native UI, permissions/data range, build, plugin cachebuster, and reinstall each have an explicit task.
- Placeholder scan: no deferred implementation markers or unspecified error handling remain.
- Type consistency: Task 1 returns `{ownerOpenId}`; Task 2 stores that value and returns `{configured:true}` externally; Task 3 sends exactly `{appId,appSecret,mobile}`.
