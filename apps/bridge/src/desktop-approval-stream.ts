type RecordValue = Record<string, unknown>;

export interface DesktopApprovalStreamState {
  ownerClientId: string;
  revision: number;
  requests: unknown[];
}

export type DesktopApprovalStreamReduction =
  | { status: "applied"; source: "snapshot" | "patches"; state: DesktopApprovalStreamState; requestsChanged: boolean }
  | { status: "ignored" }
  | { status: "resync" };

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function revision(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
}

function safePatchKey(value: unknown): string | number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== "string" || value === "__proto__" || value === "constructor" || value === "prototype") return null;
  return value;
}

function applyRequestPatch(target: { requests: unknown[] }, patch: RecordValue): boolean {
  if (!Array.isArray(patch.path) || (patch.op !== "add" && patch.op !== "remove" && patch.op !== "replace")) return false;
  const pathParts = patch.path.map(safePatchKey);
  if (pathParts.some((part) => part === null) || pathParts[0] !== "requests") return false;
  const path = pathParts as Array<string | number>;
  let parent: unknown = target;
  for (const part of path.slice(0, -1)) {
    if ((typeof parent !== "object" && typeof parent !== "function") || parent === null) return false;
    parent = (parent as Record<string | number, unknown>)[part];
  }
  const key = path.at(-1);
  if (key === undefined || (typeof parent !== "object" && typeof parent !== "function") || parent === null) return false;
  if (Array.isArray(parent)) {
    const index = key === "-" ? parent.length : typeof key === "number" ? key : Number.NaN;
    if (!Number.isSafeInteger(index) || index < 0 || index > parent.length) return false;
    if (patch.op === "add") parent.splice(index, 0, structuredClone(patch.value));
    else if (patch.op === "remove") {
      if (index >= parent.length) return false;
      parent.splice(index, 1);
    } else {
      if (index >= parent.length) return false;
      parent[index] = structuredClone(patch.value);
    }
    return true;
  }
  if (typeof key !== "string" && typeof key !== "number") return false;
  if (patch.op === "remove") delete (parent as Record<string | number, unknown>)[key];
  else (parent as Record<string | number, unknown>)[key] = structuredClone(patch.value);
  return true;
}

function applyRequestPatches(currentRequests: unknown[], patches: unknown[]): { requests: unknown[]; changed: boolean } | null {
  const target = { requests: structuredClone(currentRequests) };
  let changed = false;
  for (const rawPatch of patches) {
    if (!isRecord(rawPatch) || !Array.isArray(rawPatch.path)) return null;
    if (rawPatch.path.length === 0) {
      if (rawPatch.op === "remove") {
        target.requests = [];
        changed = true;
        continue;
      }
      if ((rawPatch.op !== "add" && rawPatch.op !== "replace") || !isRecord(rawPatch.value) || !Array.isArray(rawPatch.value.requests)) return null;
      target.requests = structuredClone(rawPatch.value.requests);
      changed = true;
      continue;
    }
    if (rawPatch.path[0] !== "requests") continue;
    if (!applyRequestPatch(target, rawPatch)) return null;
    changed = true;
  }
  if (!Array.isArray(target.requests)) return null;
  return { requests: target.requests, changed };
}

/** Reduces the exact snapshot/Immer-patch protocol emitted by the Codex desktop task stream. */
export function reduceDesktopApprovalStreamChange(
  current: DesktopApprovalStreamState | undefined,
  ownerClientId: string,
  rawChange: unknown,
): DesktopApprovalStreamReduction {
  if (!isRecord(rawChange)) return { status: "ignored" };
  if (rawChange.type === "snapshot") {
    const nextRevision = revision(rawChange.revision);
    if (nextRevision === null || !isRecord(rawChange.conversationState)) return { status: "resync" };
    return {
      status: "applied",
      source: "snapshot",
      state: {
        ownerClientId,
        revision: nextRevision,
        requests: structuredClone(Array.isArray(rawChange.conversationState.requests) ? rawChange.conversationState.requests : []),
      },
      requestsChanged: true,
    };
  }
  if (rawChange.type !== "patches") return { status: "ignored" };
  const baseRevision = revision(rawChange.baseRevision);
  const nextRevision = revision(rawChange.revision);
  if (
    current === undefined || current.ownerClientId !== ownerClientId || baseRevision === null || nextRevision === null ||
    nextRevision <= baseRevision || current.revision !== baseRevision || !Array.isArray(rawChange.patches)
  ) return { status: "resync" };
  const applied = applyRequestPatches(current.requests, rawChange.patches);
  if (applied === null) return { status: "resync" };
  return {
    status: "applied",
    source: "patches",
    state: { ownerClientId, revision: nextRevision, requests: applied.requests },
    requestsChanged: applied.changed,
  };
}
