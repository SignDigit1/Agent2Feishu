# Transactional Exact Approval Rule Commit Design

## Context

The Feishu bridge supports a plugin-local approval choice named `始终允许（仅此操作）` when Codex does not provide a safe `proposedExecpolicyAmendment`. The local choice must remain exact: one project, one protocol method, one canonical command operation, and one filesystem-canonical working directory.

The current implementation correctly redacts stored authority, resolves the working directory with `realpath`, scopes approvals to an App Server generation, and fences concurrent callbacks. A remaining race exists after the JSON-RPC response is written: `close()` or `serverRequest/resolved` can occur while the final asynchronous `realpath` check is pending, after which the continuation can still save a new rule. This design replaces that post-response bookkeeping sequence with a transactional rule-commit state machine.

## Decision

Keep plugin-local exact permanent approval, but make its authority commit transactional.

The alternatives were:

1. Remove plugin-local permanent approval and retain only protocol amendments or session approval. This is simpler but does not meet the confirmed product requirement.
2. Add another in-memory state check after `realpath`. This closes one observed interleaving but does not establish a durable ordering against another process, shutdown, or recovery.
3. Use a durable commit claim plus a final SQLite `BEGIN IMMEDIATE` compare-and-set transaction. This is selected because it gives terminal events and rule creation one database ordering point.

## Authorization State Machine

An exact-rule callback uses these durable phases:

- `pending`: the card is actionable.
- `responding_exact`: one callback owns the response attempt and records the initial canonical cwd fingerprint and decision metadata.
- `response_written_exact`: the JSON-RPC write callback succeeded. The request must never return to `pending` and must never send a second response.
- `completed`: bookkeeping completed; an exact rule may or may not have been committed.
- `revoked`: shutdown, `serverRequest/resolved`, expiry, mapping change, generation closure, or recovery won before rule commit.
- `needs_confirmation`: response transport outcome or crash recovery is ambiguous.

Only the following transition may create a rule:

```text
response_written_exact
  -- commitExactRuleFromApproval(BEGIN IMMEDIATE, all fences valid) -->
completed + approval_rules INSERT
```

No other path calls `saveApprovalRule()` directly.

## Exact Rule Flow

1. Validate callback owner, chat, active mapping, project, thread, turn, request reference, generation, nonce, expiry, unresolved state, current capability, and exact-rule eligibility.
2. Resolve the original request cwd with a bounded, abortable `realpath`. If it cannot be resolved to a host-native canonical absolute path, do not offer or persist the local exact rule.
3. Recheck mapping, generation, TTL, request resolution state, and canonical cwd after the await.
4. Atomically claim `pending -> responding_exact`, storing only opaque hashes and the trusted canonical cwd fingerprint.
5. Write the one-time approval response through `respondAsync()`.
   - Deterministic pre-write failure restores an interactive retry path before expiry.
   - Ambiguous write outcome becomes `needs_confirmation`.
   - Successful write atomically becomes `response_written_exact`; it never becomes `pending` again.
6. Resolve the cwd again with the same bounded resolver.
7. Call `commitExactRuleFromApproval()` once. Its `BEGIN IMMEDIATE` transaction validates every durable fence and either inserts the rule and completes the intent, or completes/revokes the intent without inserting authority.

A failed rule commit does not undo or repeat the already-written one-time approval response. It means the requested permanent rule did not take effect; audit/diagnostics report only opaque identifiers and the failure category.

## Final Transaction Fences

`commitExactRuleFromApproval()` must validate in one SQLite transaction:

- exact opaque `request_ref` and `approval_generation_ref`;
- intent kind is `feishu-approval` and state is `response_written_exact`;
- decision is `always-allow-exact` and the response capability family is still `once`;
- owner token and rule-commit token match;
- `expires_at > now`;
- the generation has not been closed or superseded;
- no `serverRequest/resolved`, shutdown, recovery, or cancellation fence is recorded;
- the latest thread/chat mapping is active and still belongs to the same opaque project reference;
- the persisted mapping cwd fingerprint matches the request snapshot;
- the final `realpath` fingerprint matches both the initial snapshot and mapping snapshot;
- no identical rule already exists except an idempotent same-request result.

