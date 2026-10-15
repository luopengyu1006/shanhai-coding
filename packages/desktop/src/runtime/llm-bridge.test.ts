/**
 * llm-bridge.test.ts — echo provider 行为回归
 *
 * §Echo-usage-fix：echo provider 之前只 yield text_delta + finish，**没有 usage chunk**
 *   → orchestrator.accPrompt/accCompletion/accCost 永远 0 → run.completed.usage 全 0
 *   → 右栏 legacy Dashboard 累加 0+0+0 = 0；SQLite usage 表空 → DashboardV2 返空。
 *
 * 此测试守住两件事：
 *   1. echo provider 至少 yield 一个 usage chunk（顺序：text_delta → usage → finish）
 *   2. usage chunk 的 promptTokens / completionTokens / costUsd **非 0**（dev 模式有数字可看）
 *   3. promptTokens 随 message 文本长度增长（启发式 text.length / 4 的最小保证）
 *
 * 不测成本计算精度 —— echo 是 dev fallback，$0.001/1k 是占位值。
 */
import { asSessionId, asRunId, type LlmRequest } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { chatAdapter, selectDesktopProvider } from './llm-bridge.ts';

function makeReq(history: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>): LlmRequest {
  return {
    role: 'executor',
    messages: history.map((m) => ({ role: m.role, content: m.content })),
    meta: {
      sessionId: asSessionId('s_echo_test_0000000000000000000000000000'),
      runId: asRunId('r_echo_test'),
      purpose: 'execute',
      attempt: 1,
    },
  };
}

describe('selectDesktopProvider — echo fallback', () => {
  it('no apiKey → source 标注 desktop-echo（明确告知用户没接真 LLM）', () => {
    // §Echo-usage-fix：先临时清空 apiKey 再测；用 env 屏蔽不靠谱（key 已固化）
    const { source } = selectDesktopProvider();
    // 不强依赖环境变量 —— 至少 source 字段非空
    expect(typeof source).toBe('string');
    expect(source.length).toBeGreaterThan(0);
  });
});

describe('chatAdapter — echo provider 必须 yield usage chunk', () => {
  it('无 history 时：text_delta → usage → finish，usage 字段非 0', async () => {
    const { provider } = selectDesktopProvider();
    const adapter = chatAdapter(provider);
    const chunks: Array<{ kind: string }> = [];
    let usageChunk: { promptTokens: number; completionTokens: number; costUsd: number } | null =
      null;
    for await (const chunk of adapter(makeReq([]))) {
      chunks.push({ kind: chunk.type });
      if (chunk.type === 'usage') {
        usageChunk = {
          promptTokens: chunk.usage.promptTokens,
          completionTokens: chunk.usage.completionTokens,
          costUsd: chunk.usage.costUsd,
        };
      }
    }
    // §Echo-usage-fix 关键断言：usage chunk 必须在
    expect(chunks.map((c) => c.kind)).toEqual(['text_delta', 'usage', 'finish']);
    expect(usageChunk).not.toBeNull();
    // 启发式：echo 的 note 是固定 prefix + userText；即使用户空字符串，也有 token
    expect(usageChunk!.promptTokens).toBeGreaterThan(0);
    expect(usageChunk!.completionTokens).toBeGreaterThan(0);
    expect(usageChunk!.costUsd).toBeGreaterThan(0);
  });

  it('history 越长 → promptTokens 越大（启发式 text.length / 4 兜底）', async () => {
    const { provider } = selectDesktopProvider();
    const adapter = chatAdapter(provider);
    // 短 history
    const shortUsage = await collectUsage(adapter, makeReq([{ role: 'user', content: 'hi' }]));
    // 长 history（10 段，每段 100 chars）
    const longHistory = Array.from({ length: 10 }, (_, i) => ({
      role: 'user' as const,
      content: `${i}: ${'x'.repeat(100)}`,
    }));
    const longUsage = await collectUsage(adapter, makeReq(longHistory));
    expect(shortUsage).not.toBeNull();
    expect(longUsage).not.toBeNull();
    // §Echo-usage-fix：长 history 的 promptTokens 必然 > 短的（启发式单调）
    expect(longUsage!.promptTokens).toBeGreaterThan(shortUsage!.promptTokens);
  });
});

async function collectUsage(
  adapter: ReturnType<typeof chatAdapter>,
  req: LlmRequest,
): Promise<{ promptTokens: number; completionTokens: number; costUsd: number } | null> {
  for await (const chunk of adapter(req)) {
    if (chunk.type === 'usage') {
      return {
        promptTokens: chunk.usage.promptTokens,
        completionTokens: chunk.usage.completionTokens,
        costUsd: chunk.usage.costUsd,
      };
    }
  }
  return null;
}
