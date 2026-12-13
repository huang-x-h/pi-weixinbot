/**
 * pi-weixinbot — 微信机器人 extension for pi
 * 支持扫码登录和消息收发
 *
 * 参考: https://github.com/Tencent/openclaw-weixin
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
// qrcode-terminal 是 CommonJS 包，named import 只在 jiti 下能用，
// 原生 ESM（node --experimental-strip-types 等）会直接抛错。
import qrcodeTerminal from "qrcode-terminal";
const { generate: generateQrCode } = qrcodeTerminal;

import { getUpdates, sendMessage as sendWeixinMessage, notifyStart, notifyStop, DEFAULT_BASE_URL } from "./weixin-api.ts";
import type { WeixinMessage, WeixinAccountData } from "./types.ts";
import { fullQRLogin, getLoggedInAccounts, logoutAccount, getStateDir } from "./weixin-auth.ts";
import { acquireLock, releaseLock, checkLockStatus, forceReleaseLock } from "./lock-manager.ts";
import { setContextToken, getContextToken, restoreContextTokens, clearContextTokens } from "./context-tokens.ts";
import { startTyping } from "./typing.ts";
import { loadInbox, saveInbox } from "./inbox-store.ts";
import { downloadMediaFromItems } from "./weixin-media.ts";
import { isResetCommand, pairReplies, registerNewSessionCommand, textOf } from "./bot-support.ts";

// ============================================================================
// 常量与类型
// ============================================================================

/** 注入到 user 消息里的路由标记，agent_end 时据此把回复送回正确的用户 */
const MARKER = "[weixinbot]";
/** 单条待处理消息的最长存活时间（超时丢弃，避免队列无限增长） */
const PENDING_TTL_MS = 10 * 60 * 1000;
/** 发送到 AI 失败时的最大重试次数 */
const MAX_SEND_ATTEMPTS = 3;
/** 消息项 type：1=文本 2=图片 3=语音 4=文件 5=视频 */
const ITEM_TEXT = 1;
const ITEM_VOICE = 3;

type Account = WeixinAccountData & { accountId: string };

interface PendingMessage {
  reqId: string;
  text: string;
  accountId: string;
  userId: string;
  contextToken?: string;
  /** queued=待发送 sent=已发给 AI 等待回复 done=终态 */
  state: "queued" | "sent" | "done";
  /** 是否已回复（防止重复回复） */
  replied: boolean;
  /** 回复发送失败时保留完整结果，供人工排查 */
  failedReply?: string;
  repliedByTool?: boolean;
  createdAt: number;
  attempts: number;
}

const SESSION_ID =
  process.env.PI_SESSION_ID ||
  process.env.PI_INSTANCE_ID ||
  `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

const generateClientId = () =>
  `pi-weixin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const toolResult = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: {},
  isError,
});

// ============================================================================
// 消息内容处理
// ============================================================================

/** 提取文本内容，含引用前缀和语音转文字 */
function extractTextBody(itemList?: WeixinMessage["item_list"]): string {
  for (const item of itemList ?? []) {
    if (item.type === ITEM_TEXT && item.text_item?.text != null) {
      const text = String(item.text_item.text);
      const ref = item.ref_msg?.message_item;
      // 引用的是文本时加前缀；引用媒体时只取当前文本
      return ref?.type === ITEM_TEXT && ref.text_item?.text ? `[引用: ${ref.text_item.text}]\n${text}` : text;
    }
    if (item.type === ITEM_VOICE && item.voice_item?.text) return item.voice_item.text;
  }
  return "";
}

/** 去掉会干扰微信显示的 Markdown 标记 */
function filterMarkdown(text: string): string {
  return text
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/`(.*?)`/g, "$1")
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*\n?/g, "").trim())
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/^[-*]\s+/gm, "• ")
    .replace(/^\d+\.\s+/gm, "");
}

// ============================================================================
// Extension
// ============================================================================

