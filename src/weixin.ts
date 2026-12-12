/**
 * pi-weixinbot
 * 
 * 微信机器人 extension for pi
 * 支持扫码登录和消息收发
 * 
 * 参考: https://github.com/Tencent/openclaw-weixin
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@mariozechner/pi-ai";
import { generate as generateQrCode } from "qrcode-terminal";

import {
  getUpdates,
  sendMessage as sendWeixinMessage,
  DEFAULT_BASE_URL,
} from "./weixin-api.ts";
import type { WeixinMessage, WeixinAccountData } from "./types.ts";
import {
  fullQRLogin,
  getLoggedInAccounts,
  logoutAccount,
  getStateDir,
} from "./weixin-auth.ts";
import {
  acquireLock,
  releaseLock,
  checkLockStatus,
  forceReleaseLock,
} from "./lock-manager.ts";

// ============================================================================
// 类型定义
// ============================================================================

interface Session {
  frame: any;
  streamId: string;
  userId: string;
  chatId: string;
  timestamp: number;
  accountId: string;
  contextToken?: string;
}

/** 待处理消息的生命周期状态 */
type PendingState =
  /** 已入队，尚未发送给 AI */
  | "queued"
  /** 已发送给 AI，等待回复 */
  | "sent"
  /** 已回复（或已放弃），终态 */
  | "done";

interface PendingMessage {
  reqId: string;
  type: string;
  text: string;
  accountId: string;
  userId: string;
  contextToken?: string;
  state: PendingState;
  /** 是否已经给该用户发出过回复（防止重复回复） */
  replied: boolean;
  createdAt: number;
  /** 发送到 AI 失败时的重试次数 */
  attempts: number;
}

/** 注入到 user 消息里的路由标记，agent_end 时据此把回复送回正确的用户 */
const REPLY_MARKER_PREFIX = "[weixinbot]";

/** 单条待处理消息的最长存活时间（超时后丢弃，避免队列无限增长） */
const PENDING_TTL_MS = 10 * 60 * 1000;

/** 发送到 AI 失败时的最大重试次数 */
const MAX_SEND_ATTEMPTS = 3;

// ============================================================================
// 工具函数
// ============================================================================

function generateClientId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 10);
  return `pi-weixin-${timestamp}-${random}`;
}

function getSessionId(): string {
  if (process.env.PI_SESSION_ID) return process.env.PI_SESSION_ID;
  if (process.env.PI_INSTANCE_ID) return process.env.PI_INSTANCE_ID;
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 6);
  return `sess-${timestamp}-${random}`;
}

function getConfigPath(): string {
  return join(getStateDir(), "config.json");
}

// ============================================================================
// 消息处理
// ============================================================================

/**
 * 从消息中提取文本内容
 */
function extractTextBody(itemList?: WeixinMessage["item_list"]): string {
  if (!itemList?.length) return "";

  for (const item of itemList) {
    // 文本消息
    if (item.type === 1 && item.text_item?.text != null) {
      let text = String(item.text_item.text);

      // 处理引用消息
      const ref = item.ref_msg;
      if (ref?.message_item) {
        const refType = ref.message_item.type;
        // 引用的是媒体消息，只取当前文本
        if (refType === 2 || refType === 3 || refType === 4 || refType === 5) {
          // 媒体类型
        }
        // 引用的是文本，添加引用前缀
        else if (refType === 1 && ref.message_item.text_item?.text) {
          text = `[引用: ${ref.message_item.text_item.text}]\n${text}`;
        }
      }

      return text;
    }

    // 语音转文字
    if (item.type === 3 && item.voice_item?.text) {
      return item.voice_item.text;
    }
  }

  return "";
}

/**
 * 过滤 Markdown 特殊字符（用于发送到微信）
 */
