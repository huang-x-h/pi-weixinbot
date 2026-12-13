import { afterEach, describe, expect, it, vi } from "vitest";
import { createCipheriv } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";

let home = "";
vi.mock("../src/weixin-auth.ts", () => ({ getStateDir: () => home }));

afterEach(() => { vi.unstubAllGlobals(); if (home) rmSync(home, { recursive: true, force: true }); });

describe("媒体安全", () => {
  it("远端文件名不能逃逸媒体目录或覆盖同名文件", async () => {
    home = mkdtempSync(join(tmpdir(), "wx-media-test-"));
    const key = Buffer.from("0123456789abcdef");
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const encrypted = Buffer.concat([cipher.update(Buffer.from("safe")), cipher.final()]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(encrypted, { status: 200 })));
    const { downloadMediaFromItem } = await import("../src/weixin-media.ts");
    const item: any = { type: 4, file_item: { file_name: "../escape.txt", media: { encrypt_query_param: "test", aes_key: key.toString("base64") } } };
    const a = await downloadMediaFromItem(item);
    const b = await downloadMediaFromItem(item);
    expect(a).not.toBeNull();
    const rel = relative(join(home, "media"), a!.path);
    expect(rel.startsWith("..")).toBe(false);
    expect(isAbsolute(rel)).toBe(false);
    expect(a!.path).not.toBe(b!.path);
  });
});
