import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getStateDir } from "./weixin-auth.ts";

/** Account-scoped inbox and polling cursor are committed together. */
export interface InboxSnapshot<T> {
  cursor: string;
  pending: T[];
}

function inboxPath(accountId: string): string {
  // Account IDs originate from the service; do not use them as path components.
  const encoded = Buffer.from(accountId).toString("hex");
  return join(getStateDir(), "inbox", `${encoded}.json`);
}

export function loadInbox<T>(accountId: string): InboxSnapshot<T> {
  try {
    const data = JSON.parse(readFileSync(inboxPath(accountId), "utf8"));
    if (typeof data.cursor !== "string" || !Array.isArray(data.pending)) throw new Error("invalid inbox format");
    return data;
  } catch (err: any) {
    if (err?.code === "ENOENT") return { cursor: "", pending: [] };
    throw new Error(`微信收件箱读取失败: ${err?.message ?? err}`);
  }
}

export function saveInbox<T>(accountId: string, snapshot: InboxSnapshot<T>): void {
  const dir = join(getStateDir(), "inbox");
  mkdirSync(dir, { recursive: true });
  const dest = inboxPath(accountId);
  const temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(snapshot), { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, dest);
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}