function filterMarkdown(text: string): string {
  // 移除可能干扰微信显示的 Markdown 格式
  return text
    .replace(/\*\*(.*?)\*\*/g, "$1")  // 粗体
    .replace(/\*(.*?)\*/g, "$1")      // 斜体
    .replace(/`(.*?)`/g, "$1")        // 行内代码
    .replace(/```[\s\S]*?```/g, (match) => {
      // 代码块，保留内容
      return match.replace(/```\w*\n?/g, "").trim();
    })
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")  // 链接
    .replace(/^#+\s*/gm, "")          // 标题标记
    .replace(/^[-*]\s+/gm, "• ")      // 列表标记
    .replace(/^\d+\.\s+/gm, "");      // 有序列表
}

// ============================================================================
// Extension
// ============================================================================

export default function (pi: ExtensionAPI) {
  // 保存 pi 实例供内部函数使用
  const piInstance = pi;
  // 初始化
  const SESSION_ID = getSessionId();


  // 全局状态
  let currentAccount: (WeixinAccountData & { accountId: string }) | null = null;
  let isConnected = false;
  let monitorAbortController: AbortController | null = null;
  let loginInProgress = false;

  const pendingMessages: PendingMessage[] = [];
  let isProcessing = false;

  // ============================================================================
  // 状态栏更新
  // ============================================================================

  async function updateStatus(ctx: any) {
    if (!ctx?.ui?.setStatus) return;

    // 未登录且非登录中时，不显示状态栏
    if (!currentAccount && !loginInProgress) {
      ctx.ui.setStatus("weixinbot", "");
      return;
    }

    let status = "[微信]";

    if (loginInProgress) {
      status += " ⏳ 登录中...";
    } else if (isConnected && currentAccount) {
      const accountShort = currentAccount.accountId.slice(0, 8);
      const pending = pendingMessages.filter((m) => m.state !== "done").length;
      status += ` ✅ 已连接 | ${accountShort}... | 待处理:${pending}`;
    } else {
      status += " ❌ 已断开";
    }

    // 添加锁状态
    const lockStatus = await checkLockStatus();
    if (lockStatus.locked) {
      if (lockStatus.ownedByMe) {
        status += " | 🔒";
      } else {
        status += " | ❌ 被占用";
      }
    }

    ctx.ui.setStatus("weixinbot", status);
  }

  // ============================================================================
  // 配置管理
  // ============================================================================

  async function loadConfig(): Promise<{ lastAccountId?: string }> {
    try {
      const data = await readFile(getConfigPath(), "utf8");
      return JSON.parse(data);
    } catch {
      return {};
    }
  }

  async function saveConfig(cfg: { lastAccountId?: string }) {
    await mkdir(dirname(getConfigPath()), { recursive: true });
    await writeFile(getConfigPath(), JSON.stringify(cfg, null, "\t") + "\n");
  }

  // ============================================================================
  // 消息队列处理
  // ============================================================================

  /** 查找待处理消息 */
  function findPending(reqId: string): PendingMessage | undefined {
    return pendingMessages.find((m) => m.reqId === reqId);
  }

  /** 从队列中移除待处理消息 */
  function removePending(reqId: string) {
    const idx = pendingMessages.findIndex((m) => m.reqId === reqId);
    if (idx !== -1) pendingMessages.splice(idx, 1);
  }

  /**
   * 当前正在等待 AI 回复的消息（已发送但还没回复）。
   * 手动发送（weixin_send）和 agent_end 的兜底路由都用它。
   */
  function currentTarget(): PendingMessage | undefined {
    return pendingMessages.find((m) => m.state === "sent" && !m.replied);
  }

  /** 清理超时的待处理消息，防止队列无限增长 */
  function cleanupPending() {
    const now = Date.now();
    for (let i = pendingMessages.length - 1; i >= 0; i--) {
      const m = pendingMessages[i];
      if (now - m.createdAt > PENDING_TTL_MS) {
        pendingMessages.splice(i, 1);
      }
    }
  }

  /** 构造发送给 AI 的文本，注入路由标记以便回复能定位到正确的用户 */
  function buildPrompt(message: PendingMessage): string {
    return `${REPLY_MARKER_PREFIX} [${message.reqId}]\n${message.text}`;
  }

  /** 从回复文本中剔除路由标记 */
  function stripMarker(text: string): string {
    return text.replace(/\[weixinbot\]\s*\[[^\]]*\]/g, "").trim();
  }

  /** 提取消息中的文本内容 */
  function messageText(message: any): string {
    if (!message?.content) return "";
    if (typeof message.content === "string") return message.content;
    let out = "";
    for (const block of message.content) {
      if (block?.type === "text" && typeof block.text === "string") out += block.text;
    }
    return out;
  }

  /**
   * 处理消息队列。
   *
   * 关键点：每条消息发送后立即标记为 "sent"（而不是等到回复才出队），
   * 这样后续消息不会被重复发送；回复由 agent_end 按 user/assistant 配对路由。
   */
  async function processMessageQueue(ctx?: any) {
    if (isProcessing) return;

    const message = pendingMessages.find((m) => m.state === "queued");
    if (!message) return;

    // 检查账户是否匹配
    if (message.accountId !== currentAccount?.accountId) {
      console.log(`[weixinbot] 账户不匹配，丢弃消息 ${message.reqId.slice(0, 8)}`);
      removePending(message.reqId);
      processMessageQueue(ctx);
      return;
    }

    isProcessing = true;
    message.state = "sent";

    try {
      await pi.sendUserMessage([{ type: "text", text: buildPrompt(message) }], { deliverAs: "followUp" });
      console.log(`[weixinbot] → AI (${message.reqId.slice(0, 8)})`);
    } catch (err: any) {
      const reason = err?.message ?? String(err);
      console.error(`[weixinbot] → AI 失败: ${reason}`);

      // Agent 忙（极少见）时有限次重试，避免消息静默丢失
      if (message.attempts < MAX_SEND_ATTEMPTS && /already processing/i.test(reason)) {
        message.attempts++;
        message.state = "queued";
        isProcessing = false;
        setTimeout(() => processMessageQueue(ctx), 500);
        return;
      }

      // 重试仍失败：丢弃并告知用户
      removePending(message.reqId);
      isProcessing = false;
      try {
        await sendTextMessage(
          message.userId,
          `⚠️ 处理消息失败：${reason}`,
          message.contextToken,
        );
      } catch {
        // 通知失败就算了
      }
      processMessageQueue(ctx);
      return;
    }

    isProcessing = false;
    await updateStatus(ctx);

    // 继续处理队列中的下一条
    processMessageQueue(ctx);
  }

  // ============================================================================
  // 微信消息监控
  // ============================================================================

  async function startMonitor(piInstance?: ExtensionAPI) {
    if (!currentAccount?.token || !currentAccount.accountId) {
      console.log(`[weixinbot] 无法启动监控：未登录`);
      return;
    }

    if (monitorAbortController) {
      monitorAbortController.abort();
    }

    monitorAbortController = new AbortController();
    const abortSignal = monitorAbortController.signal;

    let getUpdatesBuf = "";

    console.log(`[weixinbot] 启动监控`);

    async function poll() {
      if (abortSignal.aborted) return;

      try {
        const resp = await getUpdates({
          baseUrl: currentAccount!.baseUrl ?? DEFAULT_BASE_URL,
          token: currentAccount!.token,
          get_updates_buf: getUpdatesBuf,
          timeoutMs: 35000,
        });

        if (typeof resp.ret === "number" && resp.ret !== 0) {
          console.log(`[weixinbot] getUpdates: ret=${resp.ret}, errcode=${resp.errcode}`);
          if (resp.errcode === -14) {
            // Session 过期
            console.log(`[weixinbot] ⚠️ Session 过期`);
            isConnected = false;
            // 发送通知给用户
            if (piInstance) {
              piInstance.sendMessage({
                customType: "weixinbot-status",
                content: "⚠️ 微信 Session 已过期，请使用 /weixin-login 重新登录",
                display: true,
              }, { deliverAs: "steer", triggerTurn: false });
            }
            return;
          }
        }

        // 更新 sync buf
        if (resp.get_updates_buf) {
          getUpdatesBuf = resp.get_updates_buf;
        }

        // 处理消息
        if (resp.msgs && resp.msgs.length > 0) {
          for (const msg of resp.msgs) {
            // 忽略自己发送的消息（message_type === 2 是 BOT）
            if (msg.message_type === 2) continue;

            const fromUserId = msg.from_user_id ?? "";
            if (!fromUserId) continue;

            const textBody = extractTextBody(msg.item_list);
            if (!textBody && (!msg.item_list || msg.item_list.length === 0)) continue;

            // 构建消息文本
            let messageText = textBody;

            // 检查是否有媒体附件
            const hasImage = msg.item_list?.some(i => i.type === 2);
            const hasVideo = msg.item_list?.some(i => i.type === 5);
            const hasFile = msg.item_list?.some(i => i.type === 4);
            const hasVoice = msg.item_list?.some(i => i.type === 3 && !i.voice_item?.text);

            if (hasImage) messageText += "\n[收到图片消息]";
            if (hasVideo) messageText += "\n[收到视频消息]";
            if (hasFile) messageText += "\n[收到文件消息]";
            if (hasVoice && !textBody) messageText = "[收到语音消息，需微信端查看]";

            // 发送消息到 AI
            const reqId = generateClientId();
            pendingMessages.push({
              reqId,
              type: "text",
              text: messageText,
              accountId: currentAccount!.accountId,
              userId: fromUserId,
              contextToken: msg.context_token,
              state: "queued",
              replied: false,
              createdAt: Date.now(),
              attempts: 0,
            });
          }

          // 处理消息队列
          processMessageQueue();
        }
      } catch (err) {
        console.error(`[weixinbot] getUpdates 异常: ${err}`);

      }

      // 定期清理超时消息
      cleanupPending();

      // 继续轮询
      if (!abortSignal.aborted) {
        setTimeout(poll, 100);
      }
    }

    poll();
  }

  function stopMonitor() {
    if (monitorAbortController) {
      monitorAbortController.abort();
      monitorAbortController = null;
      console.log(`[weixinbot] 监控停止`);
    }
  }

  // ============================================================================
  // 发送消息
  // ============================================================================

  async function sendTextMessage(to: string, text: string, contextToken?: string): Promise<void> {
    if (!currentAccount?.token) {
      throw new Error("未登录微信，请先登录");
    }

    const filteredText = filterMarkdown(text);

    await sendWeixinMessage({
      baseUrl: currentAccount.baseUrl ?? DEFAULT_BASE_URL,
      token: currentAccount.token,
      to,
      text: filteredText,
      clientId: generateClientId(),
      contextToken,
    });
  }

  // ============================================================================
  // 登录/登出
  // ============================================================================

  /**
   * 渲染登录二维码。
   *
   * 微信返回的 qrcode_img_content 是二维码指向的 HTTPS 链接（不是图片数据），
   * 把这个链接编码成二维码即可扫码；也可以直接在手机上打开该链接。
   */
  function renderQrCode(url: string): string[] {
    let output = "";
    try {
      generateQrCode(url, { small: true }, (qr) => {
        output = qr;
      });
    } catch (err) {
      console.error(`[weixinbot] 二维码渲染失败: ${err}`);
      return [];
    }
    return output.split("\n");
  }

  /** 展示二维码：TUI 下显示为组件，终端模式下直接打印 */
  async function showQrCode(url: string, ctx?: any) {
    const lines = renderQrCode(url);
    if (lines.length === 0) return;

    // 保存二维码链接，方便在手机上直接打开
    try {
      await mkdir(getStateDir(), { recursive: true });
      await writeFile(join(getStateDir(), "qrcode-url.txt"), url + "\n", "utf8");
    } catch {
      // 保存失败不影响扫码
    }

    if (ctx?.ui?.setWidget) {
      // TUI: 显示在编辑器上方，不会被重绘冲掉
      ctx.ui.setWidget("weixinbot-qr", lines);
    } else {
      // 终端模式: 直接打印
      console.log(lines.join("\n"));
    }

    if (ctx?.hasUI) {
      await ctx.ui.notify(
        "请用微信扫描二维码完成登录（链接已保存到 ~/.pi/agent/weixin/qrcode-url.txt）",
        "info",
      );
    }
  }

  /** 清除二维码显示 */
  function clearQrCode(ctx?: any) {
    try {
      ctx?.ui?.setWidget?.("weixinbot-qr", undefined);
    } catch {
      // 忽略
    }
  }

  async function performLogin(ctx?: any): Promise<boolean> {
    try {
      // 先检查是否已有保存的账户（token）
      const config = await loadConfig();
      const accounts = getLoggedInAccounts();

      // 如果有已保存的账户，尝试直接加载（无需扫码）
      if (config.lastAccountId) {
        const savedAccount = accounts.find(a => a.accountId === config.lastAccountId);

        if (savedAccount?.token) {

          // 尝试获取排他锁
          const lockResult = await acquireLock(SESSION_ID, savedAccount.accountId);
          if (!lockResult.success) {
            console.log(`[weixinbot] 无法获取锁`);
            if (ctx?.hasUI) {
              await ctx.ui.notify(`[weixinbot] ${lockResult.message}`, "error");
            }
            await updateStatus(ctx);
            return false;
          }

          currentAccount = savedAccount;
          isConnected = true;

          // 启动消息监控
          startMonitor(pi);


          if (ctx?.hasUI) {
            await ctx.ui.notify(`[weixinbot] 微信已连接（从缓存加载）`, "info");
          }

          await updateStatus(ctx);
          return true;
        }
      }

      // 没有保存的账户，走二维码登录流程
      loginInProgress = true;
      await updateStatus(ctx);

      const result = await fullQRLogin({
        onStatus: (status, message) => {
          console.log(`[weixinbot] 登录状态: ${status}${message ? ` - ${message}` : ""}`);
        },
        onQRCode: (url) => {
          showQrCode(url, ctx);
        },
      });

      loginInProgress = false;
      clearQrCode(ctx);

      if (result.connected && result.accountId) {
        // 加载保存的账户
        const accounts = getLoggedInAccounts();
        currentAccount = accounts.find(a => a.accountId === result.accountId) ?? null;

        if (currentAccount) {
          // 尝试获取排他锁
          const lockResult = await acquireLock(SESSION_ID, result.accountId);
          if (!lockResult.success) {
            console.log(`[weixinbot] 无法获取锁`);
            if (ctx?.hasUI) {
              await ctx.ui.notify(`[weixinbot] ${lockResult.message}`, "error");
            }
            // 虽然登录成功，但不启动监控，因为锁被其他 session 持有
            currentAccount = null;
            await updateStatus(ctx);
            return false;
          }

          await saveConfig({ lastAccountId: result.accountId });
          isConnected = true;

          // 启动消息监控
          startMonitor(pi);

          await updateStatus(ctx);
          return true;
        }
      }

      console.log(`[weixinbot] 登录失败`);
      await updateStatus(ctx);
      return false;
    } catch (err) {
      loginInProgress = false;
      console.error(`[weixinbot] 登录异常: ${err}`);

      await updateStatus(ctx);
      return false;
    }
  }

  async function performLogout(accountId: string, ctx?: any): Promise<void> {
    logoutAccount(accountId);
    if (currentAccount?.accountId === accountId) {
      stopMonitor();
      await releaseLock(SESSION_ID);
      currentAccount = null;
      isConnected = false;
    }
    console.log(`[weixinbot] 已退出登录`);
    await updateStatus(ctx);
  }

  // ============================================================================
  // 注册工具
  // ============================================================================

  // 发送消息工具
  pi.registerTool({
    name: "weixin_send",
    label: "Weixin Send",
    description: "发送文本消息给微信用户",
    parameters: Type.Object({
      text: Type.String({ description: "要发送的文本内容" }),
      to: Type.Optional(Type.String({ description: "接收者用户 ID（可选，默认发送给当前对话用户）" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      try {
        // 确定接收者：显式指定 > 当前正在处理的微信消息 > 最近一条
        let toUserId = params.to;
        let contextToken: string | undefined;

        const target = currentTarget();
        if (!toUserId && target) {
          toUserId = target.userId;
          contextToken = target.contextToken;
        }

        if (!toUserId) {
          const recent = pendingMessages[pendingMessages.length - 1];
          if (recent) {
            toUserId = recent.userId;
            contextToken = recent.contextToken;
          }
        }

        if (!toUserId) {
          return {
            content: [{ type: "text", text: "错误：无法确定接收者，请指定 'to' 参数" }],
            details: {},
            isError: true,
          };
        }

        await sendTextMessage(
          toUserId,
          params.text,
          contextToken
        );

        return {
          content: [{ type: "text", text: `消息已发送给 ${toUserId.slice(0, 8)}...` }],
          details: {},
        };
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `发送失败: ${err.message}` }],
          details: {},
          isError: true,
        };
      }
    },
  });

  // 获取登录状态
  pi.registerTool({
    name: "weixin_status",
    label: "Weixin Status",
    description: "获取当前微信连接状态",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const accounts = getLoggedInAccounts();
      const lockStatus = await checkLockStatus();

      // 更新状态栏
      await updateStatus(ctx);

      let statusText = `[weixinbot] 状态:\n`;
      statusText += `- 已登录账户: ${accounts.length}\n`;

      for (const acc of accounts) {
        const isCurrent = currentAccount?.accountId === acc.accountId;
        statusText += `\n  - ${acc.accountId?.slice(0, 12)}... ${isCurrent ? "(当前)" : ""}`;
        if (acc.name) statusText += ` (${acc.name})`;
      }

      statusText += `\n\n- 当前连接: ${isConnected ? "已连接" : "未连接"}`;

      // 添加锁状态信息
      if (lockStatus.locked) {
        if (lockStatus.ownedByMe) {
          statusText += `\n- 独占锁: 🔒 当前 session 持有`;
        } else {
          const otherSession = lockStatus.session?.sessionId?.slice(0, 8);
          const otherPid = lockStatus.session?.pid;
          statusText += `\n- 独占锁: ❌ 被其他 session 占用 (PID: ${otherPid}, Session: ${otherSession}...)`;
        }
      } else {
        statusText += `\n- 独占锁: 🔓 未锁定`;
      }

      return {
        content: [{ type: "text", text: statusText }],
        details: { lockStatus },
      };
    },
  });

  // 强制释放锁工具（用于异常情况）
  pi.registerTool({
    name: "weixin_force_unlock",
    label: "Weixin Force Unlock",
    description: "强制释放微信 session 锁（谨慎使用！会中断其他 session 的连接）",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const lockStatus = await checkLockStatus();

      if (!lockStatus.locked) {
        return {
          content: [{ type: "text", text: "当前没有锁，无需释放" }],
          details: {},
        };
      }

      if (lockStatus.ownedByMe) {
        await releaseLock(SESSION_ID);
        return {
          content: [{ type: "text", text: "✅ 已释放当前 session 持有的锁" }],
          details: {},
        };
      }

      // 强制释放其他 session 的锁
      const otherSession = lockStatus.session?.sessionId?.slice(0, 8);
      const otherPid = lockStatus.session?.pid;

      const success = await forceReleaseLock();
      if (success) {
        return {
          content: [{ type: "text", text: `✅ 已强制释放 session ${otherSession}... (PID: ${otherPid}) 的锁` }],
          details: {},
        };
      } else {
        return {
          content: [{ type: "text", text: "❌ 强制释放锁失败" }],
          details: {},
          isError: true,
        };
      }
    },
  });

  // 微信登录
  pi.registerTool({
    name: "weixin_login",
    label: "Weixin Login",
    description: "通过扫码登录微信（请使用手机微信扫描二维码）",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      // 检查是否有二维码显示能力
      if (ctx.hasUI) {
        await ctx.ui.notify("正在启动微信登录...", "info");
      }

      const success = await performLogin(ctx);

      if (success) {
        if (ctx.hasUI) {
          await ctx.ui.notify("微信登录成功！", "info");
        }
        return {
          content: [{ type: "text", text: "✅ 微信登录成功！消息监控已启动。" }],
          details: {},
        };
      } else {
        if (ctx.hasUI) {
          await ctx.ui.notify("微信登录失败", "error");
        }
        return {
          content: [{ type: "text", text: "❌ 微信登录失败，请重试。" }],
          details: {},
          isError: true,
        };
      }
    },
  });

  // 微信登出
  pi.registerTool({
    name: "weixin_logout",
    label: "Weixin Logout",
    description: "退出当前微信登录",
    parameters: Type.Object({
      accountId: Type.Optional(Type.String({ description: "要登出的账户 ID（可选，默认登出当前账户）" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const accountId = params.accountId ?? currentAccount?.accountId;

      if (!accountId) {
        return {
          content: [{ type: "text", text: "没有登录的账户" }],
          details: {},
        };
      }

      await performLogout(accountId, ctx);

      return {
        content: [{ type: "text", text: `已退出账户 ${accountId.slice(0, 12)}...` }],
        details: {},
      };
    },
  });

  // ============================================================================
  // 注册命令
  // ============================================================================

  // 微信登录命令
  pi.registerCommand("weixin-login", {
    description: "微信扫码登录",
    handler: async (_args, ctx) => {
      await ctx.ui.notify("正在启动微信登录...", "info");
      const success = await performLogin(ctx);
      if (success) {
        await ctx.ui.notify("微信登录成功！", "info");
      } else {
        await ctx.ui.notify("微信登录失败", "error");
      }
    },
  });

  // 微信状态命令
  pi.registerCommand("weixin-status", {
    description: "查看微信连接状态",
    handler: async (_args, ctx) => {
      const accounts = getLoggedInAccounts();
      const lockStatus = await checkLockStatus();
      let status = `已登录账户: ${accounts.length}\n`;
      for (const acc of accounts) {
        const isCurrent = currentAccount?.accountId === acc.accountId;
        status += `- ${acc.accountId?.slice(0, 12)}... ${isCurrent ? "(当前)" : ""}\n`;
      }
      status += `当前连接: ${isConnected ? "已连接" : "未连接"}\n`;

      // 添加锁状态
      if (lockStatus.locked) {
        if (lockStatus.ownedByMe) {
          status += `独占锁: 🔒 当前 session 持有`;
        } else {
          status += `独占锁: ❌ 被其他 session 占用`;
        }
      } else {
        status += `独占锁: 🔓 未锁定`;
      }

      await ctx.ui.notify(status, "info");
      await updateStatus(ctx);
    },
  });

  // ============================================================================
  // 流处理 - 捕获 AI 回复并发送回微信
  // ============================================================================

  /**
   * 把 AI 的回复发送给对应的微信用户。
   */
  async function deliverReply(pending: PendingMessage, rawText: string, ctx?: any) {
    if (pending.replied) return;

    const replyText = stripMarker(rawText);

    if (replyText) {
      pending.replied = true;
      try {
        await sendTextMessage(pending.userId, replyText, pending.contextToken);
        console.log(`[weixinbot] → 已回复 ${pending.userId.slice(0, 8)}...`);
      } catch (err: any) {
        console.error(`[weixinbot] → 发送失败: ${err?.message ?? err}`);
        // 发送失败也标记为已处理，避免重复发送
        pending.replied = true;
      }
    }

    pending.state = "done";
    removePending(pending.reqId);
    await updateStatus(ctx);
  }

  /**
   * agent_end 时把回复送回正确的用户。
   *
   * 一次 agent run 里可能包含多个微信用户的消息（steer/followUp 合并），
   * 所以按 (user, assistant...) 配对路由，而不是只看最后一条消息。
   */
  pi.on("agent_end", async (event, ctx) => {
    if (!isConnected || !currentAccount) return;

    const messages = (event.messages ?? []) as any[];
    let matched = false;

    for (let i = 0; i < messages.length; i++) {
      const userMsg = messages[i];
      if (userMsg?.role !== "user") continue;

      const userText = messageText(userMsg);
      const match = userText.match(/\[weixinbot\]\s*\[([^\]]+)\]/);
      if (!match) continue; // 不是微信注入的消息

      const pending = findPending(match[1]);
      if (!pending || pending.replied) continue;
      matched = true;

      // 收集该 user 消息之后、下一个 user 消息之前的 assistant 文本
      const parts: string[] = [];
      let aborted = false;
      for (let j = i + 1; j < messages.length; j++) {
        const m = messages[j];
        if (m?.role === "user") break;
        if (m?.role === "assistant") {
          if (m.stopReason === "aborted" || m.stopReason === "error") aborted = true;
          const t = messageText(m);
          if (t) parts.push(t);
        }
      }

      const content = parts.join("").trim();

      if (content) {
        await deliverReply(pending, content, ctx);
      } else if (!aborted) {
        // AI 正常结束但没输出内容：标记完成，避免堆积
        pending.state = "done";
        removePending(pending.reqId);
        await updateStatus(ctx);
      }
      // aborted/error 时保留 pending，等可能的重试（agent_end 会再次触发）
    }

    // 兜底：本次 run 没有带标记的 user 消息（例如失败后重试的续跑），
    // 把回复送给当前等待中的那条消息。
    if (!matched) {
      const hasUserMessage = messages.some((m) => m?.role === "user");
      if (!hasUserMessage) {
        const pending = currentTarget();
        if (pending) {
          let content = "";
          for (const m of messages) {
            if (m?.role === "assistant") content += messageText(m);
          }
          if (content.trim()) {
            await deliverReply(pending, content, ctx);
          }
        }
      }
    }
  });

  // ============================================================================
  // 事件处理
  // ============================================================================

  // 会话启动时仅初始化状态（不自动连接微信）
  pi.on("session_start", async (_event, ctx) => {
    // 初始化状态栏
    await updateStatus(ctx);
  });

  // 会话关闭时停止监控并释放锁
  pi.on("session_shutdown", async (_event, _ctx) => {
    stopMonitor();
    await releaseLock(SESSION_ID);
  });

  // ============================================================================
  // 启动提示
  // ============================================================================

}

// 导出工具函数供外部使用
export { getLoggedInAccounts, fullQRLogin } from "./weixin-auth.ts";
export { sendMessage as sendWeixinMessage, DEFAULT_BASE_URL } from "./weixin-api.ts";
