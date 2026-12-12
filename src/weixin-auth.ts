/**
 * 微信扫码登录与账户存储
 * 参考: https://github.com/Tencent/openclaw-weixin
 */

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { getQRCode, getQRCodeStatus, DEFAULT_BASE_URL } from "./weixin-api.ts";
import type { QRCodeResponse, QRStatusResponse, LoginResult, WeixinAccountData } from "./types.ts";

const FIXED_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_BOT_TYPE = "3";
const LOGIN_TIMEOUT_MS = 480_000;
const MAX_QR_REFRESH = 3;

// ============================================================================
// 存储
// ============================================================================

export function getStateDir(): string {
  return path.join(homedir(), ".pi", "agent", "weixin");
}

const accountsDir = () => path.join(getStateDir(), "accounts");
const accountPath = (id: string) => path.join(accountsDir(), `${id}.json`);
const indexPath = () => path.join(getStateDir(), "accounts.json");

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function listAccountIds(): string[] {
  const ids = readJson<unknown>(indexPath(), []);
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.trim() !== "") : [];
}

function saveAccount(accountId: string, data: Partial<WeixinAccountData>): void {
  fs.mkdirSync(accountsDir(), { recursive: true });
  const file = accountPath(accountId);
  const merged: WeixinAccountData = { ...readJson<WeixinAccountData>(file, {}), ...data, savedAt: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(merged, null, 2), "utf-8");
  try {
    fs.chmodSync(file, 0o600); // token 文件收紧权限
  } catch {
    // best-effort
  }

  const ids = listAccountIds();
  if (!ids.includes(accountId)) {
    fs.writeFileSync(indexPath(), JSON.stringify([...ids, accountId], null, 2), "utf-8");
  }
}

/** 获取已登录账户列表（只返回有 token 的） */
export function getLoggedInAccounts(): Array<WeixinAccountData & { accountId: string }> {
  const accounts: Array<WeixinAccountData & { accountId: string }> = [];
  for (const id of listAccountIds()) {
    const data = readJson<WeixinAccountData | null>(accountPath(id), null);
    if (data?.token) accounts.push({ ...data, accountId: id });
  }
  return accounts;
}

export function logoutAccount(accountId: string): void {
  const ids = listAccountIds().filter((id) => id !== accountId);
  fs.mkdirSync(getStateDir(), { recursive: true });
  fs.writeFileSync(indexPath(), JSON.stringify(ids, null, 2), "utf-8");
  try {
    fs.unlinkSync(accountPath(accountId));
  } catch {
    // 已不存在
  }
}

// ============================================================================
// 扫码登录
// ============================================================================

/**
 * 完整的扫码登录流程：取二维码 → 轮询状态 → 确认后落盘。
 *
 * onQRCode 在拿到二维码链接时调用一次；二维码过期会自动换新并再次回调。
 */
export async function fullQRLogin(opts?: {
  onStatus?: (status: string, message?: string) => void;
  onQRCode?: (url: string) => void;
}): Promise<LoginResult> {
  const status = opts?.onStatus ?? (() => {});
  const fail = (message: string): LoginResult => ({ connected: false, message });

  status("start", "正在获取二维码...");

  let qr: QRCodeResponse;
  try {
    qr = await getQRCode(DEFAULT_BOT_TYPE);
  } catch (err) {
    return fail(`获取二维码失败: ${String(err)}`);
  }

  opts?.onQRCode?.(qr.qrcode_img_content);
  status("qr_ready", "二维码已生成，请在微信中扫描");

  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let baseUrl = FIXED_BASE_URL;
  let refreshCount = 1;
  let scannedNotified = false;

  while (Date.now() < deadline) {
    let resp: QRStatusResponse;
    try {
      resp = await getQRCodeStatus(qr.qrcode, baseUrl);
    } catch (err) {
      return fail(`登录失败: ${String(err)}`);
    }

    switch (resp.status) {
      case "wait":
        break;

      case "scaned":
        if (!scannedNotified) {
          status("scaned", "已扫码，请在微信确认登录");
          scannedNotified = true;
        }
        break;

      case "scaned_but_redirect":
        if (resp.redirect_host) {
          baseUrl = `https://${resp.redirect_host}`;
          status("redirect", `正在重定向到: ${resp.redirect_host}`);
        }
        break;

      case "expired": {
        if (++refreshCount > MAX_QR_REFRESH) {
          return fail("登录超时：二维码多次过期，请重新开始登录流程。");
        }
        status("refreshing", `二维码已过期，正在刷新... (${refreshCount}/${MAX_QR_REFRESH})`);
        try {
          qr = await getQRCode(DEFAULT_BOT_TYPE);
        } catch (err) {
          return fail(`刷新二维码失败: ${String(err)}`);
        }
        scannedNotified = false;
        opts?.onQRCode?.(qr.qrcode_img_content);
        status("refreshed", "新二维码已生成，请重新扫描");
        break;
      }

      case "confirmed": {
        if (!resp.ilink_bot_id) return fail("登录失败：服务器未返回 ilink_bot_id。");
        saveAccount(resp.ilink_bot_id, {
          token: resp.bot_token,
          baseUrl: resp.baseurl ?? DEFAULT_BASE_URL,
          userId: resp.ilink_user_id,
        });
        status("confirmed", "登录成功！");
        return {
          connected: true,
          botToken: resp.bot_token,
          accountId: resp.ilink_bot_id,
          baseUrl: resp.baseurl,
          userId: resp.ilink_user_id,
          message: "与微信连接成功！",
        };
      }
    }

    await new Promise((r) => setTimeout(r, 1000));
  }

  status("timeout", "登录超时");
  return fail("登录超时，请重试。");
}
