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
    // §19 M5+ / v1.92+ Models-rescue：activeModelId 占位 null
    activeModelId: null,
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

  it('有 mcp__browser__ 工具 → capabilities 注入「浏览器任务优先用浏览器工具」指引（2026-11-18）', () => {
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
    const without = b.build(base).sections.find((s) => s.name === 'system.capabilities');
    expect(without?.text ?? '').not.toContain('mcp__browser__');

    const browserTools = [
      ...buildTools(),
      {
        ...buildTools()[0]!,
        name: 'mcp__browser__browser_navigate',
        description: '导航到 URL',
        permission: 'write' as const,
      },
    ];
    const withBrowser = b
      .build({ ...base, tools: browserTools })
      .sections.find((s) => s.name === 'system.capabilities');
    expect(withBrowser?.text ?? '').toContain('一律使用 `mcp__browser__*` 工具');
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
    // ADR-0085 / P2-2：增加 system.workflow 段（按 stage 注入工作流模板）= 9
    expect(out.sections.length).toBe(9);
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

  // 反 ADR-0085 / P1-2：catalog 回退到单行格式（防止 cache 前缀膨胀 + 注意力偏锚到工具列表）
  //   此前 5 行展开（whenToUse / whenNotToUse / conflictsWith）导致：
  //     1) system.capabilities 从 249 字节膨胀到 727 字节 → cache 前缀 hash 漂移
  //     2) 每轮 LLM 注意力被锚定在工具列表 → 用户描述被忽略 → 乱调工具
  it('catalog 单行格式：不含 whenToUse/whenNotToUse/conflictsWith（反 P1-2）', () => {
    const b = new PromptBuilder();
    const tool: ToolManifest = {
      name: 'search_replace',
      version: '1.0.0',
      title: 'Search Replace',
      description: 'replace a string',
      whenToUse: 'replace known text in a file',
      whenNotToUse: 'whole-file rewrite',
      conflictsWith: ['write_file', 'apply_patch'],
      inputSchema: { type: 'object' },
      permission: 'write',
      cost: { tier: 'low' },
      stages: ['implement'],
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
    } as unknown as ToolManifest;
    const base = {
      session: buildSession(),
      now: '2026-09-23T10:00:00.000Z',
      tools: [tool],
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
    const out = b.build(base);
    const cap = out.sections.find((s) => s.name === 'system.capabilities')?.text ?? '';
    // 单行格式：name [perm] — description
    expect(cap).toContain('- `search_replace` [write] — replace a string');
    // 5 行展开标记不能出现
    expect(cap).not.toContain('✓ when:');
    expect(cap).not.toContain('✗ not:');
    expect(cap).not.toContain('⚠ conflicts:');
    expect(cap).not.toContain('## `search_replace`');
  });

  // ADR-0085 / P1-1：selectionGuide 注入到 system.tool_selection_guide 段
  it('injects selectionGuide as system.tool_selection_guide section (P1-1)', () => {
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
    const out = b.build({
      ...base,
      selectionGuide: 'Tool Selection Guide:\n- read_file: when=read content; not=bulk',
    });
    const sel = out.sections.find((s) => s.name === 'system.tool_selection_guide');
    expect(sel).toBeDefined();
    expect(sel?.text).toContain('Tool Selection Guide:');
    expect(sel?.text).toContain('read_file');
  });

  it('omits tool_selection_guide section when selectionGuide is empty', () => {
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
    const out = b.build({ ...base, selectionGuide: '' });
    const sel = out.sections.find((s) => s.name === 'system.tool_selection_guide');
    expect(sel).toBeUndefined();
  });

  // ADR-0085 / P1-1 + P2-2：cache prefix 不受 selectionGuide / workflow 段影响
  it('cachePrefixHash stable when only selectionGuide or workflow changes', () => {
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
    const h0 = b.build({ ...base, selectionGuide: '' }).cachePrefixHash;
    // selectionGuide 变化 → cache prefix 不变
    const h1 = b.build({
      ...base,
      selectionGuide: 'Tool Selection Guide:\n- read_file: when=read',
    }).cachePrefixHash;
    expect(h1).toBe(h0);

    // stage 变化（implictly workflow 变化）→ cache prefix 不变
    const h2 = b.build({ ...base, stage: 'verify' }).cachePrefixHash;
    expect(h2).toBe(h0);
  });

  // DeepSeek Harness 式 Skills：只注入轻量目录，正文由 skill 工具按需加载
  it('injects <available_skills> catalog and keeps instructions out of prompt', () => {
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
    const out = b.build({
      ...base,
      skillCatalog: [
        {
          name: 'pdf-processing',
          displayName: 'PDF Processing',
          description: '处理 PDF 拆分 / 合并',
        },
      ],
    });
    const section = out.sections.find((s) => s.name === 'system.skills');
    expect(section).toBeDefined();
    expect(section?.text).toContain('<available_skills>');
    expect(section?.text).toContain('<name>pdf-processing</name>');
    expect(section?.text).toContain('处理 PDF 拆分 / 合并');
    expect(section?.text).not.toContain('完整正文不应出现');
  });

  it('omits system.skills when catalog is empty', () => {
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
    const out = b.build({ ...base, skillCatalog: [] });
    expect(out.sections.find((s) => s.name === 'system.skills')).toBeUndefined();
  });
});

// ADR-0085 / P1-3：compactToolSchemas 单元测试
describe('compactToolSchemas', () => {
  it('truncates top-level description to maxDescChars', async () => {
    const { compactToolSchemas } = await import('./prompt-builder.ts');
    const out = compactToolSchemas(
      [
        {
          name: 't1',
          description: 'a'.repeat(200),
          parameters: { type: 'object' },
        },
      ],
      80,
    );
    const desc = out[0]?.description ?? '';
    expect(desc.length).toBeLessThanOrEqual(80);
    expect(desc.endsWith('...')).toBe(true);
  });

  it('walks nested properties and items and truncates field descriptions', async () => {
    const { compactToolSchemas } = await import('./prompt-builder.ts');
    const out = compactToolSchemas(
      [
        {
          name: 't1',
          description: 'tool',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'p'.repeat(200) },
              list: {
                type: 'array',
                items: { type: 'string', description: 'i'.repeat(200) },
              },
            },
          },
        },
      ],
      80,
      40,
    );
    const params = (out[0]?.parameters ?? {}) as Record<string, unknown>;
    const props = (params['properties'] ?? {}) as Record<string, Record<string, unknown>>;
    const pathDesc = (props['path']?.['description'] ?? '') as string;
    expect(pathDesc.length).toBeLessThanOrEqual(40);
    expect(pathDesc.endsWith('...')).toBe(true);
    const list = props['list'] as Record<string, unknown>;
    const items = list['items'] as Record<string, unknown>;
    const itemDesc = items['description'] as string;
    expect(itemDesc.length).toBeLessThanOrEqual(40);
  });

  it('does not mutate the input schema', async () => {
    const { compactToolSchemas } = await import('./prompt-builder.ts');
    const original = {
      name: 't1',
      description: 'a'.repeat(200),
      parameters: {
        type: 'object',
        properties: { path: { description: 'p'.repeat(200) } },
      },
    };
    compactToolSchemas([original], 80, 40);
    expect(original.description.length).toBe(200);
    const origParams = original.parameters as Record<string, unknown>;
    const origProps = origParams['properties'] as Record<string, unknown>;
    const origPath = origProps['path'] as Record<string, unknown>;
    const origDesc = origPath['description'] as string;
    expect(origDesc.length).toBe(200);
  });
});

// ADR-0085 / P1-2：truncateText 边界
describe('truncateText', () => {
  it('returns original text when within limit', async () => {
    const { truncateText } = await import('./prompt-builder.ts');
    expect(truncateText('hello', 10)).toBe('hello');
  });

  it('truncates with ellipsis when over limit', async () => {
    const { truncateText } = await import('./prompt-builder.ts');
    const out = truncateText('hello world this is a long text', 10);
    expect(out.length).toBeLessThanOrEqual(10);
    expect(out.endsWith('...')).toBe(true);
  });
});
