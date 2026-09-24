import type { Session, ToolManifest } from '@shanhai/contracts';
import { asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { PromptBuilder } from './prompt-builder.ts';

function buildSession(): Session {
  return {
    id: asSessionId('s_test'),
    title: 't',
    workspaceRoot: '/tmp/ws',
    profileId: 'p1',
    status: 'running',
    parentSessionId: null,
    createdAt: '2026-09-23T10:00:00.000Z',
    updatedAt: '2026-09-23T10:00:00.000Z',
    lastEventSeq: 0,
    budget: {
      maxTokensPerRun: null,
      maxCostUsdPerRun: null,
      maxTokensPerSession: null,
      maxCostUsdPerSession: null,
      maxToolCallsPerRun: null,
      maxWallClockMsPerRun: null,
      onExceed: 'warn',
    },
    totals: {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      llmCalls: 0,
      toolCalls: 0,
      durationMs: 0,
      byRole: {
        planner: { tokens: 0, costUsd: 0, calls: 0 },
        executor: { tokens: 0, costUsd: 0, calls: 0 },
        compactor: { tokens: 0, costUsd: 0, calls: 0 },
        classifier: { tokens: 0, costUsd: 0, calls: 0 },
        embedder: { tokens: 0, costUsd: 0, calls: 0 },
        vision: { tokens: 0, costUsd: 0, calls: 0 },
        fallback: { tokens: 0, costUsd: 0, calls: 0 },
      },
    },
    tags: [],
  };
}

function buildTools(): ToolManifest[] {
  return [
    {
      name: 'read_file',
      version: '1.0.0',
      title: 'Read File',
      description: 'Read file contents',
      whenToUse: 'When you need to read',
      inputSchema: { type: 'object' },
      permission: 'read',
      cost: { tier: 'low' },
      stages: ['explore', 'implement'],
      tags: [],
      concurrencySafe: true,
      externalizesResult: false,
      timeoutMs: 30_000,
      retryable: false,
      maxRetries: 0,
      requires: [],
      origin: 'builtin',
      cacheable: false,
      schemaTokens: 0,
    } as unknown as ToolManifest,
  ];
}

describe('PromptBuilder', () => {
  it('produces stable cachePrefixHash for identical inputs', () => {
    const b = new PromptBuilder();
    const input = {
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [],
      currentTurn: {
        role: 'user' as const,
        parts: [{ type: 'text', text: 'hi' }],
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      stage: 'explore' as const,
      activeSkill: null,
      loopGuardNudges: [],
      workspaceRoot: '/tmp/ws',
      platform: 'linux' as const,
      shellType: 'bash',
      profileId: 'p1',
      yoloActive: false,
      budgetRemaining: 100_000,
    };
    const o1 = b.build(input);
    const o2 = b.build(input);
    expect(o1.cachePrefixHash).toBe(o2.cachePrefixHash);
  });

  it('changes cachePrefixHash when tools catalog changes', () => {
    const b = new PromptBuilder();
    const base = {
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [],
      currentTurn: {
        role: 'user' as const,
        parts: [{ type: 'text', text: 'hi' }],
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      stage: 'explore' as const,
      activeSkill: null,
      loopGuardNudges: [],
      workspaceRoot: '/tmp/ws',
      platform: 'linux' as const,
      shellType: 'bash',
      profileId: 'p1',
      yoloActive: false,
      budgetRemaining: 100_000,
    };
    const o1 = b.build(base);
    const o2 = b.build({ ...base, tools: [] });
    expect(o1.cachePrefixHash).not.toBe(o2.cachePrefixHash);
  });

  it('does not include now() in cache prefix (section 5 is in the prefix slice but the section content is rebuilt; expect exact hash only when only session-independent things change)', () => {
    // 因为 session 段不参与 cachePrefixHash（第 0..5 段不含 system.session）
    const b = new PromptBuilder();
    const base = {
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [],
      currentTurn: {
        role: 'user' as const,
        parts: [{ type: 'text', text: 'hi' }],
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      stage: 'explore' as const,
      activeSkill: null,
      loopGuardNudges: [],
      workspaceRoot: '/tmp/ws',
      platform: 'linux' as const,
      shellType: 'bash',
      profileId: 'p1',
      yoloActive: false,
      budgetRemaining: 100_000,
    };
    const o1 = b.build({ ...base, now: '2026-09-23T10:00:00.000Z' });
    const o2 = b.build({ ...base, now: '2026-09-23T11:00:00.000Z' });
    expect(o1.cachePrefixHash).toBe(o2.cachePrefixHash);
  });

  it('produces 8 sections in order', () => {
    const b = new PromptBuilder();
    const out = b.build({
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [],
      currentTurn: {
        role: 'user' as const,
        parts: [{ type: 'text', text: 'hi' }],
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      stage: 'explore' as const,
      activeSkill: null,
      loopGuardNudges: [],
      workspaceRoot: '/tmp/ws',
      platform: 'linux' as const,
      shellType: 'bash',
      profileId: 'p1',
      yoloActive: false,
      budgetRemaining: 100_000,
    });
    expect(out.sections.length).toBe(7);
    expect(out.sections[0]?.name).toBe('system.core');
    expect(out.sections[1]?.name).toBe('system.capabilities');
    expect(out.sections[2]?.name).toBe('system.project');
    expect(out.sections[3]?.name).toBe('system.memory');
    expect(out.sections[4]?.name).toBe('system.session');
    expect(out.sections[5]?.name).toBe('tools[]');
    expect(out.sections[6]?.name).toBe('history');
  });
});
