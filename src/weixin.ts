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
import { generate as generateQrCode } from "qrcode-terminal";

import { getUpdates, sendMessage as sendWeixinMessage, notifyStart, notifyStop, DEFAULT_BASE_URL } from "./weixin-api.ts";
import type { WeixinMessage, WeixinAccountData } from "./types.ts";
import { fullQRLogin, getLoggedInAccounts, logoutAccount, getStateDir } from "./weixin-auth.ts";
import { acquireLock, releaseLock, checkLockStatus, forceReleaseLock } from "./lock-manager.ts";
import { setContextToken, getContextToken, restoreContextTokens, clearContextTokens } from "./context-tokens.ts";
import { startTyping } from "./typing.ts";
import { downloadMediaFromItems } from "./weixin-media.ts";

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

/** 提取消息里的文本块 */
function messageText(message: any): string {
  if (!message?.content) return "";
  if (typeof message.content === "string") return message.content;
  let out = "";
  for (const block of message.content) {
    if (block?.type === "text" && typeof block.text === "string") out += block.text;
  }
  return out;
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

  async function sendTextMessage(to: string, text: string, contextToken?: string): Promise<void> {
    if (!currentAccount?.token) throw new Error("未登录微信，请先登录");
    // 没有显式传 context_token 时回退到持久化的凭证（重启后仍可回复历史会话）
    const token = contextToken ?? (currentAccount ? getContextToken(currentAccount.accountId, to) : undefined);
    await sendWeixinMessage({
      baseUrl: currentAccount.baseUrl ?? DEFAULT_BASE_URL,
      token: currentAccount.token,
      to,
      text: filterMarkdown(text),
      clientId: generateClientId(),
      contextToken: token,
    });
  }

  // --------------------------------------------------------------------------
  // 队列
  // --------------------------------------------------------------------------

  const findPending = (reqId: string) => pending.find((m) => m.reqId === reqId);

  function removePending(reqId: string) {
    const idx = pending.findIndex((m) => m.reqId === reqId);
    if (idx !== -1) pending.splice(idx, 1);
  }

  /** 当前正在等待 AI 回复的消息；手动发送和 agent_end 兜底路由都用它 */
  const currentTarget = () => pending.find((m) => m.state === "sent" && !m.replied);

  function cleanupPending() {
    const now = Date.now();
    for (let i = pending.length - 1; i >= 0; i--) {
      if (now - pending[i].createdAt > PENDING_TTL_MS) pending.splice(i, 1);
    }
  }

  /**
   * 推进队列。
   *
   * 关键点：消息发出后立即标记为 "sent"（而不是等回复才出队），
   * 这样 agent 忙碌期间到达的后续消息不会被重复发送；
   * 回复由 agent_end 按 user/assistant 配对路由。
   */
  /**
   * 会话重置指令（社区约定的一组关键词）。
   * 命中后清掉该用户的待处理队列并回复确认，不转发给 AI。
   */
  const RESET_COMMANDS = ["/new", "/reset", "/clear", "新会话", "重新开始", "清空对话"];

  const isResetCommand = (text: string) => {
    const t = text.trim().toLowerCase();
    return RESET_COMMANDS.some((c) => t === c.toLowerCase());
  };

  /** 清掉某用户的待处理消息 */
  function clearPendingForUser(userId: string): number {
    const before = pending.length;
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].userId === userId) pending.splice(i, 1);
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
        await stopTyping();
        setTimeout(() => processMessageQueue(ctx), 500);
        return;
      }

      removePending(message.reqId);
      isProcessing = false;
      await stopTyping();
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
    let syncBuf = "";

    console.log(`[weixinbot] 启动监控`);

    async function poll() {
      if (signal.aborted) return;

      try {
        const resp = await getUpdates({
          baseUrl: currentAccount!.baseUrl ?? DEFAULT_BASE_URL,
          token: currentAccount!.token,
          get_updates_buf: syncBuf,
          timeoutMs: 35000,
        });

        if (typeof resp.ret === "number" && resp.ret !== 0) {
          console.log(`[weixinbot] getUpdates: ret=${resp.ret}, errcode=${resp.errcode}`);
          if (resp.errcode === -14) {
            console.log(`[weixinbot] ⚠️ Session 过期`);
            isConnected = false;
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

        if (resp.get_updates_buf) syncBuf = resp.get_updates_buf;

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

  async function performLogin(ctx?: any): Promise<boolean> {
    try {
      // 优先用缓存的 token，无需扫码
      const { lastAccountId } = await loadConfig();
      const saved = lastAccountId ? getLoggedInAccounts().find((a) => a.accountId === lastAccountId) : undefined;
      if (saved?.token) {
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
    message.replied = true;

    const replyText = rawText.replace(/\[weixinbot\]\s*\[[^\]]*\]/g, "").trim();
    if (replyText) {
      try {
        await sendTextMessage(message.userId, replyText, message.contextToken);
        console.log(`[weixinbot] → 已回复 ${message.userId.slice(0, 8)}...`);
      } catch (err: any) {
        console.error(`[weixinbot] → 发送失败: ${err?.message ?? err}`);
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
    let matched = false;

    for (let i = 0; i < messages.length; i++) {
      if (messages[i]?.role !== "user") continue;

      const match = messageText(messages[i]).match(/\[weixinbot\]\s*\[([^\]]+)\]/);
      if (!match) continue; // 不是微信注入的消息

      const message = findPending(match[1]);
      if (!message || message.replied) continue;
      matched = true;

      // 收集该 user 消息之后、下一个 user 消息之前的 assistant 文本
      const parts: string[] = [];
      let failed = false;
      for (let j = i + 1; j < messages.length; j++) {
        const m = messages[j];
        if (m?.role === "user") break;
        if (m?.role === "assistant") {
          if (m.stopReason === "aborted" || m.stopReason === "error") failed = true;
          const t = messageText(m);
          if (t) parts.push(t);
        }
      }

      const content = parts.join("").trim();
      if (content) {
        await deliverReply(message, content, ctx);
      } else if (!failed) {
        // AI 正常结束但没输出内容：标记完成，避免堆积
        message.state = "done";
        removePending(message.reqId);
        await updateStatus(ctx);
      }
      // failed 时保留 pending，等可能的重试（agent_end 会再次触发）
    }

    // 兜底：续跑（失败重试）的 messages 里没有 user 消息，把回复送给当前等待的那条
    if (!matched && !messages.some((m) => m?.role === "user")) {
      const message = currentTarget();
      if (!message) return;
      const content = messages
        .filter((m) => m?.role === "assistant")
        .map(messageText)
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
    description: "发送文本消息给微信用户",
    parameters: Type.Object({
      text: Type.String({ description: "要发送的文本内容" }),
      to: Type.Optional(Type.String({ description: "接收者用户 ID（可选，默认发送给当前对话用户）" })),
    }),
    async execute(_id, params) {
      try {
        // 接收者优先级：显式指定 > 当前正在处理的消息 > 最近一条
        const target = currentTarget() ?? pending[pending.length - 1];
        const toUserId = params.to ?? target?.userId;
        if (!toUserId) return toolResult("错误：无法确定接收者，请指定 'to' 参数", true);

        await sendTextMessage(toUserId, params.text, params.to ? undefined : target?.contextToken);
        return toolResult(`消息已发送给 ${toUserId.slice(0, 8)}...`);
      } catch (err: any) {
        return toolResult(`发送失败: ${err.message}`, true);
      }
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

      return { content: [{ type: "text" as const, text }], details: { lockStatus: lock } };
    },
  });

  pi.registerTool({
    name: "weixin_force_unlock",
    label: "Weixin Force Unlock",
    description: "强制释放微信 session 锁（谨慎使用！会中断其他 session 的连接）",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const lock = await checkLockStatus();
      if (!lock.locked) return toolResult("当前没有锁，无需释放");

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
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      ctx.hasUI && (await ctx.ui.notify("正在启动微信登录...", "info"));
      const ok = await performLogin(ctx);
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
    description: "微信扫码登录",
    handler: async (_args, ctx) => {
      await ctx.ui.notify("正在启动微信登录...", "info");
      const ok = await performLogin(ctx);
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

  pi.registerCommand("weixin-new", {
    description: "重置微信会话（新建 pi session，AI 对话上下文清空）",
    handler: async (_args, ctx) => {
      await ctx.ui.notify("正在重置会话...", "info");
      const result = await ctx.newSession({
        withSession: async (newCtx) => {
          await newCtx.ui.notify("✅ 会话已重置", "info");
        },
      });
      if (result.cancelled) await ctx.ui.notify("已取消重置", "warning");
    },
  });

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
