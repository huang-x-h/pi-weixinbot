/**
 * 回归测试：微信消息队列 + 回复路由
 *
 * 覆盖两个历史 bug：
 *   1. 队列卡死：agent run 期间到达的第 2 条消息永远不会被发送给 AI
 *      （旧实现里 processMessageQueue 在 message_end 里被 isProcessing 挡住，
 *        而轮询侧只在有新消息时才调用它 → 消息卡在队列里直到用户再发一条）
 *   2. 回复串号：多用户并发时，AI 的回复被发给了错误的人
 *      （旧实现在每条 assistant message_end 时就 pop 队首用户）
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let testHome = "";
vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, homedir: () => testHome };
});

// ---------------------------------------------------------------------------
// 被 mock 的模块
// ---------------------------------------------------------------------------

const injectedMsgs: any[] = [];
const sentMessages: Array<{ to: string; text: string; contextToken?: string }> = [];
const typingStatuses: number[] = [];
let sendFailures = 0;

vi.mock("../src/weixin-api.ts", () => ({
  getUpdates: vi.fn(async (params: any) => {
    if (injectedMsgs.length > 0) {
      const msgs = injectedMsgs.splice(0, injectedMsgs.length);
      return { ret: 0, msgs, get_updates_buf: params.get_updates_buf };
    }
    // 模拟服务端长轮询挂起
    await new Promise((r) => setTimeout(r, 30));
    return { ret: 0, msgs: [], get_updates_buf: params.get_updates_buf };
  }),
  sendMessage: vi.fn(async (params: any) => {
    if (sendFailures > 0) { sendFailures--; throw new Error("network failed"); }
    sentMessages.push({ to: params.to, text: params.text, contextToken: params.contextToken });
  }),
  getConfig: vi.fn(async () => ({ ret: 0, typing_ticket: "test-ticket" })),
  sendTyping: vi.fn(async (params: any) => { typingStatuses.push(params.status); }),
  notifyStart: vi.fn(async () => ({ ret: 0 })),
  notifyStop: vi.fn(async () => ({ ret: 0 })),
  DEFAULT_BASE_URL: "https://ilinkai.weixin.qq.com",
}));

vi.mock("../src/weixin-auth.ts", () => ({
  fullQRLogin: vi.fn(async () => ({ connected: true, accountId: "acct@test", message: "ok" })),
  getLoggedInAccounts: vi.fn(() => [
    { accountId: "acct@test", token: "tok", baseUrl: "https://ilinkai.weixin.qq.com" },
  ]),
  logoutAccount: vi.fn(),
  getStateDir: () => join(testHome, ".pi", "agent", "weixin"),
}));

vi.mock("typebox", () => ({
  Type: new Proxy(
    {},
    {
      get: (_, prop: string) => (...args: any[]) => ({
        type: String(prop).toLowerCase(),
        args,
        _mockType: prop,
      }),
    },
  ),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
  Type: new Proxy(
    {},
    {
      get: (_, prop: string) => (...args: any[]) => ({
        type: String(prop).toLowerCase(),
        args,
        _mockType: prop,
      }),
    },
  ),
}));

// ---------------------------------------------------------------------------
// 测试脚手架
// ---------------------------------------------------------------------------

const handlers = new Map<string, Function>();
const tools = new Map<string, any>();

/** 发给 AI 的消息（prompt 文本） */
const sentToAI: string[] = [];
/** 挂起的 agent run，测试手动推进 */
const pendingRuns: Array<() => Promise<void>> = [];
/** auto: 立即回复；manual: 测试调用 pendingRuns[i]() 时回复；silent: 只放行不回复 */
let respondMode: "auto" | "manual" | "silent" = "auto";

function buildUserMessage(text: string) {
  return { role: "user", content: [{ type: "text", text }] };
}
function buildAssistantMessage(text: string) {
  return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
}

const mockCtx: any = {
  ui: {
    setStatus: vi.fn(),
    setWidget: vi.fn(),
    notify: vi.fn(),
  },
  hasUI: false,
  mode: "print",
};

async function emitAgentEnd(messages: any[]) {
  const handler = handlers.get("agent_end");
  if (!handler) throw new Error("agent_end handler not registered");
  await handler({ messages }, mockCtx);
}

function makeMockPi() {
  return {
    on: vi.fn((event: string, handler: any) => {
      handlers.set(event, handler);
      return () => {};
    }),
    registerTool: vi.fn((tool: any) => {
      tools.set(tool.name, tool);
    }),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => undefined),
    getActiveTools: vi.fn(() => []),
    setActiveTools: vi.fn(),
    getAllTools: vi.fn(() => []),
    sendMessage: vi.fn(),
    exec: vi.fn(),
    sendUserMessage: vi.fn(async (content: any[]) => {
      const text = content[0].text;
      sentToAI.push(text);
      if (respondMode === "auto") {
        await emitAgentEnd([buildUserMessage(text), buildAssistantMessage(`答案:${lastLine(text)}`)]);
        return;
      }
      // 挂起，等测试推进
      await new Promise<void>((resolve) => {
        pendingRuns.push(async () => {
          if (respondMode === "manual") {
            await emitAgentEnd([buildUserMessage(text), buildAssistantMessage(`答案:${lastLine(text)}`)]);
          }
          resolve();
        });
      });
    }),
  };
}

