import type { Session, ToolManifest } from '@shanhai/contracts';
import { asProjectKeyId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { PromptBuilder } from './prompt-builder.ts';

function buildSession(): Session {
  return {
    id: asSessionId('s_test'),
    title: 't',
    workspaceRoot: '/tmp/ws',
    profileId: 'p1',
    // [PROGRESS §84] / ADR-0066 — 测试 fixture 占位；真值由 deriveProjectKeyId 提供
    projectKey: asProjectKeyId('p1'),
    activeSkill: null,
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
    // §Cache Prefix 改造 P0-1：session_stable 上移、memory 下移到稳定段末尾
    // §Cache Prefix 改造 P0-2/P0-4b：Stage 从 stable 移入 dynamic
    expect(out.sections.length).toBe(8);
    expect(out.sections[0]?.name).toBe('system.core');
    expect(out.sections[1]?.name).toBe('system.capabilities');
    expect(out.sections[2]?.name).toBe('system.project');
    expect(out.sections[3]?.name).toBe('system.session_stable');
    expect(out.sections[4]?.name).toBe('system.memory');
    expect(out.sections[5]?.name).toBe('tools[]');
    expect(out.sections[6]?.name).toBe('history');
    expect(out.sections[7]?.name).toBe('system.session_dynamic');
  });

  it('§19 M4-10：classifier hit → activeSkill 自动注入到 system.session 段', () => {
    const skill = {
      name: 'code-review',
      displayName: 'Code Review',
      description: 'Review code',
      instructions: '# How to review\n1. Read\n2. Critique',
      triggers: ['review', 'code review'],
    };
    const classifier = {
      matchTrigger(_q: string, _t?: number) {
        return [{ name: 'code-review', score: 0.7 }];
      },
      activate(_n: string): typeof skill | null {
        return skill;
      },
    };
    const b = new PromptBuilder();
    const out = b.build({
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [
        {
          role: 'user' as const,
          parts: [{ type: 'text', text: 'please review this code' }],
          createdAt: '2026-09-23T10:00:00.000Z',
        },
      ],
      currentTurn: {
        role: 'user' as const,
        parts: [{ type: 'text', text: 'please review this code' }],
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      stage: 'explore' as const,
      activeSkill: null,
      skillClassifier: classifier,
      loopGuardNudges: [],
      workspaceRoot: '/tmp/ws',
      platform: 'linux' as const,
      shellType: 'bash',
      profileId: 'p1',
      yoloActive: false,
      budgetRemaining: 100_000,
    });
    const sessionSection = out.sections.find((s) => s.name === 'system.session_dynamic');
    expect(sessionSection?.text).toContain('# 激活 Skill: code-review');
    expect(sessionSection?.text).toContain('1. Read');
  });

  it('§19 M4-10：classifier 未命中 → activeSkill 仍为 null（session 段不出现激活 skill 块）', () => {
    const classifier = {
      matchTrigger(_q: string, _t?: number) {
        return [];
      },
      activate(_n: string) {
        return null as never;
      },
    };
    const b = new PromptBuilder();
    const out = b.build({
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [
        {
          role: 'user' as const,
          parts: [{ type: 'text', text: 'unrelated' }],
          createdAt: '2026-09-23T10:00:00.000Z',
        },
      ],
      currentTurn: {
        role: 'user' as const,
        parts: [{ type: 'text', text: 'unrelated' }],
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      stage: 'explore' as const,
      activeSkill: null,
      skillClassifier: classifier,
      loopGuardNudges: [],
      workspaceRoot: '/tmp/ws',
      platform: 'linux' as const,
      shellType: 'bash',
      profileId: 'p1',
      yoloActive: false,
      budgetRemaining: 100_000,
    });
    const sessionSection = out.sections.find((s) => s.name === 'system.session_dynamic');
    expect(sessionSection?.text).not.toContain('# 激活 Skill:');
  });

  it('§19 M4-10：显式 activeSkill 优先于 classifier（slash /skill 路径）', () => {
    const explicitSkill = {
      name: 'explicit-skill',
      renderedBody: '# 显式激活\ncontent here',
    };
    const classifier = {
      matchTrigger() {
        return [{ name: 'other', score: 0.9 }];
      },
      activate() {
        return {
          name: 'auto-skill',
          displayName: 'Auto',
          description: 'should not be used',
          instructions: 'should not be used',
        };
      },
    };
    const b = new PromptBuilder();
    const out = b.build({
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [
        {
          role: 'user' as const,
          parts: [{ type: 'text', text: 'hi' }],
          createdAt: '2026-09-23T10:00:00.000Z',
        },
      ],
      currentTurn: {
        role: 'user' as const,
        parts: [{ type: 'text', text: 'hi' }],
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      stage: 'explore' as const,
      activeSkill: explicitSkill,
      skillClassifier: classifier,
      loopGuardNudges: [],
      workspaceRoot: '/tmp/ws',
      platform: 'linux' as const,
      shellType: 'bash',
      profileId: 'p1',
      yoloActive: false,
      budgetRemaining: 100_000,
    });
    const sessionSection = out.sections.find((s) => s.name === 'system.session_dynamic');
    expect(sessionSection?.text).toContain('# 激活 Skill: explicit-skill');
    expect(sessionSection?.text).not.toContain('auto-skill');
  });

  // §Cache Prefix 改造 §5.4：动态段（当前时间 / 预算 / workingMemory / loopGuardNudges
  //   / activeSkill）变化不应影响 cachePrefixHash —— 它们都属于 system.session_dynamic
  //   或 history，filter 已排除。
  it('cachePrefixHash 稳定：当 workingMemory 变化时不变', () => {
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
    const o2 = b.build({ ...base, workingMemory: { renderedBlock: '# 新工作记忆\n- a\n- b' } });
    expect(o1.cachePrefixHash).toBe(o2.cachePrefixHash);
  });

  // §Cache Prefix 改造 P0-5（方案③）：memory 召回列表随 reflect 写入 / 多会话并发
  //   写入而变化（updated_at DESC LIMIT 10），不得截断稳定前缀 → 移出 cachePrefixHash。
  it('cachePrefixHash 稳定：当 memories 变化时不变 (P0-5)', () => {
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
    const o2 = b.build({
      ...base,
      memories: { renderedBlock: '# 长期记忆（命中 1/1）\n- 用户偏好 pnpm over npm' },
    });
    expect(o1.cachePrefixHash).toBe(o2.cachePrefixHash);
    // memory 段本身仍要渲染（供 orchestrator 拼到尾部），内容不丢
    const memSection = o2.sections.find((s) => s.name === 'system.memory');
    expect(memSection?.text).toContain('长期记忆');
  });

  it('cachePrefixHash 稳定：当 budgetRemaining 变化时不变', () => {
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
    const o2 = b.build({ ...base, budgetRemaining: 50_000 });
    expect(o1.cachePrefixHash).toBe(o2.cachePrefixHash);
  });

  it('cachePrefixHash 稳定：当 loopGuardNudges 变化时不变', () => {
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
    const o2 = b.build({ ...base, loopGuardNudges: ['避免重复调用 read_file'] });
    expect(o1.cachePrefixHash).toBe(o2.cachePrefixHash);
  });

  it('cachePrefixHash 稳定：当 activeSkill 变化时不变', () => {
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
    const o2 = b.build({
      ...base,
      activeSkill: { name: 'code-review', renderedBody: '# 激活 Skill: code-review\nbody' },
    });
    expect(o1.cachePrefixHash).toBe(o2.cachePrefixHash);
  });

  it('cachePrefixHash 稳定：当 history 内容变化时不变', () => {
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
    const o2 = b.build({
      ...base,
      history: [
        {
          role: 'user' as const,
          parts: [{ type: 'text', text: 'first turn' }],
          createdAt: '2026-09-23T10:00:00.000Z',
        },
        {
          role: 'assistant' as const,
          parts: [{ type: 'text', text: 'first reply' }],
          createdAt: '2026-09-23T10:00:01.000Z',
        },
      ],
    });
    expect(o1.cachePrefixHash).toBe(o2.cachePrefixHash);
  });

  // §Cache Prefix 改造 §5.4 + P0-2/P0-4b：稳定段只留静态字段；
  //   动态段收拢 Stage / workingMemory（且不再含「当前时间 / 预算剩余」）。
  it('system.session_stable 只含静态字段（无 Stage / 时间 / 预算 / workingMemory）', () => {
    const b = new PromptBuilder();
    const out = b.build({
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '# 重要工作记忆\n- a\n- b' },
      history: [],
      currentTurn: {
        role: 'user' as const,
        parts: [{ type: 'text', text: 'hi' }],
        createdAt: '2026-09-23T10:00:00.000Z',
      },
      stage: 'explore' as const,
      activeSkill: null,
      loopGuardNudges: ['nudge'],
      workspaceRoot: '/tmp/ws',
      platform: 'linux' as const,
      shellType: 'bash',
      profileId: 'p1',
      yoloActive: false,
      budgetRemaining: 50_000,
    });
    const stable = out.sections.find((s) => s.name === 'system.session_stable');
    const dynamic = out.sections.find((s) => s.name === 'system.session_dynamic');
    // 稳定段：不含任何每轮波动字段
    expect(stable?.text).not.toContain('Stage');
    expect(stable?.text).not.toContain('当前时间');
    expect(stable?.text).not.toContain('预算剩余');
    expect(stable?.text).not.toContain('工作记忆');
    expect(stable?.text).not.toContain('重要工作记忆');
    // 稳定段：保留静态字段
    expect(stable?.text).toContain('工作区: /tmp/ws');
    expect(stable?.text).toContain('活跃 Profile: p1');
    // 动态段：Stage + workingMemory + loopGuard
    expect(dynamic?.text).toContain('Stage: explore');
    expect(dynamic?.text).toContain('# 工作记忆');
    expect(dynamic?.text).toContain('重要工作记忆');
    expect(dynamic?.text).toContain('LoopGuard 提示');
    // §P0-4b：动态段不再含「当前时间 / 预算剩余」
    expect(dynamic?.text).not.toContain('当前时间');
    expect(dynamic?.text).not.toContain('预算剩余');
  });

  // §Cache Prefix 改造 P0-1：system.memory 排在 session_stable 之后
  //   （memory 每轮变，必须放在稳定段最末，避免截断 session_stable）
  it('system.memory 段位于 system.session_stable 之后（P0-1）', () => {
    const b = new PromptBuilder();
    const out = b.build({
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: buildTools(),
      memories: { renderedBlock: '# 长期记忆\n- 偏好 pnpm' },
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
    const stableIdx = out.sections.findIndex((s) => s.name === 'system.session_stable');
    const memIdx = out.sections.findIndex((s) => s.name === 'system.memory');
    expect(stableIdx).toBeGreaterThanOrEqual(0);
    expect(memIdx).toBeGreaterThanOrEqual(0);
    expect(stableIdx).toBeLessThan(memIdx);
  });

  // §Cache Prefix 改造 P0-3：tools catalog 按 name 排序，输入顺序抖动不影响输出
  it('system.capabilities 渲染稳定：tools 输入顺序不影响输出（P0-3）', () => {
    const b = new PromptBuilder();
    const t1 = buildTools()[0] as ToolManifest;
    const t2 = { ...t1, name: 'write_file', description: 'Write file' } as ToolManifest;
    const base = {
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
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
    const o1 = b.build({ ...base, tools: [t2, t1] });
    const o2 = b.build({ ...base, tools: [t1, t2] });
    const cap1 = o1.sections.find((s) => s.name === 'system.capabilities')?.text;
    const cap2 = o2.sections.find((s) => s.name === 'system.capabilities')?.text;
    expect(cap1).toBe(cap2);
    // 排序后 read_file 应在 write_file 之前
    expect(cap1?.indexOf('read_file')).toBeLessThan(cap1?.indexOf('write_file') ?? -1);
  });
});
