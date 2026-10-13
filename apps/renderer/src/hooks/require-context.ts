/**
 * 共享工具：把 nullable AppContext 解包为 AppProps，缺 Provider 时抛错。
 * SPEC §0.1 硬规则 9：loud-fail 而非静默回退。
 */
import type { AppProps } from '../main.tsx';

export function requireAppContext(ctx: AppProps | null, hookName: string): AppProps {
  if (!ctx) {
    throw new Error(`${hookName} must be used within <AppProvider>`);
  }
  return ctx;
}