export default function (pi: ExtensionAPI) {
  let currentAccount: Account | null = null;
  let isConnected = false;
  let loginInProgress = false;
  let monitorAbort: AbortController | null = null;

  const pending: PendingMessage[] = [];
  let inboxCursor = "";
  const persistInbox = (accountId = currentAccount?.accountId) => {
    if (accountId) saveInbox(accountId, { cursor: inboxCursor, pending });
  };
  const typingStops = new Map<string, () => Promise<void>>();
  let isProcessing = false;

  // --------------------------------------------------------------------------
  // 配置
  // --------------------------------------------------------------------------

  const configPath = () => join(getStateDir(), "config.json");

  async function loadConfig(): Promise<{ lastAccountId?: string }> {
    try {
      return JSON.parse(await readFile(configPath(), "utf8"));
    } catch {
      return {};
    }
  }

  async function saveConfig(cfg: { lastAccountId?: string }) {
    await mkdir(getStateDir(), { recursive: true });
    await writeFile(configPath(), JSON.stringify(cfg, null, "\t") + "\n");
  }

  // --------------------------------------------------------------------------
  // 状态栏
  // --------------------------------------------------------------------------

  async function updateStatus(ctx: any) {
    if (!ctx?.ui?.setStatus) return;

    if (!currentAccount && !loginInProgress) {
      ctx.ui.setStatus("weixinbot", "");
      return;
    }

    let status = "[微信]";
    if (loginInProgress) {
      status += " ⏳ 登录中...";
    } else if (isConnected && currentAccount) {
      const queued = pending.filter((m) => m.state !== "done").length;
      status += ` ✅ 已连接 | ${currentAccount.accountId.slice(0, 8)}... | 待处理:${queued}`;
    } else {
      status += " ❌ 已断开";
    }

    const lock = await checkLockStatus();
    status += lock.locked ? (lock.ownedByMe ? " | 🔒" : " | ❌ 被占用") : "";
    ctx.ui.setStatus("weixinbot", status);
  }

  function lockStatusLine(lock: Awaited<ReturnType<typeof checkLockStatus>>, detail: boolean): string {
    if (!lock.locked) return "独占锁: 🔓 未锁定";
    if (lock.ownedByMe) return "独占锁: 🔒 当前 session 持有";
    if (!detail) return "独占锁: ❌ 被其他 session 占用";
    return `独占锁: ❌ 被其他 session 占用 (PID: ${lock.session?.pid}, Session: ${lock.session?.sessionId.slice(0, 8)}...)`;
  }

  // --------------------------------------------------------------------------
  // 发送
  // --------------------------------------------------------------------------

  async function sendTextMessage(to: string, text: string, contextToken?: string, clientId = generateClientId()): Promise<void> {
    if (!currentAccount?.token) throw new Error("未登录微信，请先登录");
    // 没有显式传 context_token 时回退到持久化的凭证（重启后仍可回复历史会话）
    const token = contextToken ?? (currentAccount ? getContextToken(currentAccount.accountId, to) : undefined);
    await sendWeixinMessage({
      baseUrl: currentAccount.baseUrl ?? DEFAULT_BASE_URL,
      token: currentAccount.token,
      to,
      text: filterMarkdown(text),
      clientId,
      contextToken: token,
    });
  }

  // --------------------------------------------------------------------------
  // 队列
  // --------------------------------------------------------------------------

  const findPending = (reqId: string) => pending.find((m) => m.reqId === reqId);

  function removePending(reqId: string) {
    const idx = pending.findIndex((m) => m.reqId === reqId);
    const [removed] = idx === -1 ? [] : pending.splice(idx, 1);
    if (removed) {
      try { persistInbox(); } catch (err) {
        pending.splice(idx, 0, removed);
        console.error("[weixinbot] 收件箱保存失败，保留消息:", err);
      }
    }
    const stop = typingStops.get(reqId);
    typingStops.delete(reqId);
    if (stop) void stop();
  }

  /** 当前正在等待 AI 回复的消息；手动发送和 agent_end 兜底路由都用它 */
  const currentTarget = () => pending.find((m) => m.state === "sent" && !m.replied && !m.failedReply);

  function cleanupPending() {
    const now = Date.now();
    for (let i = pending.length - 1; i >= 0; i--) {
      if (!pending[i].failedReply && now - pending[i].createdAt > PENDING_TTL_MS) removePending(pending[i].reqId);
    }
  }

  /**
   * 推进队列。
   *
   * 关键点：消息发出后立即标记为 "sent"（而不是等回复才出队），
   * 这样 agent 忙碌期间到达的后续消息不会被重复发送；
   * 回复由 agent_end 按 user/assistant 配对路由。
   */
  /** 清掉某用户的待处理消息 */
  function clearPendingForUser(userId: string): number {
    const before = pending.length;
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].userId === userId) removePending(pending[i].reqId);
    }
    return before - pending.length;
  }

  async function processMessageQueue(ctx?: any) {
    if (isProcessing) return;

    const message = pending.find((m) => m.state === "queued");
    if (!message) return;

    if (message.accountId !== currentAccount?.accountId) {
      console.log(`[weixinbot] 账户不匹配，丢弃消息 ${message.reqId.slice(0, 8)}`);
      removePending(message.reqId);
      return processMessageQueue(ctx);
    }

    isProcessing = true;
    message.state = "sent";

    // 显示“正在输入”（拿到 ticket 才发，拿不到则静默降级）
    const stopTyping = await startTyping({
      baseUrl: currentAccount!.baseUrl ?? DEFAULT_BASE_URL,
      token: currentAccount!.token!,
      userId: message.userId,
      contextToken: message.contextToken,
    });
    if (!findPending(message.reqId) || !isConnected) {
      await stopTyping();
      isProcessing = false;
      return processMessageQueue(ctx);
    }
    typingStops.set(message.reqId, stopTyping);

    try {
      await pi.sendUserMessage([{ type: "text", text: `${MARKER} [${message.reqId}]\n${message.text}` }], {
        deliverAs: "followUp",
      });
      console.log(`[weixinbot] → AI (${message.reqId.slice(0, 8)})`);
    } catch (err: any) {
      const reason = err?.message ?? String(err);
      console.error(`[weixinbot] → AI 失败: ${reason}`);

      // Agent 忙（极少见）时有限次重试，避免消息静默丢失
      if (message.attempts < MAX_SEND_ATTEMPTS && /already processing/i.test(reason)) {
        message.attempts++;
        message.state = "queued";
        isProcessing = false;
        typingStops.delete(message.reqId);
        await stopTyping();
        setTimeout(() => processMessageQueue(ctx), 500);
        return;
      }

      removePending(message.reqId);
      isProcessing = false;
      try {
        await sendTextMessage(message.userId, `⚠️ 处理消息失败：${reason}`, message.contextToken);
      } catch {
        // 通知失败就算了
      }
      return processMessageQueue(ctx);
    }

    isProcessing = false;
    await updateStatus(ctx);
    processMessageQueue(ctx);
  }

  // --------------------------------------------------------------------------
  // 消息监控（长轮询）
  // --------------------------------------------------------------------------

  function startMonitor() {
    if (!currentAccount?.token || !currentAccount.accountId) {
      console.log(`[weixinbot] 无法启动监控：未登录`);
      return;
    }

    monitorAbort?.abort();
    const signal = (monitorAbort = new AbortController()).signal;
    let syncBuf = inboxCursor;

    console.log(`[weixinbot] 启动监控`);
    void processMessageQueue();

    async function poll() {
      if (signal.aborted) return;

      try {
        const resp = await getUpdates({
          baseUrl: currentAccount!.baseUrl ?? DEFAULT_BASE_URL,
          token: currentAccount!.token,
          get_updates_buf: syncBuf,
          timeoutMs: 35000,
        });

        // Session 失效的两种表现：errcode=-14，或 errmsg 含 "session timeout"
        const sessionExpired =
          resp.errcode === -14 || /session timeout|token expired/i.test(resp.errmsg ?? "");
        if (sessionExpired || (typeof resp.ret === "number" && resp.ret !== 0)) {
          console.log(`[weixinbot] getUpdates: ret=${resp.ret}, errcode=${resp.errcode}, errmsg=${resp.errmsg}`);
          if (sessionExpired) {
            console.log(`[weixinbot] ⚠️ Session 过期`);
            isConnected = false;
            stopMonitor();
            await saveConfig({}); // 保留账户记录，但下次登录不再复用已失效 token
            await releaseLock(SESSION_ID);
            pi.sendMessage(
              {
                customType: "weixinbot-status",
                content: "⚠️ 微信 Session 已过期，请使用 /weixin-login 重新登录",
                display: true,
              },
              { deliverAs: "steer", triggerTurn: false },
            );
            return;
          }
        }

        for (const msg of resp.msgs ?? []) {
          if (msg.message_type === 2) continue; // 自己发的消息
          const fromUserId = msg.from_user_id ?? "";
          if (!fromUserId) continue;

          const textBody = extractTextBody(msg.item_list);
          const items = msg.item_list ?? [];
          if (!textBody && items.length === 0) continue;

          // 媒体消息：下载 + AES 解密后落盘，把路径告知 AI
          const mediaText = await downloadMediaFromItems(items);
          const notes: string[] = mediaText ? [mediaText] : [];
          if (!mediaText && items.some((i) => i.type === ITEM_VOICE && !i.voice_item?.text)) {
            notes.push("[收到语音消息，需微信端查看]");
          }

          const text = textBody ? [textBody, ...notes].join("\n") : notes.join("\n");
          if (!text) continue;

          // context_token 是回复凭证，必须落盘：pi 重启后仍能回复历史会话
          if (msg.context_token) {
            setContextToken(currentAccount!.accountId, fromUserId, msg.context_token);
          }

          // 会话重置指令：清掉该用户的待处理队列，不转发给 AI
          if (isResetCommand(textBody)) {
            const cleared = clearPendingForUser(fromUserId);
            try {
              await sendTextMessage(
                fromUserId,
                `✅ 会话已重置${cleared > 0 ? `（清理了 ${cleared} 条待处理消息）` : ""}`,
                msg.context_token ?? getContextToken(currentAccount!.accountId, fromUserId),
              );
            } catch {
              // 通知失败就算了
            }
            continue;
          }

          pending.push({
            reqId: generateClientId(),
            text,
            accountId: currentAccount!.accountId,
            userId: fromUserId,
            contextToken: msg.context_token ?? getContextToken(currentAccount!.accountId, fromUserId),
            state: "queued",
            replied: false,
            createdAt: Date.now(),
            attempts: 0,
          });
        }

        // Persist inbox and cursor together before dispatching to the agent.
        inboxCursor = resp.get_updates_buf || syncBuf;
        try {
          persistInbox();
          syncBuf = inboxCursor;
        } catch (err) {
          isConnected = false;
          stopMonitor();
          pi.sendMessage({ customType: "weixinbot-status", content: "⚠️ 微信收件箱保存失败，已停止接收以避免丢失消息。", display: true }, { triggerTurn: false });
          console.error("[weixinbot] 收件箱保存失败:", err);
          return;
        }
        processMessageQueue();
      } catch (err) {
        console.error(`[weixinbot] getUpdates 异常: ${err}`);
      }

      cleanupPending();
      if (!signal.aborted) setTimeout(poll, 100);
    }

    poll();
  }

  function stopMonitor() {
    if (!monitorAbort) return;
    monitorAbort.abort();
    monitorAbort = null;
    for (const [id, stop] of typingStops) {
      typingStops.delete(id);
      void stop();
    }
    console.log(`[weixinbot] 监控停止`);
  }

  // --------------------------------------------------------------------------
  // 登录 / 登出
  // --------------------------------------------------------------------------

  /**
   * 渲染登录二维码。
   * 微信返回的 qrcode_img_content 是二维码指向的 HTTPS 链接（不是图片数据），
   * 把链接编码成二维码即可扫码；也可以直接在手机上打开该链接。
   */
  async function showQrCode(url: string, ctx?: any) {
    let rendered = "";
    try {
      generateQrCode(url, { small: true }, (qr) => {
        rendered = qr;
      });
    } catch (err) {
      console.error(`[weixinbot] 二维码渲染失败: ${err}`);
      return;
    }

    // 链接存盘，方便在手机上直接打开
    try {
      await mkdir(getStateDir(), { recursive: true });
      await writeFile(join(getStateDir(), "qrcode-url.txt"), url + "\n", "utf8");
    } catch {
      // 保存失败不影响扫码
    }

    const lines = rendered.split("\n");
    if (ctx?.ui?.setWidget) {
      ctx.ui.setWidget("weixinbot-qr", lines); // TUI: 显示在编辑器上方，不会被重绘冲掉
    } else {
      console.log(lines.join("\n")); // 终端模式: 直接打印
    }

    if (ctx?.hasUI) {
      await ctx.ui.notify("请用微信扫描二维码完成登录（链接已保存到 ~/.pi/agent/weixin/qrcode-url.txt）", "info");
    }
  }

  const clearQrCode = (ctx?: any) => {
    try {
      ctx?.ui?.setWidget?.("weixinbot-qr", undefined);
    } catch {
      // 忽略
    }
  };

  /** 抢占排他锁并启动监控；失败时返回原因 */
  async function takeOver(account: Account, ctx?: any): Promise<boolean> {
    const lock = await acquireLock(SESSION_ID, account.accountId);
    if (!lock.success) {
      console.log(`[weixinbot] 无法获取锁`);
      ctx?.hasUI && (await ctx.ui.notify(`[weixinbot] ${lock.message}`, "error"));
      await updateStatus(ctx);
      return false;
    }
    try {
      const inbox = loadInbox<PendingMessage>(account.accountId);
      const restored = inbox.pending.filter(m => !m.repliedByTool).map((m) => ({
        ...m,
        // Interrupted dispatch may be replayed; failed replies are retained for manual recovery.
        state: m.failedReply ? "sent" as const : "queued" as const,
        replied: false,
      }));
      pending.splice(0, pending.length, ...restored);
      inboxCursor = inbox.cursor;
      persistInbox(account.accountId);
    } catch (err) {
      await releaseLock(SESSION_ID);
      console.error("[weixinbot] 收件箱读取失败:", err);
      return false;
    }
    currentAccount = account;
    isConnected = true;
    // 恢复历史 context_token：重启后仍能回复之前发过消息的会话
    const restored = restoreContextTokens(account.accountId);
    if (restored > 0) console.log(`[weixinbot] 已恢复 ${restored} 个用户的 context_token`);
    startMonitor();
    // 通知微信侧机器人已上线
    notifyStart({ baseUrl: account.baseUrl ?? DEFAULT_BASE_URL, token: account.token }).catch((err) =>
      console.error(`[weixinbot] notifystart 失败:`, err),
    );
    await updateStatus(ctx);
    return true;
  }

  async function performLogin(ctx?: any, forceQR = false): Promise<boolean> {
    try {
      // 优先用缓存的 token，无需扫码
      const { lastAccountId } = await loadConfig();
      const saved = lastAccountId ? getLoggedInAccounts().find((a) => a.accountId === lastAccountId) : undefined;
      if (!forceQR && saved?.token) {
        if (await takeOver(saved, ctx)) {
          ctx?.hasUI && (await ctx.ui.notify(`[weixinbot] 微信已连接（从缓存加载）`, "info"));
          return true;
        }
        return false;
      }

      // 无缓存，走扫码流程
      loginInProgress = true;
      await updateStatus(ctx);

      const result = await fullQRLogin({
        onStatus: (status, message) => console.log(`[weixinbot] 登录状态: ${status}${message ? ` - ${message}` : ""}`),
        onQRCode: (url) => showQrCode(url, ctx),
      });

      loginInProgress = false;
      clearQrCode(ctx);

      const account = result.connected
        ? getLoggedInAccounts().find((a) => a.accountId === result.accountId)
        : undefined;

      if (!account) {
        console.log(`[weixinbot] 登录失败`);
        await updateStatus(ctx);
        return false;
      }

      // 登录成功但锁被其他 session 持有时不启动监控
      if (!(await takeOver(account, ctx))) {
        currentAccount = null;
        return false;
      }
      await saveConfig({ lastAccountId: account.accountId });
      return true;
    } catch (err) {
      loginInProgress = false;
      console.error(`[weixinbot] 登录异常: ${err}`);
      await updateStatus(ctx);
      return false;
    }
  }

  async function performLogout(accountId: string, ctx?: any): Promise<void> {
    logoutAccount(accountId);
    clearContextTokens(accountId); // 登出时一并清掉凭证
    if (currentAccount?.accountId === accountId) {
      stopMonitor();
      await releaseLock(SESSION_ID);
      // 通知微信侧机器人已下线
      notifyStop({ baseUrl: currentAccount.baseUrl ?? DEFAULT_BASE_URL, token: currentAccount.token }).catch(() => {});
      currentAccount = null;
      isConnected = false;
    }
    console.log(`[weixinbot] 已退出登录`);
    await updateStatus(ctx);
  }

  // --------------------------------------------------------------------------
  // 回复路由
  // --------------------------------------------------------------------------

  /** 把 AI 的回复发给对应的微信用户 */
  async function deliverReply(message: PendingMessage, rawText: string, ctx?: any) {
    if (message.replied) return;
    if (message.repliedByTool) {
      message.state = "done";
      removePending(message.reqId);
      await updateStatus(ctx);
      return;
    }
    message.replied = true; // 防止并发重复发送

    const replyText = rawText.replace(/\[weixinbot\]\s*\[[^\]]*\]/g, "").trim();
    if (replyText) {
      const clientId = generateClientId();
      let delivered = false;
      for (let attempt = 0; attempt < MAX_SEND_ATTEMPTS; attempt++) {
        try {
          await sendTextMessage(message.userId, replyText, message.contextToken, clientId);
          delivered = true;
          console.log(`[weixinbot] → 已回复 ${message.userId.slice(0, 8)}...`);
          break;
        } catch (err: any) {
          console.error(`[weixinbot] → 发送失败 (${attempt + 1}/${MAX_SEND_ATTEMPTS}): ${err?.message ?? err}`);
          if (attempt + 1 < MAX_SEND_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        }
      }
      if (!delivered) {
        message.failedReply = replyText;
        message.replied = false;
        try { persistInbox(); } catch (err) { console.error("[weixinbot] 失败回复保存失败:", err); }
        const stop = typingStops.get(message.reqId);
        typingStops.delete(message.reqId);
        if (stop) await stop();
        pi.sendMessage({ customType: "weixinbot-status", content: "⚠️ 微信回复发送失败，结果暂保留在当前会话，请检查连接。", display: true }, { triggerTurn: false });
        await updateStatus(ctx);
        return;
      }
    }

    message.state = "done";
    removePending(message.reqId);
    await updateStatus(ctx);
  }

  /**
   * 工具执行进度提示。
   *
   * 官方 SDK 有 reply-progress（把 tool 状态实时发出去），这里做保守版：
   * 工具超过 5 秒还没结束才提示一次，避免刷屏。
   */
  const PROGRESS_DELAY_MS = 5000;
  const progressTimers = new Map<string, NodeJS.Timeout>();

  pi.on("tool_execution_start", (event) => {
    const target = currentTarget();
    if (!target) return;

    const timer = setTimeout(async () => {
      progressTimers.delete(event.toolCallId);
      try {
        await sendTextMessage(
          target.userId,
          `🔧 正在执行 ${event.toolName}...`,
          target.contextToken,
        );
      } catch {
        // 进度提示失败无所谓
      }
    }, PROGRESS_DELAY_MS);

    progressTimers.set(event.toolCallId, timer);
  });

  pi.on("tool_execution_end", (event) => {
    const timer = progressTimers.get(event.toolCallId);
    if (timer) {
      clearTimeout(timer);
      progressTimers.delete(event.toolCallId);
    }
  });

  /**
   * 一次 agent run 里可能包含多个微信用户的消息（steer/followUp 合并），
   * 所以按 (user, assistant...) 配对路由，而不是只看最后一条消息。
   */
  pi.on("agent_end", async (event, ctx) => {
    if (!isConnected || !currentAccount) return;

    const messages = (event.messages ?? []) as any[];

    // 按用户消息配对回复。
    const replies = pairReplies(messages, (userText) =>
      userText.match(/\[weixinbot\]\s*\[([^\]]+)\]/)?.[1],
    );
    let matched = replies.length > 0;

    for (const { id, text } of replies) {
      const message = findPending(id);
      if (!message || message.replied) continue;
      await deliverReply(message, text, ctx);
    }

    // 失败/中止的回合没有文本输出：标记完成或保留等重试
    if (!matched) {
      for (const m of messages) {
        if (m?.role !== "user") continue;
        const id = textOf(m).match(/\[weixinbot\]\s*\[([^\]]+)\]/)?.[1];
        const message = id ? findPending(id) : undefined;
        if (!message || message.replied) continue;
        const failed = messages.some((a) => a?.role === "assistant" && (a.stopReason === "aborted" || a.stopReason === "error"));
        if (!failed) {
          message.state = "done";
          removePending(message.reqId);
          await updateStatus(ctx);
        }
      }
    }

    // 兜底：续跑（失败重试）的 messages 里没有 user 消息，把回复送给当前等待的那条
    if (!matched && !messages.some((m) => m?.role === "user")) {
      const message = currentTarget();
      if (!message) return;
      const content = messages
        .filter((m) => m?.role === "assistant")
        .map(textOf)
        .join("");
      if (content.trim()) await deliverReply(message, content, ctx);
    }
  });

  // --------------------------------------------------------------------------
  // 工具
  // --------------------------------------------------------------------------

  pi.registerTool({
    name: "weixin_send",
    label: "Weixin Send",
    description: "发送文本消息；默认完整最终结果，中间进度设置 final=false",
    parameters: Type.Object({
      text: Type.String({ description: "要发送的文本内容" }),
      to: Type.Optional(Type.String({ description: "接收者用户 ID（可选，默认发送给当前对话用户）" })),
      reqId: Type.Optional(Type.String({ description: "原始请求 ID；多个请求时须指定" })),
      final: Type.Optional(Type.Boolean({ description: "是否为完整最终结果，默认 true" })),
    }),
    async execute(_id, params) {
      try {
        // 接收者优先级：显式指定 > 当前正在处理的消息 > 最近一条
        const active = pending.filter(m => m.state === "sent" && !m.replied && !m.failedReply);
        if (!params.reqId && !params.to && active.length > 1) return toolResult("存在多个待处理请求，请指定 reqId", true);
        const target = params.reqId ? findPending(params.reqId) : currentTarget();
        if (params.reqId && !target) return toolResult("错误：请求不存在或已结束", true);
        if (target && params.to && target.userId !== params.to && params.reqId) return toolResult("错误：请求与接收者不匹配", true);
        const toUserId = params.to ?? target?.userId;
        if (!toUserId) return toolResult("错误：无法确定接收者，请指定 'to' 参数", true);
        if (target?.repliedByTool && target.userId === toUserId) return toolResult("该请求已发送最终结果", true);

        await sendTextMessage(toUserId, params.text, target?.userId === toUserId ? target.contextToken : undefined);
        if (target?.userId === toUserId && params.final !== false) {
          target.repliedByTool = true;
          try { persistInbox(); } catch (err) { console.error("[weixinbot] 回复状态保存失败:", err); }
        }
        return toolResult(params.final === false ? "中间消息已发送，仍需输出完整最终结果" : `最终结果已发送给 ${toUserId.slice(0, 8)}...`);
      } catch (err: any) {
        return toolResult(`发送失败: ${err.message}`, true);
      }
    },
  });

  pi.registerTool({
    name: "weixin_retry_reply",
    label: "Weixin Retry Reply",
    description: "重试之前发送失败的微信回复；需要明确指定请求 ID",
    parameters: Type.Object({ reqId: Type.String({ description: "失败回复的请求 ID，可从 weixin_status 获取" }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const message = findPending(params.reqId);
      if (!message?.failedReply) return toolResult("未找到该失败回复", true);
      if (!isConnected || currentAccount?.accountId !== message.accountId) return toolResult("对应微信账号未连接", true);
      await deliverReply(message, message.failedReply, ctx);
      return findPending(params.reqId) ? toolResult("回复仍未发送成功", true) : toolResult("微信接口已接受回复");
    },
  });

  pi.registerTool({
    name: "weixin_status",
    label: "Weixin Status",
    description: "获取当前微信连接状态",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const accounts = getLoggedInAccounts();
      const lock = await checkLockStatus();
      await updateStatus(ctx);

      let text = `[weixinbot] 状态:\n- 已登录账户: ${accounts.length}\n`;
      for (const acc of accounts) {
        const current = currentAccount?.accountId === acc.accountId ? " (当前)" : "";
        text += `\n  - ${acc.accountId.slice(0, 12)}...${current}${acc.name ? ` (${acc.name})` : ""}`;
      }
      text += `\n\n- 当前连接: ${isConnected ? "已连接" : "未连接"}\n- ${lockStatusLine(lock, true)}`;
      const failed = pending.filter(m => m.failedReply);
      if (failed.length) text += `\n- 发送失败待重试: ${failed.map(m => m.reqId).join(", ")}`;

      return { content: [{ type: "text" as const, text }], details: { lockStatus: lock } };
    },
  });

  pi.registerTool({
    name: "weixin_force_unlock",
    label: "Weixin Force Unlock",
    description: "强制释放微信 session 锁（谨慎使用！会中断其他 session 的连接）",
    parameters: Type.Object({}),
    async execute(_id, _params) {
      const lock = await checkLockStatus();
      if (!lock.session && !lock.locked) return toolResult("当前没有可读取的锁；如锁文件损坏，请在确认无其他连接后手动处理", true);

      if (lock.ownedByMe) {
        await releaseLock(SESSION_ID);
        return toolResult("✅ 已释放当前 session 持有的锁");
      }

      const who = `session ${lock.session?.sessionId.slice(0, 8)}... (PID: ${lock.session?.pid})`;
      return (await forceReleaseLock())
        ? toolResult(`✅ 已强制释放 ${who} 的锁`)
        : toolResult("❌ 强制释放锁失败", true);
    },
  });

  pi.registerTool({
    name: "weixin_login",
    label: "Weixin Login",
    description: "通过扫码登录微信（请使用手机微信扫描二维码）",
    parameters: Type.Object({ forceQR: Type.Optional(Type.Boolean({ description: "强制重新扫码，不删除已有账号记录" })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      ctx.hasUI && (await ctx.ui.notify("正在启动微信登录...", "info"));
      const ok = await performLogin(ctx, params.forceQR);
      if (ctx.hasUI) await ctx.ui.notify(ok ? "微信登录成功！" : "微信登录失败", ok ? "info" : "error");
      return ok ? toolResult("✅ 微信登录成功！消息监控已启动。") : toolResult("❌ 微信登录失败，请重试。", true);
    },
  });

  pi.registerTool({
    name: "weixin_logout",
    label: "Weixin Logout",
    description: "退出当前微信登录",
    parameters: Type.Object({
      accountId: Type.Optional(Type.String({ description: "要登出的账户 ID（可选，默认登出当前账户）" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const accountId = params.accountId ?? currentAccount?.accountId;
      if (!accountId) return toolResult("没有登录的账户");
      await performLogout(accountId, ctx);
      return toolResult(`已退出账户 ${accountId.slice(0, 12)}...`);
    },
  });

  // --------------------------------------------------------------------------
  // 命令
  // --------------------------------------------------------------------------

  pi.registerCommand("weixin-login", {
    description: "微信登录；使用 --qr 强制重新扫码",
    handler: async (args, ctx) => {
      await ctx.ui.notify("正在启动微信登录...", "info");
      const ok = await performLogin(ctx, args.trim() === "--qr");
      await ctx.ui.notify(ok ? "微信登录成功！" : "微信登录失败", ok ? "info" : "error");
    },
  });

  pi.registerCommand("weixin-status", {
    description: "查看微信连接状态",
    handler: async (_args, ctx) => {
      const accounts = getLoggedInAccounts();
      const lock = await checkLockStatus();

      let status = `已登录账户: ${accounts.length}\n`;
      for (const acc of accounts) {
        const current = currentAccount?.accountId === acc.accountId ? " (当前)" : "";
        status += `- ${acc.accountId.slice(0, 12)}...${current}\n`;
      }
      status += `当前连接: ${isConnected ? "已连接" : "未连接"}\n${lockStatusLine(lock, false)}`;

      await ctx.ui.notify(status, "info");
      await updateStatus(ctx);
    },
  });

  registerNewSessionCommand(pi, "weixin");

  // --------------------------------------------------------------------------
  // 生命周期
  // --------------------------------------------------------------------------

  // 会话启动时仅初始化状态（不自动连接微信）
  pi.on("session_start", async (_event, ctx) => {
    await updateStatus(ctx);
  });

  // 会话关闭时停止监控并释放锁
  pi.on("session_shutdown", async () => {
    stopMonitor();
    await releaseLock(SESSION_ID);
  });
}

// 导出工具函数供外部使用
export { getLoggedInAccounts, fullQRLogin } from "./weixin-auth.ts";
export { sendMessage as sendWeixinMessage, DEFAULT_BASE_URL } from "./weixin-api.ts";
