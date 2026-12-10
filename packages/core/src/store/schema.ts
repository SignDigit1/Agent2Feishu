import { createHash } from "node:crypto";

import type Database from "better-sqlite3";

export const SCHEMA_VERSION = 24;

const SCHEMA_V1 = `
  CREATE TABLE threads (
    thread_id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    cwd_hash TEXT,
    display_name TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    last_observed_at INTEGER NOT NULL
  );

  CREATE TABLE chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    expected_name TEXT,
    bot_identity TEXT,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'frozen')),
    UNIQUE (chat_id, thread_id)
  );

  CREATE UNIQUE INDEX chats_one_active_chat_per_thread
    ON chats(thread_id) WHERE state = 'active';
  CREATE UNIQUE INDEX chats_one_active_thread_per_chat
    ON chats(chat_id) WHERE state = 'active';

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT UNIQUE,
    message_id TEXT UNIQUE,
    turn_id TEXT,
    direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
    status TEXT NOT NULL,
    idempotency_key TEXT UNIQUE,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE pending_inputs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    message_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    text TEXT NOT NULL,
    attachments_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'claimed')),
    claimed_at INTEGER
  );

  CREATE INDEX pending_inputs_claim_order
    ON pending_inputs(thread_id, state, created_at, message_id);

  CREATE TABLE reply_cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    turn_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    card_id TEXT,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    stream_state TEXT NOT NULL,
    last_version INTEGER NOT NULL DEFAULT 0,
    UNIQUE (turn_id, chunk_index)
  );

  CREATE TABLE project_policies (
    project_key TEXT PRIMARY KEY,
    access_mode TEXT NOT NULL CHECK (access_mode IN ('read-only', 'workspace-write', 'full-access')),
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE approval_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_ref TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    decision TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (project_ref, fingerprint)
  );

  CREATE TABLE outbound_intents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'completed')),
    result_json TEXT,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  );

  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    project_key TEXT,
    thread_id TEXT,
    chat_id TEXT,
    details_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`;

const SCHEMA_V2 = `
  CREATE TABLE hook_deliveries (
    idempotency_key TEXT PRIMARY KEY,
    continuation_prompt TEXT,
    created_at INTEGER NOT NULL
  );
`;

const SCHEMA_V3 = `
  CREATE TABLE ipc_endpoint_leases (
    name TEXT PRIMARY KEY,
    owner_token TEXT NOT NULL,
    socket_path TEXT NOT NULL
  );
`;

const SCHEMA_V4_CHATS = `
  ALTER TABLE chats RENAME TO chats_v3;

  CREATE TABLE chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    expected_name TEXT,
    bot_identity TEXT,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'frozen', 'inactive')),
    UNIQUE (chat_id, thread_id)
  );

  INSERT INTO chats (id, chat_id, thread_id, expected_name, bot_identity, state)
  SELECT id, chat_id, thread_id, expected_name, bot_identity, state
  FROM chats_v3;

  DROP TABLE chats_v3;

  CREATE UNIQUE INDEX chats_one_active_chat_per_thread
    ON chats(thread_id) WHERE state = 'active';
  CREATE UNIQUE INDEX chats_one_active_thread_per_chat
    ON chats(chat_id) WHERE state = 'active';
`;

const SCHEMA_V4_OUTBOUND_INTENTS = `
  ALTER TABLE outbound_intents RENAME TO outbound_intents_v3;

  CREATE TABLE outbound_intents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'needs_confirmation')),
    result_json TEXT,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  );

  INSERT INTO outbound_intents (
    id, idempotency_key, kind, payload_json, state, result_json, created_at, completed_at
  )
  SELECT id, idempotency_key, kind, payload_json, state, result_json, created_at, completed_at
  FROM outbound_intents_v3;

  DROP TABLE outbound_intents_v3;
`;

const SCHEMA_V5 = `
  CREATE TABLE outbound_intent_leases (
    idempotency_key TEXT PRIMARY KEY REFERENCES outbound_intents(idempotency_key) ON DELETE CASCADE,
    owner_token TEXT NOT NULL,
    lease_expires_at INTEGER NOT NULL
  );
`;

const SCHEMA_V6 = `
  CREATE TABLE chat_mutation_leases (
    chat_id TEXT PRIMARY KEY,
    owner_token TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('rename', 'freeze')),
    lease_expires_at INTEGER NOT NULL
  );
`;

