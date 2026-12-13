/**
 * 打字状态指示（typing indicator）
 *
 * 微信官方流程：收到用户消息 → getconfig 拿 typing_ticket（每用户一次，缓存 24h）
 *              → sendtyping(1) 显示"正在输入" → AI 处理 → sendtyping(2) 取消
 *
 * ticket 拿不到时静默降级（不影响消息收发）。
 */

import { getConfig, sendTyping } from "./weixin-api.ts";

interface TicketEntry {
  ticket: string;
  /** 下次可重新拉取的时间 */
  nextFetchAt: number;
  /** 上次失败的重试间隔（指数退避） */
  retryDelayMs: number;
}

const TTL_MS = 24 * 60 * 60 * 1000;
const INITIAL_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60 * 60 * 1000;

const tickets = new Map<string, TicketEntry>();

/** 取某用户的 typing_ticket，必要时先拉一次 getconfig */
async function getTicket(params: {
  baseUrl: string;
  token: string;
  userId: string;
  contextToken?: string;
}): Promise<string> {
  const key = params.userId;
  const now = Date.now();
  const entry = tickets.get(key);

  if (entry?.ticket && now < entry.nextFetchAt) return entry.ticket;
  if (entry && now < entry.nextFetchAt) return ""; // 退避中，不重复请求

  try {
    const resp = await getConfig({
      baseUrl: params.baseUrl,
      token: params.token,
      ilinkUserId: params.userId,
      contextToken: params.contextToken,
    });
    if (resp.ret === 0) {
      tickets.set(key, {
        ticket: resp.typing_ticket ?? "",
        nextFetchAt: now + TTL_MS,
        retryDelayMs: INITIAL_RETRY_MS,
      });
      return resp.typing_ticket ?? "";
    }
  } catch (err) {
    console.error(`[weixinbot] getconfig 失败 [${params.userId}]:`, err);
  }

  // 失败退避
  const delay = Math.min((entry?.retryDelayMs ?? INITIAL_RETRY_MS) * 2, MAX_RETRY_MS);
  tickets.set(key, { ticket: "", nextFetchAt: now + delay, retryDelayMs: delay });
  return "";
}

/**
 * 开始显示"正在输入"。
 * 返回一个结束函数，调用后取消指示（即使 AI 抛错也应在 finally 里调用）。
 */
export async function startTyping(params: {
  baseUrl: string;
  token: string;
  userId: string;
  contextToken?: string;
}): Promise<() => Promise<void>> {
  const ticket = await getTicket(params);
  if (!ticket) return async () => {}; // 没有 ticket，静默降级

  const send = async (status: 1 | 2) => {
    try {
      await sendTyping({
        baseUrl: params.baseUrl,
        token: params.token,
        ilinkUserId: params.userId,
        typingTicket: ticket,
        status,
      });
    } catch (err) {
      console.error(`[weixinbot] sendtyping(${status}) 失败:`, err);
    }
  };

  await send(1);

  // 串行续期，结束时等待在途续期，确保取消是最后一个请求。
  let inflight: Promise<void> | undefined;
  let stopped = false;
  const keepalive = setInterval(() => {
    if (!stopped && !inflight) {
      inflight = send(1).finally(() => { inflight = undefined; });
    }
  }, 5_000);

  return async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(keepalive);
    await inflight;
    await send(2);
  };
}
