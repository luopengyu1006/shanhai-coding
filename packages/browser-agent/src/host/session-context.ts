// ============================================================================
// host/session-context.ts — §browser-session（ADR-0095）会话上下文
//
//   职责：把「当前工具调用属于哪个会话」从 MCP 层带进 browser host 的内部方法。
//
//   为什么用 AsyncLocalStorage 而不是给 19 个工具方法逐个加 sessionKey 参数：
//     - 改动面小一个数量级（host 内部有 36 处 this.page 引用、20+ 个 public 方法）；
//     - 异步安全：ALS 随 async 上下文传播，不会串会话（同一 tick 内两个会话
//       并发调用各自看到自己的 store）；
//     - 不污染工具入参 schema：模型看不见 sessionId（ADR-0093 严格 schema 纪律）。
//
//   缺省行为：没有 ALS 上下文时（CLI 直调 host、单元测试）落到 DEFAULT_SESSION_KEY，
//   保持单会话语义与既有行为完全一致（向后兼容）。
// ============================================================================

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * §browser-session（ADR-0095）：MCP 请求 `_meta` 里的会话 id 键名。
 *   调用方（plugins 的 McpBridge）注入；browser host 侧读取。
 *   刻意**不进工具入参 schema**：模型看不见它，也就无法伪造别人的会话 id。
 */
export const MCP_SESSION_META_KEY = 'shanhai/sessionId';

/**
 * 无会话上下文时的兜底键（CLI 直调 / 单元测试 / 老装配）。
 *   单会话语义 —— 与本次改造前的行为完全一致。
 */
export const DEFAULT_SESSION_KEY = '__default__';

/** 会话上下文存储（ALS）。 */
const sessionStorage = new AsyncLocalStorage<string>();

/**
 * 在指定会话上下文里执行 fn。
 *   MCP handler 用它包住真正的 host 调用。
 */
export function runInSession<T>(sessionKey: string, fn: () => T): T {
  return sessionStorage.run(sessionKey, fn);
}

/**
 * 取当前会话键；不在会话上下文里时返回 DEFAULT_SESSION_KEY。
 */
export function currentSessionKey(): string {
  return sessionStorage.getStore() ?? DEFAULT_SESSION_KEY;
}

/**
 * 从 MCP 请求 `_meta` 里解析会话 id。
 *
 *   解析不出来（老客户端 / 直接手调）时返回 null —— 调用方决定是否降级。
 *   注意：**不**接受空串与纯空白（视为未提供）。
 */
export function sessionKeyFromMeta(meta: unknown): string | null {
  if (meta === null || typeof meta !== 'object') return null;
  const raw = (meta as Record<string, unknown>)[MCP_SESSION_META_KEY];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}
