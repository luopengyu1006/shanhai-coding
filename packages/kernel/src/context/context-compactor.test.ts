import type { LlmMessage } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  compactContext,
  countLlmMessagesTokens,
  findCompactionRange,
  historyBudgetFor,
} from './context-compactor.ts';

function user(content: string): LlmMessage {
  return { role: 'user', content };
}

function assistant(content: string): LlmMessage {
  return { role: 'assistant', content };
}

function turn(i: number, chars = 400): LlmMessage[] {
  return [user(`任务 ${i} ${'u'.repeat(chars)}`), assistant(`完成 ${i} ${'a'.repeat(chars)}`)];
}

function bigToolResult(id: string, chars = 6000): LlmMessage[] {
  return [
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: id as never, name: 'run_command', args: { cmd: 'ls' } }],
    },
    { role: 'tool', content: 'X'.repeat(chars), toolCallId: id as never, name: 'run_command' },
  ];
}

describe('compactContext', () => {
  it('returns null when history is within budget', async () => {
    const messages = [user('hi'), assistant('hello')];
    const result = await compactContext({
      messages,
      windowTokens: 120_000,
      fixedTokens: 20_000,
      keepRecentTurns: 4,
    });
    expect(result).toBeNull();
  });

  it('externalizes large old tool results first (level 1)', async () => {
    // §M5-13.3：估算器改成「CJK/ASCII 分算」后，ASCII 密度从 3.5 提到 2.5
    //   chars/token —— 同样大小的工具结果估算值更高。这组数据的取值让
    //   「外部化后仍高于 level-1 目标」成立，即只外置、不触发摘要/丢弃。
    const messages: LlmMessage[] = [user('目标')];
    for (let i = 0; i < 4; i += 1) messages.push(...bigToolResult(`call_${i}`, 4300));
    messages.push(...turn(1, 100));

    const result = await compactContext({
      messages,
      windowTokens: 2000,
      fixedTokens: 0,
      keepRecentTurns: 2,
      sessionId: 's1' as never,
      runId: 'r1' as never,
      hooks: {
        externalize: async () => ({
          artifactId: 'a1',
          summary: 'large output',
          bytes: 6000,
        }),
      },
    });
    expect(result).not.toBeNull();
    expect(result?.level).toBe(1);
    expect(result?.externalized).toBe(3);
    expect(result?.messages.some((m) => String(m.content).includes('[artifact a1]'))).toBe(true);
    expect(result!.toTokens).toBeLessThan(result!.fromTokens);
  });

  it('summarizes old turns and keeps the goal + recent turns (level 2)', async () => {
    const messages: LlmMessage[] = [user('原始任务目标')];
    for (let i = 0; i < 12; i += 1) messages.push(...turn(i, 300));

    const result = await compactContext({
      messages,
      windowTokens: 4000,
      fixedTokens: 0,
      keepRecentTurns: 2,
      hooks: { summarize: async () => ({ summary: 'SUMMARY_MARK 完成若干步骤' }) },
    });
    expect(result).not.toBeNull();
    expect(result?.level).toBe(2);
    expect(result?.messages[0]?.content).toBe('原始任务目标');
    expect(
      result?.messages.some(
        (m) => m.role === 'system' && String(m.content).includes('SUMMARY_MARK'),
      ),
    ).toBe(true);
    expect(result!.toTokens).toBeLessThan(result!.fromTokens);
  });

  // §7.3：摘要 hook 产出的不可遗忘事实必须透传到结果，供 orchestrator 回填工作记忆
  it('passes preservedFacts from the summarize hook into the result', async () => {
    const messages: LlmMessage[] = [user('目标')];
    for (let i = 0; i < 12; i += 1) messages.push(...turn(i, 300));

    const result = await compactContext({
      messages,
      windowTokens: 4000,
      fixedTokens: 0,
      keepRecentTurns: 2,
      hooks: {
        summarize: async () => ({
          summary: 'S',
          preservedFacts: [{ kind: 'decision', text: 'use pnpm', refs: [] }],
        }),
      },
    });
    expect(result).not.toBeNull();
    expect(result?.preservedFacts).toEqual([{ kind: 'decision', text: 'use pnpm', refs: [] }]);
  });

  it('falls back to deterministic summary without an LLM hook', async () => {
    const messages: LlmMessage[] = [user('目标 A')];
    for (let i = 0; i < 10; i += 1) messages.push(...turn(i, 400));
    const result = await compactContext({
      messages,
      windowTokens: 3000,
      fixedTokens: 0,
      keepRecentTurns: 2,
    });
    expect(result).not.toBeNull();
    expect(result?.summary).toContain('[L1 上下文摘要]');
    expect(result?.summary).toContain('任务目标');
    // hook 缺失时事实为空数组（orchestrator 据此跳过回填）
    expect(result?.preservedFacts).toEqual([]);
  });

  it('hard-drops middle turns without leaving orphan tool messages (level 3)', async () => {
    const messages: LlmMessage[] = [user('目标')];
    for (let i = 0; i < 6; i += 1) messages.push(...bigToolResult(`c_${i}`, 3000));
    for (let i = 0; i < 4; i += 1) messages.push(...turn(i, 1200));

    const result = await compactContext({
      messages,
      windowTokens: 3000,
      fixedTokens: 0,
      keepRecentTurns: 2,
      hooks: { summarize: async () => ({ summary: 'S' }) },
    });
    expect(result).not.toBeNull();
    expect(result?.level).toBe(3);
    const kept = result!.messages;
    expect(kept[0]?.role).toBe('user');
    expect(kept[1]?.role).not.toBe('tool');
  });

  it('never splits a tool call from its result', () => {
    const messages: LlmMessage[] = [
      user('goal'),
      ...bigToolResult('a'),
      ...bigToolResult('b'),
      ...turn(1, 50),
      ...turn(2, 50),
    ];
    const range = findCompactionRange(messages, 1);
    expect(range).not.toBeNull();
    expect(messages[range!.end]?.role).not.toBe('tool');
  });

  it('counts tool call arguments and clamps history budget for tiny windows', () => {
    const withArgs: LlmMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'x' as never, name: 'grep', args: { pattern: 'y'.repeat(1000) } }],
    };
    expect(countLlmMessagesTokens([withArgs])).toBeGreaterThan(200);
    expect(historyBudgetFor({ windowTokens: 200, fixedTokens: 50 })).toBe(100);
  });
});