function lastLine(text: string): string {
  return text.split("\n").slice(-1)[0];
}

function makeWeixinMessage(fromUserId: string, text: string, contextToken?: string) {
  return {
    message_type: 1,
    from_user_id: fromUserId,
    context_token: contextToken,
    item_list: [{ type: 1, text_item: { text } }],
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 等待轮询把注入的消息取走并处理 */
async function flush(ms = 150) {
  await sleep(ms);
}

beforeEach(async () => {
  testHome = mkdtempSync(join(tmpdir(), "weixinbot-test-"));
  mkdirSync(join(testHome, ".pi", "agent", "weixin"), { recursive: true });
  writeFileSync(join(testHome, ".pi", "agent", "weixin", "accounts.json"), "[]", "utf8");
  writeFileSync(join(testHome, ".pi", "agent", "weixin", "config.json"), "{}", "utf8");

  injectedMsgs.length = 0;
  sentMessages.length = 0;
  typingStatuses.length = 0;
  sendFailures = 0;
  sentToAI.length = 0;
  pendingRuns.length = 0;
  respondMode = "auto";
  handlers.clear();
  tools.clear();

  vi.resetModules();
  const extensionFactory = (await import("../src/weixin.ts")).default;
  extensionFactory(makeMockPi());
});

afterEach(async () => {
  // 停掉上个用例遗留的轮询循环，否则它会抢走下一个用例注入的消息
  const shutdown = handlers.get("session_shutdown");
  if (shutdown) await shutdown({ reason: "quit" }, mockCtx);
  rmSync(testHome, { recursive: true, force: true });
});

/** 启动监控（等价于执行 weixin_login 工具） */
async function startBot() {
  await tools.get("weixin_login").execute("call-1", {}, undefined, undefined, mockCtx);
  await flush(50);
}

// ---------------------------------------------------------------------------

describe("微信消息队列", () => {
  it("重启不重新执行已由工具发送最终结果的请求", async () => {
    const { saveInbox } = await import("../src/inbox-store.ts");
    saveInbox("acct@test", { cursor: "cursor", pending: [{ reqId: "req-old", text: "执行操作", accountId: "acct@test", userId: "userA", state: "sent", replied: false, repliedByTool: true, createdAt: Date.now(), attempts: 0 }] });
    await startBot();
    await flush();
    expect(sentToAI).toHaveLength(0);
  });

  it("回复完成后停止正在输入状态", async () => {
    await startBot();
    injectedMsgs.push(makeWeixinMessage("userA", "你好", "context"));
    await flush();
    expect(sentMessages).toHaveLength(1);
    expect(typingStatuses).toEqual([1, 2]);
  });

  it("发送失败后重试完整结果，不静默丢失", async () => {
    sendFailures = 1;
    await startBot();
    injectedMsgs.push(makeWeixinMessage("userA", "你好"));
    await flush(900);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].text).toContain("你好");
  });

  it("多次发送失败后保留结果并可通过请求 ID 重试", async () => {
    sendFailures = 3;
    await startBot();
    injectedMsgs.push(makeWeixinMessage("userA", "你好"));
    await flush(1500);
    expect(sentMessages).toHaveLength(0);
    const status = await tools.get("weixin_status").execute("status", {}, undefined, undefined, mockCtx);
    const id = status.content[0].text.match(/发送失败待重试: (pi-weixin-[^\s,]+)/)?.[1];
    expect(id).toBeTruthy();
    const result = await tools.get("weixin_retry_reply").execute("retry", { reqId: id }, undefined, undefined, mockCtx);
    expect(result.isError).toBe(false);
    expect(sentMessages[0].text).toContain("你好");
  });

  it("单条消息能到达 AI 并回复给发送者", async () => {
    await startBot();

    injectedMsgs.push(makeWeixinMessage("userA", "你好"));
    await flush();

    expect(sentToAI).toHaveLength(1);
    expect(sentToAI[0]).toContain("你好");

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].to).toBe("userA");
    expect(sentMessages[0].text).toContain("你好");
  });

  it("agent 忙碌期间到达的第 2 条消息不会被卡住（回归测试）", async () => {
    respondMode = "manual";
    await startBot();

    // 第 1 条消息：agent 开始处理但不结束
    injectedMsgs.push(makeWeixinMessage("userA", "第一条"));
    await flush();
    expect(sentToAI).toHaveLength(1);

    // 第 2 条消息在 agent 忙碌时到达
    injectedMsgs.push(makeWeixinMessage("userB", "第二条"));
    await flush();
    // 此刻还没轮到第 2 条（agent 还在忙）
    expect(sentToAI).toHaveLength(1);

    // agent 完成第 1 条 → 第 2 条必须自动继续
    await pendingRuns[0]();
    await flush();
    expect(sentToAI).toHaveLength(2);
    expect(sentToAI[1]).toContain("第二条");

    // 第 2 条也要能拿到回复
    await pendingRuns[1]();
    await flush();
    expect(sentMessages).toHaveLength(2);
  });

  it("多条消息分别回复给各自的用户（回归测试：回复串号）", async () => {
    respondMode = "manual";
    await startBot();

    injectedMsgs.push(makeWeixinMessage("userA", "问题A"));
    await flush();
    injectedMsgs.push(makeWeixinMessage("userB", "问题B"));
    await flush();

    await pendingRuns[0]();
    await flush();
    await pendingRuns[1]();
    await flush();

    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0].to).toBe("userA");
    expect(sentMessages[0].text).toContain("问题A");
    expect(sentMessages[1].to).toBe("userB");
    expect(sentMessages[1].text).toContain("问题B");
  });

  it("同一次 agent run 里包含两个用户时分别回复", async () => {
    respondMode = "silent";
    await startBot();

    injectedMsgs.push(makeWeixinMessage("userA", "问题A"));
    await flush();
    injectedMsgs.push(makeWeixinMessage("userB", "问题B"));
    await flush();

    // 放行第 1 条 run（不产生回复）→ 第 2 条被发送到 AI
    await pendingRuns[0]();
    await flush();
    expect(sentToAI).toHaveLength(2);

    // 模拟 steer：两条 user 消息合入同一个 run，各有一个 assistant 回复
    const handler = handlers.get("agent_end")!;
    await handler(
      {
        messages: [
          buildUserMessage(sentToAI[0]),
          buildAssistantMessage("回答A"),
          buildUserMessage(sentToAI[1]),
          buildAssistantMessage("回答B"),
        ],
      },
      mockCtx,
    );

    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0].to).toBe("userA");
    expect(sentMessages[0].text).toContain("回答A");
    expect(sentMessages[1].to).toBe("userB");
    expect(sentMessages[1].text).toContain("回答B");
  });

  it("AI 报错后重试，重试成功的回复仍能送达", async () => {
    respondMode = "silent";
    await startBot();

    injectedMsgs.push(makeWeixinMessage("userA", "问题"));
    await flush();

    const handler = handlers.get("agent_end")!;
    // 第一次：模型报错，没有文本
    await handler(
      {
        messages: [
          buildUserMessage(sentToAI[0]),
          { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "boom" },
        ],
      },
      mockCtx,
    );
    expect(sentMessages).toHaveLength(0);

    // 重试：续跑的 messages 里没有 user 消息
    await handler({ messages: [buildAssistantMessage("重试后的答案")] }, mockCtx);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].to).toBe("userA");
    expect(sentMessages[0].text).toContain("重试后的答案");
  });
});