The transaction inserts `approval_rules` and changes the intent to `completed` atomically. If any predicate fails, it changes the intent to `revoked` or `completed_without_rule` and inserts no rule.

## Terminal Events

`close()`, `serverRequest/resolved`, expiry, mapping replacement/freeze, and explicit disconnected-generation recovery call a Store transition that revokes `pending`, `responding_exact`, or `response_written_exact` intents by exact request and generation. The same database serialization order determines the winner:

- revocation commits first: the rule transaction fails and cannot create authority;
- rule transaction commits first: the rule was valid before the terminal event, and later closure does not retroactively remove it.

In-memory state mirrors the database outcome but is never the final authorization boundary.

## Protocol Amendment Independence

A request with `proposedExecpolicyAmendment` uses the protocol-native permanent decision and never enters local exact-rule cwd preparation. It must not call or wait for `realpath`. A slow or failed local filesystem resolver cannot delay its card, callback, or shutdown drain.

## TTL and Await Boundaries

Every asynchronous boundary in card preparation and callback handling is followed by one shared fence check covering:

- state remains actionable for the expected phase;
- `now < expiresAt`;
- active mapping identity is unchanged;
- App Server generation remains active;
- request has not been resolved or cancelled.

An expired request sends no new card and creates no rule. `realpath` has an injectable deadline and abort signal; timeout disables only the local exact capability.

## Crash and Repair Semantics

- Crash before response write: the request is recovered as `needs_confirmation`; no response or rule is replayed automatically.
- Crash after response write but before rule commit: recover as `needs_confirmation` or `completed_without_rule`; never create a rule during recovery and never send the response again.
- Bookkeeping/audit failure after response write: keep the response terminal and record repair-needed state; rule creation requires the original live transaction fences and is not retried after generation closure.
- Existing exact rules may auto-approve only after current capability, generation, mapping, TTL, and fresh canonical cwd checks. Auto-approval never creates another rule.

## Storage and Privacy

The schema may add durable phase, expiry, opaque owner/commit tokens, mapping-cwd fingerprint, and terminal-fence metadata to approval intents or a dedicated approval commit table. It must not persist raw generation IDs, project paths, cwd values, commands, prompts, environment secrets, or file contents.

Rules continue to store only:

- opaque project reference;
- SHA-256 operation fingerprint;
- protocol method and decision family;
- non-sensitive timestamps and lifecycle metadata.

## Testing

The implementation must prove RED then GREEN for:

- `close()` during final `realpath` prevents rule creation;
- `serverRequest/resolved` during final `realpath` prevents rule creation;
- expiry or mapping replacement during any awaited boundary prevents card/rule creation;
- response success followed by Store/audit failure never sends a second response and never creates a rule outside the final transaction;
- two SQLite connections racing revoke versus commit produce exactly one ordered outcome;
- crash recovery from `response_written_exact` creates no rule and sends no response;
- a protocol amendment path never invokes a hanging `realpath` resolver;
- pre-card TTL expiry sends no dead card;
- current exact-rule auto-approval still requires current capability and a fresh filesystem-canonical cwd;
- database, cards, audit, and logs contain no raw cwd, command, project path, generation, or secret.

## Acceptance Criteria

- Plugin-local `始终允许（仅此操作）` remains available only when an exact trusted operation can be formed.
- A terminal event can never be followed by creation of new local authority.
- A successful approval response is never sent twice, regardless of later bookkeeping failure.
- Protocol-native amendments remain independent of local filesystem checks.
- All focused, workspace, typecheck, build, and diff checks pass before Task 11 is considered complete.
