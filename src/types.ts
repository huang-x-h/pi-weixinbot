/**
 * 微信 iLink 协议类型定义（只保留实际用到的部分）
 * 参考: https://github.com/Tencent/openclaw-weixin
 */

export interface BaseInfo {
  channel_version?: string;
}

export interface TextItem {
  text?: string;
}

export interface VoiceItem {
  /** 语音转文字结果 */
  text?: string;
  media?: CDNMedia;
}

/** CDN 媒体信息（加密下载用） */
export interface CDNMedia {
  /** 加密查询参数，拼 CDN 下载 URL 用 */
  encrypt_query_param?: string;
  /** AES-128-ECB 密钥（base64） */
  aes_key?: string;
  /** 完整下载 URL（服务端返回时优先用） */
  full_url?: string;
}

export interface ImageItem {
  media?: CDNMedia;
  /** 图片专用密钥（hex 字符串） */
  aeskey?: string;
}

export interface FileItem {
  media?: CDNMedia;
  file_name?: string;
}

export interface VideoItem {
  media?: CDNMedia;
}

export interface MessageItem {
  /** 1=文本 2=图片 3=语音 4=文件 5=视频 */
  type?: number;
  msg_id?: string;
  ref_msg?: RefMessage;
  text_item?: TextItem;
  image_item?: ImageItem;
  voice_item?: VoiceItem;
  file_item?: FileItem;
  video_item?: VideoItem;
}

export interface RefMessage {
  message_item?: MessageItem;
}

export interface WeixinMessage {
  from_user_id?: string;
  /** 1=用户 2=机器人 */
  message_type?: number;
  item_list?: MessageItem[];
  /** 回复时必须回传，否则消息发不出去 */
  context_token?: string;
}

export interface GetUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
}

export interface SendMessageReq {
  msg?: {
    to_user_id?: string;
    client_id?: string;
    message_type?: number;
    message_state?: number;
    item_list?: MessageItem[];
    context_token?: string;
  };
  base_info?: BaseInfo;
}

export interface QRCodeResponse {
  qrcode: string;
  /** 二维码指向的 HTTPS 链接（不是图片数据） */
  qrcode_img_content: string;
}

export interface QRStatusResponse {
  status: "wait" | "scaned" | "confirmed" | "expired" | "scaned_but_redirect";
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

export interface LoginResult {
  connected: boolean;
  botToken?: string;
  accountId?: string;
  baseUrl?: string;
  userId?: string;
  message: string;
}

export interface WeixinAccountData {
  token?: string;
  savedAt?: string;
  baseUrl?: string;
  userId?: string;
  name?: string;
}
