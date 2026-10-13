/**
 * useSession — 阶段 A.5
 * 暴露：会话列表、当前 active session、busy、消息流、工具卡、发送 / 中断回调。
 * 实现：context + selector 薄壳；详见 ./selectors.ts
 */
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectSession, type UseSessionResult } from './selectors.ts';

export type { UseSessionResult };

export function useSession(): UseSessionResult {
  return selectSession(requireAppContext(useAppContext(), 'useSession'));
}
