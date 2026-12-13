import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
let home = "";
vi.mock("../src/weixin-auth.ts", () => ({ getStateDir: () => home }));
afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });
describe("收件箱持久化", () => {
  it("账号隔离并恢复游标和待处理消息", async () => {
    home = mkdtempSync(join(tmpdir(), "wx-inbox-"));
    const store = await import("../src/inbox-store.ts");
    store.saveInbox("account-A", { cursor: "cursor-1", pending: [{ reqId: "req", text: "hello" }] });
    expect(store.loadInbox("account-A")).toEqual({ cursor: "cursor-1", pending: [{ reqId: "req", text: "hello" }] });
    expect(store.loadInbox("account-B")).toEqual({ cursor: "", pending: [] });
    store.saveInbox("account-A", { cursor: "cursor-2", pending: [] });
    expect(store.loadInbox("account-A")).toEqual({ cursor: "cursor-2", pending: [] });
  });
  it("损坏的收件箱不会被当作空数据覆盖", async () => {
    home = mkdtempSync(join(tmpdir(), "wx-inbox-"));
    const store = await import("../src/inbox-store.ts");
    store.saveInbox("account-A", { cursor: "c", pending: [] });
    const path = join(home, "inbox", readdirSync(join(home, "inbox"))[0]);
    writeFileSync(path, "broken");
    expect(() => store.loadInbox("account-A")).toThrow();
  });
});
