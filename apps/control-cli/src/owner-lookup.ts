import { Client } from "@larksuiteoapi/node-sdk";

import { SILENT_SDK_LOGGER } from "./sdk-privacy.js";

export function normalizeFeishuMobile(value: string): string {
  const mobile = value.trim();
  if (/^1\d{10}$/u.test(mobile) || /^\+[1-9]\d{7,14}$/u.test(mobile)) return mobile;
  throw new Error("Invalid Feishu mobile");
}

export function parseOwnerLookupResponse(value: unknown): { ownerOpenId: string } {
  if (!isRecord(value) || value.code !== 0 || !isRecord(value.data) || !Array.isArray(value.data.user_list) || value.data.user_list.length !== 1) {
    throw new Error("Unable to resolve Feishu owner");
  }
  const user = value.data.user_list[0];
  if (!isRecord(user) || typeof user.user_id !== "string" || !/^ou_.+/u.test(user.user_id) || !isSafeOwnerStatus(user.status)) {
    throw new Error("Unable to resolve Feishu owner");
  }
  return { ownerOpenId: user.user_id };
}

export async function requestOfficialOwnerLookup(credentials: { appId: string; appSecret: string }, mobile: string): Promise<unknown> {
  const client = new Client({ ...credentials, logger: SILENT_SDK_LOGGER });
  return client.contact.user.batchGetId({
    params: { user_id_type: "open_id" },
    data: { mobiles: [mobile], include_resigned: false },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeOwnerStatus(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value) || value.is_activated === false) return false;
  return value.is_frozen !== true && value.is_resigned !== true && value.is_exited !== true && value.is_unjoin !== true;
}
