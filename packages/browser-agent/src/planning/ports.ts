import type { BrowserPage, TargetSpec } from '../cdp/page.ts';

/**
 * 凭证注入端口。实现方（Vault）必须：
 *  - 用独立 CDP 连接；
 *  - 从页面读取 origin 并与 expectedOrigin 比对；
 *  - 只返回成功/失败，不把明文交给调用方。
 */
export interface SecretFillPort {
  fillSecret(
    page: BrowserPage,
    target: TargetSpec,
    secretRef: string,
    expectedOrigin: string,
  ): Promise<void>;
}
