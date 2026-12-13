import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
let home = "";
vi.mock("../src/weixin-auth.ts", () => ({ getStateDir: () => home }));
afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });
describe("微信独占锁", () => {
  it("并发抢锁只有一个 session 成功", async () => {
    home = mkdtempSync(join(tmpdir(), "wx-lock-test-"));
    const lock = await import("../src/lock-manager.ts");
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => lock.acquireLock(`session-${i}`)));
    expect(results.filter(r => r.success)).toHaveLength(1);
    await lock.releaseLock();
  });
});
