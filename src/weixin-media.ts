/**
 * 微信 CDN 媒体下载与解密
 *
 * 参考官方实现：@tencent-weixin/openclaw-weixin
 *   src/cdn/aes-ecb.js, src/cdn/pic-decrypt.js, src/cdn/cdn-url.js
 *   src/media/media-download.js, src/media/silk-transcode.js
 *
 * 流程：媒体 item → 解析 AES 密钥 → 拼 CDN 下载 URL → 下载 → AES-128-ECB 解密 → 落盘
 */

import { createDecipheriv, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MessageItem } from "./types.ts";
import { getStateDir } from "./weixin-auth.ts";

/** 微信 CDN 根地址 */
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
/** 单个媒体文件大小上限 */
const MAX_BYTES = 100 * 1024 * 1024;

/** 消息项类型 */
const ITEM_TEXT = 1;
const ITEM_IMAGE = 2;
const ITEM_VOICE = 3;
const ITEM_FILE = 4;
const ITEM_VIDEO = 5;

/** AES-128-ECB 解密 */
function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * 解析 aes_key。
 * 官方注释：线上存在两种编码
 *   - base64(16 字节原始 key)        → 图片
 *   - base64(32 个 hex 字符的字符串) → 文件/语音/视频
 */
function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error(`aes_key 格式非法：base64 解码后 ${decoded.length} 字节`);
}

