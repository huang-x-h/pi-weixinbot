import { afterEach, describe, expect, it, vi } from "vitest";
import { sendMessage, sendTyping } from "../src/weixin-api.ts";

afterEach(() => vi.unstubAllGlobals());

describe("微信发送接口业务结果", () => {
  it("HTTP 200 但 sendmessage 返回业务错误时抛错", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ret: -1, errmsg: "rejected" }), { status: 200 })));
    await expect(sendMessage({ baseUrl: "https://example.test", to: "user", text: "hi", clientId: "id" })).rejects.toThrow();
  });
  it("HTTP 200 但 sendtyping 返回业务错误时抛错", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ret: -1, errmsg: "rejected" }), { status: 200 })));
    await expect(sendTyping({ baseUrl: "https://example.test", ilinkUserId: "user", typingTicket: "ticket", status: 2 })).rejects.toThrow();
  });
});
