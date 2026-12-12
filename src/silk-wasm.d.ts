/**
 * silk-wasm 是可选依赖（官方 SDK 同样是动态 import）。
 * 未安装时语音会回退保存为原始 .silk 文件。
 */
declare module "silk-wasm" {
  export interface SilkDecodeResult {
    /** 解码后的 PCM（s16le） */
    data: Uint8Array;
    /** 时长（毫秒） */
    duration: number;
  }
  export function decode(data: Uint8Array, sampleRate: number): Promise<SilkDecodeResult>;
}
