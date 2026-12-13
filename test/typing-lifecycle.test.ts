import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const calls: number[] = [];
let completeKeepalive: (() => void) | undefined;
let getConfigCount = 0;
vi.mock("../src/weixin-api.ts", () => ({
  getConfig: vi.fn(async () => { getConfigCount++; return { ret: 0, typing_ticket: `ticket-${getConfigCount}` }; }),
  sendTyping: vi.fn(async ({ status }: { status: number }) => {
    calls.push(status);
    if (status === 1 && calls.length === 2) await new Promise<void>(resolve => { completeKeepalive = resolve; });
  }),
}));
beforeEach(() => { vi.useFakeTimers(); calls.length = 0; getConfigCount = 0; completeKeepalive = undefined; vi.resetModules(); });
afterEach(() => vi.useRealTimers());
describe("输入状态生命周期", () => {
  it("等待进行中的续期结束后再取消", async () => {
    const { startTyping } = await import("../src/typing.ts");
    const stop = await startTyping({ baseUrl: "https://example.test", token: "t", userId: "user" });
    await vi.advanceTimersByTimeAsync(5000);
    const stopped = stop();
    await Promise.resolve();
    expect(calls).toEqual([1, 1]);
    completeKeepalive!();
    await stopped;
    expect(calls).toEqual([1, 1, 2]);
  });
});
