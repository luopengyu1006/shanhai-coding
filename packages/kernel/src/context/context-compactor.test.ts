import type { LlmMessage } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildFileLedger,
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

describe('§文件账本', () => {
  it('读条目带 artifact；写后标记过期；无 artifact 时明确需重读', () => {
    const messages: LlmMessage[] = [
      user('目标'),
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'read_file', args: { path: '/a.ts' } }],
      },
      {
        role: 'tool',
        name: 'read_file',
        toolCallId: 'c1',
        content: '[artifact a111] /a.ts 摘要',
      },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c2', name: 'read_file', args: { path: '/b.ts' } }],
      },
      { role: 'tool', name: 'read_file', toolCallId: 'c2', content: 'short' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c3', name: 'edit_file', args: { path: '/a.ts' } }],
      },
      { role: 'tool', name: 'edit_file', toolCallId: 'c3', content: 'ok' },
    ] as never;

    const ledger = buildFileLedger(messages);
    expect(ledger).toContain('/a.ts');
    expect(ledger).toContain('快照已过期');
    expect(ledger).toContain('/b.ts');
    expect(ledger).toContain('需重新读取');
    // 已修改的文件不得再声称有可用 artifact
    expect(ledger).not.toContain('[artifact a111]');
  });
});

describe('§2A compaction hardening', () => {
  it('L3 hardDrop 保留落在中段的 user 消息', async () => {
    // 构造：大量工具结果（会被 L2 摘要掉）+ 中段两条 user 约束 + 尾部若干轮。
    //   中段 user 在 L3 的「头 + 尾」策略里原本会被删掉。
    const messages: LlmMessage[] = [user('原始目标')];
    for (let i = 0; i < 10; i += 1) messages.push(...bigToolResult(`call_${i}`, 6000));
    messages.push(user('中途约束 A'));
    messages.push(assistant('收到 A'));
    messages.push(user('中途约束 B'));
    messages.push(assistant('收到 B'));
    for (let i = 0; i < 4; i += 1) messages.push(...turn(i, 400));

    const result = await compactContext({
      messages,
      windowTokens: 3000,
      fixedTokens: 0,
      keepRecentTurns: 2,
      // 返回超大摘要，迫使流程从 L2 落到 L3 hardDrop
      hooks: { summarize: async () => ({ summary: 'Y'.repeat(200_000) }) },
    });
    expect(result?.level).toBe(3);
    const userTexts = (result?.messages ?? [])
      .filter((m) => m.role === 'user')
      .map((m) => String(m.content ?? ''));
    expect(userTexts).toContain('原始目标');
    expect(userTexts).toContain('中途约束 A');
    expect(userTexts).toContain('中途约束 B');
  });

  it('增量摘要：已有摘要作为 previousSummary 传入，且不会被再次摘要', async () => {
    const messages: LlmMessage[] = [
      user('目标'),
      { role: 'system', content: '[L1 上下文摘要]\n旧摘要内容' },
    ];
    for (let i = 0; i < 8; i += 1) messages.push(...turn(i, 400));

    // exactOptionalPropertyTypes：可选属性不能显式赋 undefined，这里用「必选 + undefined 联合」
    const captured: { previousSummary: string | undefined; messages: LlmMessage[] } = {
      previousSummary: undefined,
      messages: [],
    };
    const result = await compactContext({
      messages,
      windowTokens: 3000,
      fixedTokens: 0,
      keepRecentTurns: 2,
      hooks: {
        summarize: async (input) => {
          captured.previousSummary = input.previousSummary;
          captured.messages = input.messages;
          return { summary: '新摘要' };
        },
      },
    });
    expect(result).not.toBeNull();
    expect(captured.previousSummary).toBe('旧摘要内容');
    expect(
      captured.messages.some((m) => String(m.content ?? '').startsWith('[L1 上下文摘要]')),
    ).toBe(false);
  });

  it('迟滞：刚压过且未严重超预算时跳过；对照组正常压缩', async () => {
    const budget = historyBudgetFor({ windowTokens: 3000, fixedTokens: 0 });
    // 构造「刚好超过预算、但未到 1.15 倍紧急阈值」的日志 —— 这正是迟滞生效的区间。
    const messages: LlmMessage[] = [user('目标')];
    let i = 0;
    while (countLlmMessagesTokens(messages) <= budget + 20) {
      messages.push(...turn(i, 40));
      i += 1;
    }

    const skipped = await compactContext({
      messages,
      windowTokens: 3000,
      fixedTokens: 0,
      keepRecentTurns: 2,
      compactionStreak: 1,
      turnsSinceCompaction: 1,
    });
    expect(skipped).toBeNull();

    const control = await compactContext({
      messages,
      windowTokens: 3000,
      fixedTokens: 0,
      keepRecentTurns: 2,
    });
    expect(control).not.toBeNull();
  });
});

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
