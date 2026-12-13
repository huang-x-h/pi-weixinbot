/**
 * Session 排他锁：同一时间只有一个 pi session 可以连接微信，防止消息重复处理。
 *
 * 锁有效性 = 持有进程仍存活 && 心跳未超时。进程崩溃后其他 session 可自动抢占。
 */

import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getStateDir } from "./weixin-auth.ts";

const LOCK_HEARTBEAT_INTERVAL_MS = 10_000;
const LOCK_TIMEOUT_MS = 30_000;

interface LockData {
  pid: number;
  sessionId: string;
  timestamp: number;
  lastHeartbeat: number;
  accountId?: string;
}

const lockPath = () => join(getStateDir(), "session.lock");

let heartbeatTimer: NodeJS.Timeout | null = null;
let currentSessionId: string | null = null;

async function readLockFile(): Promise<LockData | null> {
  try {
    return JSON.parse(await readFile(lockPath(), "utf-8")) as LockData;
  } catch {
    return null;
  }
}

const writeLockFile = (data: LockData) => writeFile(lockPath(), JSON.stringify(data, null, 2), "utf-8");

async function removeLockFile(): Promise<void> {
  try {
    await unlink(lockPath());
  } catch {
    // 已被其他进程删除
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0); // 只探测，不发信号
    return true;
  } catch {
    return false;
  }
}

const isAlive = (lock: LockData) =>
  isProcessRunning(lock.pid) && Date.now() - lock.lastHeartbeat < LOCK_TIMEOUT_MS;

/**
 * 注册进程退出时的锁清理。
 *
 * 只监听 exit，且只注册一次：
 * - 不监听 SIGINT/SIGTERM：那是 pi 自己要处理的，扩展劫持信号后直接 exit
 *   会绕过 pi 的 session 落盘与 session_shutdown
 * - exit 回调里只能做同步操作，所以用 unlinkSync
 */
let exitCleanupRegistered = false;
function registerExitCleanup(sessionId: string) {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    try {
      const lock = JSON.parse(readFileSync(lockPath(), "utf-8")) as LockData;
      if (lock.sessionId === sessionId) unlinkSync(lockPath());
    } catch {
      // 锁文件不存在或无法读取
    }
  });
}

function startHeartbeat(sessionId: string, accountId?: string): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(async () => {
    try {
      const lock = await readLockFile();
      if (lock?.sessionId === sessionId) {
        lock.lastHeartbeat = Date.now();
        if (accountId) lock.accountId = accountId;
        await writeLockFile(lock);
      }
    } catch (err) {
      console.error(`[weixinbot-lock] 心跳更新失败:`, err);
    }
  }, LOCK_HEARTBEAT_INTERVAL_MS);
  registerExitCleanup(sessionId);
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/** 原子获取锁；失效锁需人工确认后释放，避免并发抢占时删除新锁。 */
export async function acquireLock(
  sessionId: string,
  accountId?: string,
): Promise<{ success: boolean; message: string; existingSession?: LockData }> {
  const now = Date.now();
  await mkdir(getStateDir(), { recursive: true });
  const data: LockData = { pid: process.pid, sessionId, timestamp: now, lastHeartbeat: now, accountId };
  try {
    await writeFile(lockPath(), JSON.stringify(data, null, 2), { encoding: "utf-8", flag: "wx" });
  } catch (err: any) {
    if (err?.code !== "EEXIST") throw err;
    const existing = await readLockFile();
    if (existing?.sessionId === sessionId && existing.pid === process.pid && currentSessionId === sessionId) {
      await writeLockFile(data);
    } else {
      return {
        success: false,
        message: existing && isAlive(existing)
          ? `微信已被其他 session 占用 (PID: ${existing.pid}, Session: ${existing.sessionId.slice(0, 8)}...)`
          : "微信锁可能已失效或正在创建；请确认其他连接已停止后手动释放",
        existingSession: existing ?? undefined,
      };
    }
  }
  currentSessionId = sessionId;
  startHeartbeat(sessionId, accountId);

  return { success: true, message: "成功获取锁" };
}

/** 释放锁（仅当锁属于自己时） */
export async function releaseLock(sessionId?: string): Promise<void> {
  stopHeartbeat();
  const existing = await readLockFile();
  if (existing && (existing.sessionId === sessionId || existing.sessionId === currentSessionId)) {
    await removeLockFile();
    console.log(`[weixinbot-lock] 锁已释放 (Session: ${existing.sessionId.slice(0, 8)}...)`);
  }
  currentSessionId = null;
}

export async function checkLockStatus(): Promise<{
  locked: boolean;
  ownedByMe: boolean;
  session?: LockData;
}> {
  const lock = await readLockFile();
  if (!lock) return { locked: false, ownedByMe: false };
  return { locked: isAlive(lock), ownedByMe: lock.sessionId === currentSessionId, session: lock };
}

/** 强制释放锁（会中断其他 session 的连接，谨慎使用） */
export async function forceReleaseLock(): Promise<boolean> {
  try {
    await unlink(lockPath());
    stopHeartbeat();
    currentSessionId = null;
    return true;
  } catch {
    return false;
  }
}
