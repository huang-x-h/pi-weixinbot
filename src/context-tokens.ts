/**
 * context_token 持久化
 *
 * 微信的硬约束：机器人不能主动发起对话，用户必须先给 Bot 发过消息才能回复。
 * context_token 就是这份凭证 —— 没有它，pi 一重启就再也回复不了任何历史会话。
 *
 * 官方 SDK（@tencent-weixin/openclaw-weixin）用同样的方案：
 * 每个 account 一个磁盘文件，账号级隔离。
 */

import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { getStateDir } from "./weixin-auth.ts";

/** accountId → (userId → context_token) */
const tokens = new Map<string, Map<string, string>>();

function tokenPath(accountId: string): string {
  return path.join(getStateDir(), "accounts", `${accountId}.context-tokens.json`);
}

/** 记录某个用户的 context_token（内存 + 磁盘） */
export function setContextToken(accountId: string, userId: string, token: string): void {
  if (!accountId || !userId || !token) return;

  let account = tokens.get(accountId);
  if (!account) {
    account = new Map();
    tokens.set(accountId, account);
  }
  account.set(userId, token);

  try {
    mkdirSync(path.dirname(tokenPath(accountId)), { recursive: true });
    writeFileSync(tokenPath(accountId), JSON.stringify(Object.fromEntries(account), null, 0), "utf-8");
  } catch (err) {
    console.error(`[weixinbot] context_token 持久化失败:`, err);
  }
}

/** 取某个用户的 context_token */
export function getContextToken(accountId: string, userId: string): string | undefined {
  return tokens.get(accountId)?.get(userId);
}

/** 从磁盘恢复（pi 启动时调用） */
export function restoreContextTokens(accountId: string): number {
  try {
    const raw = readFileSync(tokenPath(accountId), "utf-8");
    const parsed = JSON.parse(raw) as Record<string, string>;
    const account = new Map<string, string>();
    for (const [userId, token] of Object.entries(parsed)) {
      if (typeof token === "string" && token) account.set(userId, token);
    }
    tokens.set(accountId, account);
    return account.size;
  } catch {
    return 0; // 文件不存在或损坏，忽略
  }
}

/** 清除某个 account 的全部 token（登出时调用） */
export function clearContextTokens(accountId: string): void {
  tokens.delete(accountId);
  try {
    unlinkSync(tokenPath(accountId));
  } catch {
    // 文件不存在
  }
}