describe("weixin_send 工具", () => {
  it("工具发送最终结果后不再转发确认语", async () => {
    respondMode = "silent";
    await startBot();
    injectedMsgs.push(makeWeixinMessage("userA", "你好"));
    await flush();
    await tools.get("weixin_send").execute("call", { text: "收到" }, undefined, undefined, mockCtx);
    await emitAgentEnd([buildUserMessage(sentToAI[0]), buildAssistantMessage("已回复")]);
    expect(sentMessages.map(m => m.text)).toEqual(["收到"]);
  });

  it("工具发送中间消息后仍发送完整最终结果", async () => {
    respondMode = "silent";
    await startBot();
    injectedMsgs.push(makeWeixinMessage("userA", "你好"));
    await flush();
    await tools.get("weixin_send").execute("call", { text: "处理中", final: false }, undefined, undefined, mockCtx);
    await emitAgentEnd([buildUserMessage(sentToAI[0]), buildAssistantMessage("完整结果")]);
    expect(sentMessages.map(m => m.text)).toEqual(["处理中", "完整结果"]);
  });

  it("未指定 to 时发给当前正在处理的用户", async () => {
    respondMode = "silent";
    await startBot();

    injectedMsgs.push(makeWeixinMessage("userA", "你好"));
    await flush();

    const result = await tools.get("weixin_send").execute(
      "call-2",
      { text: "手动消息" },
      undefined,
      undefined,
      mockCtx,
    );

    expect(result.isError).toBeFalsy();
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].to).toBe("userA");
    expect(sentMessages[0].text).toContain("手动消息");
  });

  it("指定 to 时发给指定用户", async () => {
    await startBot();

    const result = await tools.get("weixin_send").execute(
      "call-3",
      { text: "手动消息", to: "userX" },
      undefined,
      undefined,
      mockCtx,
    );

    expect(result.isError).toBeFalsy();
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].to).toBe("userX");
  });
});
