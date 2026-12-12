/**
 * qrcode-terminal 没有自带类型声明，这里补一个最小声明。
 */
declare module "qrcode-terminal" {
  export interface QrCodeOptions {
    /** 使用半块字符压缩二维码高度 */
    small?: boolean;
    /** 反色显示 */
    inverse?: boolean;
    /** 输出类型 */
    type?: "terminal" | "utf8";
  }

  /** 渲染二维码；不传 cb 时直接打印到 stdout */
  export function generate(
    text: string,
    opts?: QrCodeOptions,
    cb?: (qr: string) => void,
  ): void;

  /** 渲染 vCard 二维码 */
  export function generateVCard(
    vcardData: string,
    opts?: QrCodeOptions,
    cb?: (qr: string) => void,
  ): void;
}