const SCHEMA_V7 = `
  CREATE TABLE chat_rename_operations (
    chat_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL,
    owner_token TEXT NOT NULL,
    recovery_owner_token TEXT,
    expected_name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed', 'cancelled', 'ambiguous')),
    phase TEXT NOT NULL CHECK (phase IN ('prepared', 'issued')),
    lease_expires_at INTEGER NOT NULL,
    completed_at INTEGER
  );
`;

const SCHEMA_V8 = `
  ALTER TABLE threads ADD COLUMN cwd TEXT;
`;

const SCHEMA_V9 = `
  CREATE TABLE inbound_message_aliases (
    alias TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL REFERENCES outbound_intents(idempotency_key) ON DELETE CASCADE
  );
`;

const SCHEMA_V10 = `
  CREATE TABLE project_mode_challenges (
    project_ref TEXT PRIMARY KEY,
    challenge_id TEXT NOT NULL UNIQUE,
    nonce TEXT NOT NULL,
    project_key TEXT NOT NULL REFERENCES project_policies(project_key) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    owner_open_id TEXT NOT NULL,
    base_mode TEXT NOT NULL CHECK (base_mode IN ('read-only', 'workspace-write', 'full-access')),
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'consumed', 'revoked'))
  );
`;

const SCHEMA_V11 = `
  ALTER TABLE approval_rules ADD COLUMN protocol_method TEXT NOT NULL DEFAULT '';
  ALTER TABLE approval_rules ADD COLUMN decision_family TEXT NOT NULL DEFAULT '';
`;

// Old rules were keyed by raw project_key and lack the protocol-family fence.
// Deliberately discard them rather than retaining a raw path/key or widening a
// historic allow during migration.
const SCHEMA_V12 = `
  DROP TABLE approval_rules;
  CREATE TABLE approval_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_ref TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    decision TEXT NOT NULL,
    protocol_method TEXT NOT NULL,
    decision_family TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (project_ref, fingerprint)
  );
`;

const SCHEMA_V13 = `
  ALTER TABLE outbound_intents ADD COLUMN approval_generation_ref TEXT COLLATE BINARY;

  UPDATE outbound_intents
  SET state = 'needs_confirmation'
  WHERE kind = 'feishu-approval' AND state = 'pending';

  CREATE INDEX outbound_intents_pending_approval_generation
  ON outbound_intents(approval_generation_ref, state)
  WHERE kind = 'feishu-approval';
`;

const SCHEMA_V14 = `
  CREATE TABLE approval_rule_commits (
    request_ref TEXT PRIMARY KEY REFERENCES outbound_intents(idempotency_key) ON DELETE CASCADE,
    approval_generation_ref TEXT NOT NULL COLLATE BINARY,
    owner_token TEXT NOT NULL,
    project_ref TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    operation_fingerprint TEXT NOT NULL,
    mapping_cwd_fingerprint TEXT NOT NULL,
    protocol_method TEXT NOT NULL,
    decision_family TEXT NOT NULL CHECK (decision_family = 'once'),
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN (
      'responding', 'response_written', 'committed', 'revoked',
      'needs_confirmation', 'completed_without_rule'
    )),
    terminal_reason TEXT,
    created_at INTEGER NOT NULL,
    response_written_at INTEGER,
    completed_at INTEGER
  );

  CREATE INDEX approval_rule_commits_generation_state
  ON approval_rule_commits(approval_generation_ref, state);
`;

// Reply-card versions were not persisted before v15, so an installed card may
// already have remote mutations while its local last_version is still zero.
// CardKit sequences are int32 and each card expires after 14 days; this floor
// safely clears every sequence the previous 2/s sender could have issued.
const SCHEMA_V15 = `
  UPDATE reply_cards
  SET last_version = 1000000000
  WHERE card_id IS NOT NULL AND last_version < 1000000000;
`;

const SCHEMA_V16 = `
  CREATE TABLE ui_input_deliveries (
    message_id TEXT PRIMARY KEY REFERENCES pending_inputs(message_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    prompt_fingerprint TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('ui_issuing', 'ui_issued', 'needs_confirmation', 'completed')),
    owner_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    issued_at INTEGER,
    completed_at INTEGER,
    turn_id TEXT UNIQUE
  );

  CREATE INDEX ui_input_deliveries_match
  ON ui_input_deliveries(thread_id, prompt_fingerprint, state, created_at);
`;

const SCHEMA_V17 = `
  CREATE TABLE desktop_mirror_messages (
    message_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );
`;

const SCHEMA_V18 = `
  CREATE TABLE thread_preferences (
    thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

const SCHEMA_V20 = `
  CREATE TABLE chat_project_tags (
    chat_id TEXT PRIMARY KEY,
    tag_id TEXT NOT NULL,
    tag_name TEXT NOT NULL
  );