/** 拼 CDN 下载 URL */
const buildDownloadUrl = (encryptQueryParam: string, cdnBaseUrl: string) =>
  `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;

/**
 * 解密已下载的 CDN 数据（导出以便自检做往返验证）。
 *
 * @param ciphertext CDN 原始密文
 * @param aesKeyBase64 AES 密钥（base64，支持两种编码，见 parseAesKey）
 */
export function decryptMediaBuffer(ciphertext: Buffer, aesKeyBase64: string): Buffer {
  return decryptAesEcb(ciphertext, parseAesKey(aesKeyBase64));
}

/** 下载并解密 CDN 媒体 */
async function downloadAndDecrypt(params: {
  encryptQueryParam?: string;
  aesKeyBase64: string;
  fullUrl?: string;
  label: string;
}): Promise<Buffer> {
  const key = parseAesKey(params.aesKeyBase64);
  const url = params.fullUrl || buildDownloadUrl(params.encryptQueryParam ?? "", CDN_BASE_URL);

  const res = await fetch(url);
  if (!res.ok) throw new Error(`${params.label} 下载失败: HTTP ${res.status}`);

  const raw = Buffer.from(await res.arrayBuffer());
  if (raw.length > MAX_BYTES) throw new Error(`${params.label} 超过大小上限`);

  return decryptAesEcb(raw, key);
}

/** PCM (s16le) 包成 WAV 容器 */
function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const buf = Buffer.allocUnsafe(44 + pcm.length);
  let o = 0;
  buf.write("RIFF", o); o += 4;
  buf.writeUInt32LE(36 + pcm.length, o); o += 4;
  buf.write("WAVE", o); o += 4;
  buf.write("fmt ", o); o += 4;
  buf.writeUInt32LE(16, o); o += 4;   // fmt chunk size
  buf.writeUInt16LE(1, o); o += 2;    // PCM
  buf.writeUInt16LE(1, o); o += 2;    // mono
  buf.writeUInt32LE(sampleRate, o); o += 4;
  buf.writeUInt32LE(sampleRate * 2, o); o += 4; // byte rate
  buf.writeUInt16LE(2, o); o += 2;    // block align
  buf.writeUInt16LE(16, o); o += 4;   // bits per sample
  buf.write("data", o); o += 4;
  buf.writeUInt32LE(pcm.length, o); o += 4;
  pcm.copy(buf, o);
  return buf;
}

/**
 * SILK → WAV。
 * silk-wasm 是可选依赖（官方也是动态 import），拿不到时返回 null，
 * 调用方回退到保存原始 .silk。
 */
async function silkToWav(silk: Buffer): Promise<Buffer | null> {
  try {
    const { decode } = await import("silk-wasm");
    const result = await decode(silk, 24000);
    return pcmToWav(Buffer.from(result.data), 24000);
  } catch {
    return null; // silk-wasm 不可用
  }
}

/** 按文件名猜 MIME */
function mimeOf(name: string): string {
  const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
  const map: Record<string, string> = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
    ".webp": "image/webp", ".bmp": "image/bmp",
    ".mp4": "video/mp4", ".mov": "video/quicktime", ".3gp": "video/3gpp",
    ".mp3": "audio/mpeg", ".amr": "audio/amr", ".wav": "audio/wav", ".silk": "audio/silk",
    ".pdf": "application/pdf", ".txt": "text/plain", ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".zip": "application/zip", ".json": "application/json",
  };
  return map[ext] ?? "application/octet-stream";
}

export interface DownloadedMedia {
  /** 落盘路径 */
  path: string;
  /** MIME 类型 */
  mime: string;
  /** 媒体种类 */
  kind: "image" | "voice" | "file" | "video";
  /** 原始文件名（如果有） */
  fileName?: string;
}

const mediaDir = () => join(getStateDir(), "media");

/**
 * 下载并解密单个媒体 item。
 * 不支持或失败时返回 null（不影响消息处理）。
 */
export async function downloadMediaFromItem(item: MessageItem): Promise<DownloadedMedia | null> {
  const kind =
    item.type === ITEM_IMAGE ? "image"
    : item.type === ITEM_VOICE ? "voice"
    : item.type === ITEM_FILE ? "file"
    : item.type === ITEM_VIDEO ? "video"
    : null;
  if (!kind) return null;

  const media =
    kind === "image" ? item.image_item?.media
    : kind === "voice" ? item.voice_item?.media
    : kind === "file" ? item.file_item?.media
    : item.video_item?.media;
  if (!media?.encrypt_query_param && !media?.full_url) return null;

  // 图片的 aeskey 是 hex 字符串，文件的 aes_key 是 base64
  const aesKeyBase64 =
    kind === "image" && item.image_item?.aeskey
      ? Buffer.from(item.image_item.aeskey, "hex").toString("base64")
      : media.aes_key;
  if (!aesKeyBase64) return null;

  try {
    const buf = await downloadAndDecrypt({
      encryptQueryParam: media.encrypt_query_param,
      aesKeyBase64,
      fullUrl: media.full_url,
      label: kind,
    });

    await mkdir(mediaDir(), { recursive: true });

    if (kind === "voice") {
      const wav = await silkToWav(buf);
      const name = `voice_${randomUUID()}.${wav ? "wav" : "silk"}`;
      const path = join(mediaDir(), name);
      await writeFile(path, wav ?? buf);
      return { path, mime: wav ? "audio/wav" : "audio/silk", kind };
    }

    const fileName = kind === "file" ? item.file_item?.file_name : undefined;
    const safeName = fileName?.split(/[\\/]/).pop()?.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "").slice(-120) || kind;
    const name = `${randomUUID()}_${safeName}`;
    const path = join(mediaDir(), name);
    await writeFile(path, buf, { flag: "wx" });
    return { path, mime: mimeOf(name), kind, fileName: safeName };
  } catch (err) {
    console.error(`[weixinbot] ${kind} 下载/解密失败:`, err);
    return null;
  }
}

/** 下载消息里的所有媒体，返回描述文本（供塞进给 AI 的消息） */
export async function downloadMediaFromItems(items: MessageItem[] | undefined): Promise<string> {
  if (!items?.length) return "";

  const notes: string[] = [];
  for (const item of items) {
    if (item.type === ITEM_TEXT) continue;
    const media = await downloadMediaFromItem(item);
    if (!media) {
      notes.push(`[${mediaKindLabel(item.type)}消息未能下载]`);
      continue;
    }
    notes.push(`[${mediaKindLabel(item.type)}消息] 已保存: ${media.path} (${media.mime})`);
  }
  return notes.join("\n");
}

function mediaKindLabel(type?: number): string {
  switch (type) {
    case ITEM_IMAGE: return "图片";
    case ITEM_VOICE: return "语音";
    case ITEM_FILE: return "文件";
    case ITEM_VIDEO: return "视频";
    default: return "媒体";
  }
}
