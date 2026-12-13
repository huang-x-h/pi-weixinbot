/**
 * 微信 iLink API 封装
 * 参考: https://github.com/Tencent/openclaw-weixin
 */

import crypto from "node:crypto";
import type {
  GetUpdatesResp,
  SendMessageReq,
  BaseInfo,
} from "./types.ts";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";

const CHANNEL_VERSION = "1.0.0";
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35000;
const DEFAULT_API_TIMEOUT_MS = 15000;

/** 每次请求随机生成，防止重放 */
function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

async function request(params: {
  method: "GET" | "POST";
  baseUrl: string;
  endpoint: string;
  body?: string;
  token?: string;
  timeoutMs: number;
}): Promise<string> {
  const base = params.baseUrl.endsWith("/") ? params.baseUrl : `${params.baseUrl}/`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "iLink-App-Id": "",
    "X-WECHAT-UIN": randomWechatUin(),
  };
  if (params.token?.trim()) {
    headers["AuthorizationType"] = "ilink_bot_token";
    headers["Authorization"] = `Bearer ${params.token.trim()}`;
  }
  if (params.body) headers["Content-Length"] = String(Buffer.byteLength(params.body, "utf-8"));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  try {
    const res = await fetch(new URL(params.endpoint, base), {
      method: params.method,
      headers,
      body: params.body,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      let errcode: number | undefined;
      let errmsg: string | undefined;
      try {
        const json = JSON.parse(text);
        errcode = json.errcode ?? json.ret;
        errmsg = json.errmsg;
      } catch {
        // 非 JSON 响应，用 HTTP 状态兜底
      }
      throw new Error(
        `微信 API 错误 ${errcode ?? res.status}：${errmsg || text.slice(0, 200) || `HTTP ${res.status}`}`,
      );
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

const baseInfo = (): BaseInfo => ({ channel_version: CHANNEL_VERSION });

function checkBusinessResult(raw: string): void {
  const result = JSON.parse(raw) as { ret?: number; errcode?: number; errmsg?: string };
  const code = result.ret || result.errcode || 0;
  if (code !== 0) throw new Error(`微信 API 错误 ${code}: ${result.errmsg || "请求失败"}`);
}

/**
 * 长轮询获取新消息。
 * 超时是正常情况（服务端 hold 35s），返回空响应让调用方继续轮询。
 */
export async function getUpdates(params: {
  baseUrl: string;
  token?: string;
  get_updates_buf?: string;
  timeoutMs?: number;
}): Promise<GetUpdatesResp> {
  try {
    const raw = await request({
      method: "POST",
      baseUrl: params.baseUrl,
      endpoint: "ilink/bot/getupdates",
      body: JSON.stringify({
        get_updates_buf: params.get_updates_buf ?? "",
        base_info: baseInfo(),
      }),
      token: params.token,
      timeoutMs: params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
    });
    return JSON.parse(raw) as GetUpdatesResp;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ret: 0, msgs: [], get_updates_buf: params.get_updates_buf };
    }
    throw err;
  }
}

export async function sendMessage(params: {
  baseUrl: string;
  token?: string;
  to: string;
  text: string;
  clientId: string;
  contextToken?: string;
}): Promise<void> {
  const body: SendMessageReq = {
    msg: {
      from_user_id: "",
      to_user_id: params.to,
      client_id: params.clientId,
      message_type: 2, // BOT
      message_state: 2, // FINISH
      item_list: params.text ? [{ type: 1, text_item: { text: params.text } }] : [],
      context_token: params.contextToken,
    },
    base_info: baseInfo(),
  } as SendMessageReq;

  const raw = await request({
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/sendmessage",
    body: JSON.stringify(body),
    token: params.token,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
  });
  checkBusinessResult(raw);
}

/** 获取用户配置（含 typing_ticket），每用户首次调用一次即可 */
export async function getConfig(params: {
  baseUrl: string;
  token?: string;
  ilinkUserId: string;
  contextToken?: string;
}): Promise<{ ret?: number; errmsg?: string; typing_ticket?: string }> {
  const raw = await request({
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/getconfig",
    body: JSON.stringify({
      ilink_user_id: params.ilinkUserId,
      context_token: params.contextToken,
      base_info: baseInfo(),
    }),
    token: params.token,
    timeoutMs: 10000,
  });
  return JSON.parse(raw);
}

/** 发送打字状态：status 1=正在输入 2=取消 */
export async function sendTyping(params: {
  baseUrl: string;
  token?: string;
  ilinkUserId: string;
  typingTicket: string;
  status: 1 | 2;
}): Promise<void> {
  const raw = await request({
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/sendtyping",
    body: JSON.stringify({
      ilink_user_id: params.ilinkUserId,
      typing_ticket: params.typingTicket,
      status: params.status,
      base_info: baseInfo(),
    }),
    token: params.token,
    timeoutMs: 10000,
  });
  checkBusinessResult(raw);
}

/** 通知微信侧机器人已上线 */
export async function notifyStart(params: { baseUrl: string; token?: string }): Promise<void> {
  await request({
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/msg/notifystart",
    body: JSON.stringify({ base_info: baseInfo() }),
    token: params.token,
    timeoutMs: 10000,
  });
}

/** 通知微信侧机器人已下线 */
export async function notifyStop(params: { baseUrl: string; token?: string }): Promise<void> {
  await request({
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/msg/notifystop",
    body: JSON.stringify({ base_info: baseInfo() }),
    token: params.token,
    timeoutMs: 10000,
  });
}

export async function getQRCode(botType = "3"): Promise<{ qrcode: string; qrcode_img_content: string }> {
  const raw = await request({
    method: "GET",
    baseUrl: DEFAULT_BASE_URL,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    timeoutMs: 30000,
  });
  return JSON.parse(raw);
}

export async function getQRCodeStatus(
  qrcode: string,
  baseUrl: string = DEFAULT_BASE_URL,
): Promise<{
  status: "wait" | "scaned" | "confirmed" | "expired" | "scaned_but_redirect";
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}> {
  const raw = await request({
    method: "GET",
    baseUrl,
    endpoint: `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
    timeoutMs: 35000,
  });
  return JSON.parse(raw);
}
