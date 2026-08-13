import { Client } from "@larksuiteoapi/node-sdk";
import { describe, expect, it, vi } from "vitest";

import { normalizeFeishuMobile, parseOwnerLookupResponse, requestOfficialOwnerLookup } from "../src/owner-lookup.js";

vi.mock("@larksuiteoapi/node-sdk", () => ({ Client: vi.fn() }));

describe("Feishu owner lookup", () => {
  it("normalizes supported phone numbers", () => {
    // Break caught: accepting unsupported phone formats or retaining outer whitespace in a valid number.
    expect(normalizeFeishuMobile(" 13800138000 ")).toBe("13800138000");
    expect(normalizeFeishuMobile("+41446681800")).toBe("+41446681800");
    for (const invalid of ["138 0013 8000", "8613800138000", "+012345678", "123", ""]) {
      expect(() => normalizeFeishuMobile(invalid)).toThrow("Invalid Feishu mobile");
    }
  });

  it("accepts exactly one active owner Open ID", () => {
    // Break caught: persisting a non-owner ID or a user who cannot safely own the integration.
    expect(parseOwnerLookupResponse({
      code: 0,
      data: {
        user_list: [{
          user_id: "ou_owner",
          status: {
            is_activated: true,
            is_frozen: false,
            is_resigned: false,
            is_exited: false,
            is_unjoin: false,
          },
        }],
      },
    })).toEqual({ ownerOpenId: "ou_owner" });
  });

  it("accepts an owner Open ID when optional employment status is not returned", () => {
    // Break caught: requiring the separate employment-information field scope for a phone-to-Open-ID lookup.
    expect(parseOwnerLookupResponse({
      code: 0,
      data: { user_list: [{ user_id: "ou_owner" }] },
    })).toEqual({ ownerOpenId: "ou_owner" });
  });

  it("rejects malformed, ambiguous, and unsafe owner lookup responses without exposing response data", () => {
    // Break caught: treating API errors, malformed payloads, inactive users, or unsafe account states as a valid owner.
    const unsafeResponses: unknown[] = [
      { code: 1, msg: "sdk failure with 13800138000" },
      { code: 0, data: {} },
      { code: 0, data: { user_list: [] } },
      { code: 0, data: { user_list: [{ user_id: "ou-one", status: { is_activated: true } }, { user_id: "ou-two", status: { is_activated: true } }] } },
      { code: 0, data: { user_list: [{ status: { is_activated: true } }] } },
      { code: 0, data: { user_list: [{ user_id: "on-not-open", status: { is_activated: true } }] } },
      { code: 0, data: { user_list: [{ user_id: "ou-owner", status: { is_activated: false } }] } },
      ...["is_frozen", "is_resigned", "is_exited", "is_unjoin"].map((flag) => ({
        code: 0,
        data: { user_list: [{ user_id: "ou-owner", status: { is_activated: true, [flag]: true } }] },
      })),
    ];

    for (const response of unsafeResponses) {
      expect(() => parseOwnerLookupResponse(response)).toThrow("Unable to resolve Feishu owner");
      try {
        parseOwnerLookupResponse(response);
      } catch (error) {
        expect(String(error)).not.toContain("sdk failure");
        expect(String(error)).not.toContain("13800138000");
      }
    }
  });

  it("uses the official SDK endpoint with the exact owner lookup envelope", async () => {
    // Break caught: sending an unscoped lookup, requesting the wrong ID type, or including resigned users.
    const batchGetId = vi.fn(async () => ({ code: 0 }));
    function FakeClient() {
      return { contact: { user: { batchGetId } } };
    }
    vi.mocked(Client).mockImplementationOnce(FakeClient as never);

    const response = await requestOfficialOwnerLookup({ appId: "cli-app", appSecret: "secret-value" }, "13800138000");

    expect(Client).toHaveBeenCalledWith({
      appId: "cli-app",
      appSecret: "secret-value",
      logger: expect.objectContaining({
        error: expect.any(Function),
        warn: expect.any(Function),
        info: expect.any(Function),
        debug: expect.any(Function),
        trace: expect.any(Function),
      }),
    });
    expect(batchGetId).toHaveBeenCalledWith({
      params: { user_id_type: "open_id" },
      data: { mobiles: ["13800138000"], include_resigned: false },
    });
    expect(response).toEqual({ code: 0 });
  });
});
