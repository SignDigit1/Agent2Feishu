import type Database from "better-sqlite3";

export const SCHEMA_VERSION = 3;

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
    project_key TEXT NOT NULL REFERENCES project_policies(project_key) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    decision TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (project_key, fingerprint)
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
}
