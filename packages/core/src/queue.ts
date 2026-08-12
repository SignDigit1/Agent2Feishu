import type Database from "better-sqlite3";

import type { InboundFeishuAttachment } from "./contracts.js";

export interface PendingInput {
  threadId: string;
  messageId: string;
  createdAt: number;
  text: string;
  attachments: InboundFeishuAttachment[];
}

interface PendingInputRow {
  thread_id: string;
  message_id: string;
  created_at: number;
  text: string;
  attachments_json: string;
}

export interface SafePointQueue {
  enqueue(input: PendingInput): void;
  claimNext(threadId: string): PendingInput | null;
}

function fromRow(row: PendingInputRow): PendingInput {
  return {
    threadId: row.thread_id,
    messageId: row.message_id,
    createdAt: row.created_at,
    text: row.text,
    attachments: JSON.parse(row.attachments_json) as InboundFeishuAttachment[],
  };
}

export function createSafePointQueue(db: Database.Database): SafePointQueue {
  const insert = db.prepare<{
    threadId: string;
    messageId: string;
    createdAt: number;
    text: string;
    attachmentsJson: string;
  }>(`
    INSERT OR IGNORE INTO pending_inputs (
      thread_id, message_id, created_at, text, attachments_json, state
    ) VALUES (
      @threadId, @messageId, @createdAt, @text, @attachmentsJson, 'pending'
    )
  `);
  const claim = db.prepare<[number, string], PendingInputRow>(`
    UPDATE pending_inputs
    SET state = 'claimed', claimed_at = ?
    WHERE id = (
      SELECT id
      FROM pending_inputs
      WHERE thread_id = ? AND state = 'pending'
      ORDER BY created_at ASC, message_id COLLATE BINARY ASC
      LIMIT 1
    )
    RETURNING thread_id, message_id, created_at, text, attachments_json
  `);

  return {
    enqueue(input) {
      insert.run({
        ...input,
        attachmentsJson: JSON.stringify(input.attachments),
      });
    },
    claimNext(threadId) {
      const row = claim.get(Date.now(), threadId);
      return row === undefined ? null : fromRow(row);
    },
  };
}
