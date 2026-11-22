// ============================================================================
// host/session-context.test.ts — §browser-session（ADR-0095）会话上下文
//
//   覆盖三件事：
//     1. `_meta` → 会话 id 的解析（含各种脏输入）；
//     2. ALS 上下文的传播（嵌套 / 并发不串会话）；
//     3. 无上下文时的兜底（单会话语义，向后兼容）。
// ============================================================================

import { describe, expect, it } from 'vitest';
import {
  currentSessionKey,
  DEFAULT_SESSION_KEY,
  MCP_SESSION_META_KEY,
  runInSession,
  sessionKeyFromMeta,
} from './session-context.ts';

describe('sessionKeyFromMeta（MCP _meta → 会话 id）', () => {
  it('正常解析：_meta["shanhai/sessionId"] → 会话 id', () => {
    expect(sessionKeyFromMeta({ [MCP_SESSION_META_KEY]: 's-abc123' })).toBe('s-abc123');
  });

  it('脏输入一律返回 null（调用方据此降级到默认会话）', () => {
    expect(sessionKeyFromMeta(undefined)).toBeNull();
    expect(sessionKeyFromMeta(null)).toBeNull();
    expect(sessionKeyFromMeta('s-str')).toBeNull();
    expect(sessionKeyFromMeta({})).toBeNull();
    expect(sessionKeyFromMeta({ [MCP_SESSION_META_KEY]: '' })).toBeNull();
    expect(sessionKeyFromMeta({ [MCP_SESSION_META_KEY]: '   ' })).toBeNull();
    expect(sessionKeyFromMeta({ [MCP_SESSION_META_KEY]: 42 })).toBeNull();
  });

  it('键名与 contracts 的常量一致（跨包契约 —— 两处必须同名）', () => {
    expect(MCP_SESSION_META_KEY).toBe('shanhai/sessionId');
  });
});

describe('runInSession / currentSessionKey（ALS 会话上下文）', () => {
  it('无上下文时落到默认会话（单会话语义，向后兼容）', () => {
    expect(currentSessionKey()).toBe(DEFAULT_SESSION_KEY);
  });

  it('上下文内读到当前会话 id', () => {
    runInSession('s-a', () => {
      expect(currentSessionKey()).toBe('s-a');
    });
    // 退出上下文后恢复默认
    expect(currentSessionKey()).toBe(DEFAULT_SESSION_KEY);
  });

  it('嵌套上下文：内层覆盖外层，退出后恢复外层', () => {
    runInSession('s-outer', () => {
      expect(currentSessionKey()).toBe('s-outer');
      runInSession('s-inner', () => {
        expect(currentSessionKey()).toBe('s-inner');
      });
      expect(currentSessionKey()).toBe('s-outer');
    });
  });

  it('并发不串会话：两个异步上下文各自看到自己的会话 id', async () => {
    const seen: string[] = [];
    const task = (key: string, delayMs: number): Promise<void> =>
      runInSession(key, async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        seen.push(currentSessionKey());
      });
    await Promise.all([task('s-slow', 20), task('s-fast', 1)]);
    expect(seen.sort()).toEqual(['s-fast', 's-slow']);
  });
});