`;

const SCHEMA_V21 = `
  CREATE TABLE tenant_project_tags (
    tag_name TEXT PRIMARY KEY,
    tag_id TEXT NOT NULL
  );

  INSERT OR IGNORE INTO tenant_project_tags (tag_name, tag_id)
  SELECT tag_name, tag_id FROM chat_project_tags;
`;

const SCHEMA_V22 = `
  DROP TABLE IF EXISTS chat_project_tags;
  DROP TABLE IF EXISTS tenant_project_tags;

  CREATE TABLE project_group_avatars (
    project_key TEXT PRIMARY KEY,
    image_key TEXT NOT NULL
  );

  CREATE TABLE chat_project_avatars (
    chat_id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    image_key TEXT NOT NULL
  );
`;

function hasTable(db: Database.Database, name: string): boolean {
  return (
    db.prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined
  );
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(table)) return false;
  return db.prepare<[string], { found: number }>(`
    SELECT 1 AS found FROM pragma_table_info('${table}') WHERE name = ?
  `).get(column) !== undefined;
}

function rewriteLegacyApprovalKeys(db: Database.Database): void {
  const rows = db.prepare<[], { id: number; idempotency_key: string }>(`
    SELECT id, idempotency_key FROM outbound_intents
    WHERE kind = 'feishu-approval' ORDER BY id ASC
  `).all();
  const collision = db.prepare<[string, number], { found: number }>(`
    SELECT 1 AS found FROM outbound_intents WHERE idempotency_key = ? AND id <> ?
  `);
  const update = db.prepare<[string, number]>("UPDATE outbound_intents SET idempotency_key = ? WHERE id = ?");
  for (const row of rows) {
    let salt = 0;
    let candidate: string;
    do {
      const digest = createHash("sha256")
        .update(JSON.stringify(["legacy-feishu-approval-intent-v1", row.id, row.idempotency_key, salt]))
        .digest("hex");
      candidate = `feishu-approval:legacy:${digest}`;
      salt += 1;
    } while (collision.get(candidate, row.id) !== undefined);
    update.run(candidate, row.id);
  }
}

export function migrateSchema(db: Database.Database): void {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version > SCHEMA_VERSION) {
    throw new Error(`Unsupported database schema version ${version}`);
  }
  if (version < 1) {
    db.transaction(() => {
      db.exec(SCHEMA_V1);
      db.pragma("user_version = 1");
    })();
  }
  if (version < 2) {
    db.transaction(() => {
      db.exec(SCHEMA_V2);
      db.pragma("user_version = 2");
    })();
  }
  if (version < 3) {
    db.transaction(() => {
      db.exec(SCHEMA_V3);
      db.pragma("user_version = 3");
    })();
  }
  if (version < 4) {
    db.transaction(() => {
      if (hasTable(db, "chats")) db.exec(SCHEMA_V4_CHATS);
      if (hasTable(db, "outbound_intents")) db.exec(SCHEMA_V4_OUTBOUND_INTENTS);
      db.pragma("user_version = 4");
    })();
  }
  if (version < 5) {
    db.transaction(() => {
      db.exec(SCHEMA_V5);
      db.pragma("user_version = 5");
    })();
  }
  if (version < 6) {
    db.transaction(() => {
      db.exec(SCHEMA_V6);
      db.pragma("user_version = 6");
    })();
  }
  if (version < 7) {
    db.transaction(() => {
      db.exec(SCHEMA_V7);
      db.pragma("user_version = 7");
    })();
  }
  if (version < 8) {
    db.transaction(() => {
      if (hasTable(db, "threads")) db.exec(SCHEMA_V8);
      db.pragma("user_version = 8");
    })();
  }
  if (version < 9) {
    db.transaction(() => {
      if (hasTable(db, "outbound_intents")) db.exec(SCHEMA_V9);
      db.pragma("user_version = 9");
    })();
  }
  if (version < 10) {
    db.transaction(() => {
      db.exec(SCHEMA_V10);
      db.pragma("user_version = 10");
    })();
  }
  if (version < 11) {
    db.transaction(() => {
      if (hasTable(db, "approval_rules")) db.exec(SCHEMA_V11);
      db.pragma("user_version = 11");
    })();
  }
  if (version < 12) {
    db.transaction(() => {
      if (hasTable(db, "approval_rules")) db.exec(SCHEMA_V12);
      db.pragma("user_version = 12");
    })();
  }
  if (version < 13) {
    db.transaction(() => {
      if (hasTable(db, "outbound_intents")) {
        // Legacy keys concatenated a raw generation and typed request id. They
        // cannot be parsed unambiguously, so fail closed and erase that raw
        // identity instead of attempting a lossy backfill.
        if (hasTable(db, "outbound_intent_leases")) {
          db.exec(`
            DELETE FROM outbound_intent_leases
            WHERE idempotency_key IN (
              SELECT idempotency_key FROM outbound_intents WHERE kind = 'feishu-approval'
            );
          `);
        }
        if (hasTable(db, "inbound_message_aliases")) {
          db.exec(`
            DELETE FROM inbound_message_aliases
            WHERE idempotency_key IN (
              SELECT idempotency_key FROM outbound_intents WHERE kind = 'feishu-approval'
            );
          `);
        }
        db.exec(SCHEMA_V13);
        rewriteLegacyApprovalKeys(db);
      }
      db.pragma("user_version = 13");
    })();
  }
  if (version < 14) {
    db.transaction(() => {
      if (hasTable(db, "outbound_intents")) {
        if (hasTable(db, "outbound_intent_leases")) {
          db.exec(`
            DELETE FROM outbound_intent_leases
            WHERE idempotency_key IN (
              SELECT idempotency_key FROM outbound_intents
              WHERE kind = 'feishu-approval' AND state = 'pending'
            );
          `);
        }
        db.exec(`
          UPDATE outbound_intents
          SET state = 'needs_confirmation'
          WHERE kind = 'feishu-approval' AND state = 'pending';
        `);
      }
      db.exec(SCHEMA_V14);
      db.pragma("user_version = 14");
    })();
  }
  if (version < 15) {
    db.transaction(() => {
      if (hasTable(db, "reply_cards")) db.exec(SCHEMA_V15);
      db.pragma("user_version = 15");
    })();
  }
  if (version < 16) {
    db.transaction(() => {
      if (hasTable(db, "pending_inputs") && !hasTable(db, "ui_input_deliveries")) db.exec(SCHEMA_V16);
      db.pragma("user_version = 16");
    })();
  }
  if (version < 17) {
    db.transaction(() => {
      if (!hasTable(db, "desktop_mirror_messages")) db.exec(SCHEMA_V17);
      db.pragma("user_version = 17");
    })();
  }
  if (version < 18) {
    db.transaction(() => {
      if (hasTable(db, "threads") && !hasTable(db, "thread_preferences")) db.exec(SCHEMA_V18);
      db.pragma("user_version = 18");
    })();
  }
  if (version < 19) {
    db.transaction(() => {
      if (hasTable(db, "thread_preferences")) {
        if (!hasColumn(db, "thread_preferences", "reasoning_effort")) db.exec("ALTER TABLE thread_preferences ADD COLUMN reasoning_effort TEXT");
        if (!hasColumn(db, "thread_preferences", "service_tier")) db.exec("ALTER TABLE thread_preferences ADD COLUMN service_tier TEXT");
      }
      db.pragma("user_version = 19");
    })();
  }
  if (version < 20) {
    db.transaction(() => {
      if (!hasTable(db, "chat_project_tags")) db.exec(SCHEMA_V20);
      db.pragma("user_version = 20");
    })();
  }
  if (version < 21) {
    db.transaction(() => {
      if (!hasTable(db, "tenant_project_tags")) db.exec(SCHEMA_V21);
      db.pragma("user_version = 21");
    })();
  }
  if (version < 22) {
    db.transaction(() => {
      if (!hasTable(db, "project_group_avatars")) db.exec(SCHEMA_V22);
      db.pragma("user_version = 22");
    })();
  }
  if (version < 23) {
    db.transaction(() => {
      if (hasTable(db, "thread_preferences") && !hasColumn(db, "thread_preferences", "process_display_mode")) {
        db.exec("ALTER TABLE thread_preferences ADD COLUMN process_display_mode TEXT NOT NULL DEFAULT 'compact'");
      }
      db.pragma("user_version = 23");
    })();
  }
  if (version < 24) {
    db.transaction(() => {
      if (hasTable(db, "thread_preferences") && !hasColumn(db, "thread_preferences", "input_mode")) {
        db.exec("ALTER TABLE thread_preferences ADD COLUMN input_mode TEXT NOT NULL DEFAULT 'queue' CHECK (input_mode IN ('queue', 'steer'))");
      }
      db.pragma("user_version = 24");
    })();
  }
}
