import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** 提取消息里的文本 */
export function textOf(message: any): string {
  if (!message?.content) return "";
  if (typeof message.content === "string") return message.content;
  let out = "";
  for (const block of message.content) {
    if (block?.type === "text" && typeof block.text === "string") out += block.text;
  }
  return out;
}

/**
 * 从 agent run 的消息里配对出「注入标记 → 回复文本」。
 *
 * 多个用户的消息可能通过 steer/followUp 合入同一个 run，messages 里会有
 * 多对 (user, assistant...)，每一对都要单独回复。
 *
 * @param messages agent_end 的 messages
 * @param extractId 从 user 消息文本里取出路由 id（取不到返回 undefined）
 */
export function pairReplies(
  messages: any[],
  extractId: (userText: string) => string | undefined,
  includeEmpty = false,
): Array<{ id: string; text: string }> {
  const out: Array<{ id: string; text: string }> = [];

  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role !== "user") continue;

    const id = extractId(textOf(messages[i]));
    if (!id) continue; // 不是机器人注入的消息

    // 收集该 user 之后、下一个 user 之前的 assistant 文本（处理含 tool call 的回合）
    const parts: string[] = [];
    for (let j = i + 1; j < messages.length; j++) {
      if (messages[j]?.role === "user") break;
      if (messages[j]?.role === "assistant") {
        const t = textOf(messages[j]);
        if (t) parts.push(t);
      }
    }

    const text = parts.join("").trim();
    if (text || includeEmpty) out.push({ id, text });
  }
  return out;
}

// ============================================================================
// 进度通知
// ============================================================================

/** 社区约定的一组重置关键词 */
export const RESET_COMMANDS = ["/new", "/reset", "/clear", "新会话", "重新开始", "清空对话"];

/** 是否是会话重置指令 */
export function isResetCommand(text: string): boolean {
  const t = text.trim().toLowerCase();
  return RESET_COMMANDS.some((c) => t === c.toLowerCase());
}

// ============================================================================
// 机器人管理命令
// ============================================================================

/**
 * 注册「重置会话」命令：新建 pi session，AI 对话上下文清空。
 * 三个平台共用同一实现。
 */
export function registerNewSessionCommand(pi: ExtensionAPI, prefix: string) {
  pi.registerCommand(`${prefix}-new`, {
    description: "重置会话（新建 pi session，AI 对话上下文清空）",
    handler: async (_args, ctx) => {
      await ctx.ui.notify("正在重置会话...", "info");
      const result = await ctx.newSession({
        withSession: async (newCtx) => newCtx.ui.notify("✅ 会话已重置", "info"),
      });
      if (result.cancelled) await ctx.ui.notify("已取消重置", "warning");
    },
  });
}
