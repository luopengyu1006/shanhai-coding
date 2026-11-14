/**
 * Cache Prefix Baseline —— 量化 cache 前缀的"指纹"
 *
 * 目标：把 cache 前缀的字节级内容固化进 inline snapshot。
 *   任何 prompt-builder.ts / shell-tools.ts / manifest.ts 的改动
 *   让这里 hash 漂移 → CI 自动捕获，迫使改动者确认"是接受还是回退"。
 *
 * 与 prompt-builder.test.ts 中现有 unit test 的区别：
 *   - 现有测试只断言「同输入 → 同 hash」「X 字段不变 → hash 不变」
 *   - 本测试断言「这个具体输入的 hash 必须等于某个具体值」
 *     （即"指纹"测试，对 prompt 文本最严苛的不变量）
 *
 * 使用方式：
 *   - 改 cache 前缀相关文件前跑一次：pnpm --filter @shanhai/kernel test cache-baseline
 *   - 红了 = 你的改动动了 cache 前缀，要么接受（更新 snapshot）要么回退
 *   - hash 漂移前后对比输出，可定位哪个 section 变了
 */

import type { Session, ToolManifest } from '@shanhai/contracts';
import { asProjectKeyId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { PromptBuilder } from './prompt-builder.ts';

/**
 * 模拟真实场景的工具清单（5 个常用工具 + 各自有 whenToUse / whenNotToUse /
 *   conflictsWith，匹配当前 manifest.ts 的字段集合）。
 * 用一组现实工具而不是 1 个，能更真实地反映 system.capabilities 段尺寸。
 */
function buildRealisticTools(): ToolManifest[] {
  const base = {
    version: '1.0.0',
    inputSchema: { type: 'object' },
    cost: { tier: 'low' as const },
    tags: [],
    concurrencySafe: true,
    externalizesResult: false,
    timeoutMs: 30_000,
    retryable: false,
    maxRetries: 0,
    requires: [],
    origin: 'builtin' as const,
    cacheable: false,
    schemaTokens: 0,
  };
  return [
    {
      ...base,
      name: 'read_file',
      title: 'Read File',
      description: 'Read file contents',
      whenToUse: 'When you need to read a file',
      whenNotToUse: 'For grep search',
      conflictsWith: [],
      permission: 'read',
      stages: ['explore', 'implement'],
    },
    {
      ...base,
      name: 'write_file',
      title: 'Write File',
      description: 'Write file contents',
      whenToUse: 'When you create or replace a file',
      whenNotToUse: 'For partial edits',
      conflictsWith: ['search_replace', 'apply_patch'],
      permission: 'write',
      stages: ['implement'],
    },
    {
      ...base,
      name: 'search_replace',
      title: 'Search Replace',
      description: 'Replace a string in a file',
      whenToUse: 'When you need to replace known text',
      whenNotToUse: 'Whole-file rewrite',
      conflictsWith: ['write_file', 'apply_patch'],
      permission: 'write',
      stages: ['implement'],
    },
    {
      ...base,
      name: 'run_command',
      title: 'Run Command',
      description: 'Run a shell command',
      whenToUse: 'Run tests and linters',
      whenNotToUse: 'Long interactive sessions',
      conflictsWith: [],
      permission: 'execute',
      stages: ['implement', 'verify'],
    },
    {
      ...base,
      name: 'finish_run',
      title: 'Finish Run',
      description: 'Finish a run with summary',
      whenToUse: 'When task is done',
      whenNotToUse: 'Mid-task',
      conflictsWith: [],
      permission: 'read',
      stages: ['cleanup'],
    },
  ] as unknown as ToolManifest[];
}

function buildRealisticSession(): Session {
  return {
    id: asSessionId('s_baseline'),
    title: 'cache baseline fixture',
    workspaceRoot: '/workspace/proj',
    profileId: 'baseline',
    // §19 M5+ / v1.92+ Models-rescue：activeModelId 占位 null（v1.74 占位 null 同样模式）
    activeModelId: null,
    projectKey: asProjectKeyId('baseline'),
    activeSkill: null,
    status: 'running',
    parentSessionId: null,
    createdAt: '2026-10-17T10:00:00.000Z',
    updatedAt: '2026-10-17T10:00:00.000Z',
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

/** 固定输入：5 工具 + 2 轮 history + 1 条 memory + 1 段 working memory */
function buildRealisticInput() {
  return {
    session: buildRealisticSession(),
    now: '2026-10-17T10:00:00.000Z' as const,
    tools: buildRealisticTools(),
    memories: { renderedBlock: '# 长期记忆\n- 偏好 pnpm' },
    projectKnowledge: { renderedBlock: '# 项目知识\n- 单一仓库' },
    workingMemory: { renderedBlock: '# 工作记忆\n- 已读过 README.md' },
    history: [
      {
        role: 'user' as const,
        parts: [{ type: 'text', text: '请帮我看看 src/foo.ts 有没有问题' }],
        createdAt: '2026-10-17T10:00:01.000Z',
      },
      {
        role: 'assistant' as const,
        parts: [{ type: 'text', text: '好的，让我先 read_file 看一下。' }],
        createdAt: '2026-10-17T10:00:02.000Z',
      },
    ],
    currentTurn: {
      role: 'user' as const,
      parts: [{ type: 'text', text: '改完后跑一下测试' }],
      createdAt: '2026-10-17T10:00:03.000Z',
    },
    stage: 'implement' as const,
    activeSkill: null,
    loopGuardNudges: [],
    workspaceRoot: '/workspace/proj',
    platform: 'linux' as const,
    shellType: 'bash',
    profileId: 'baseline',
    yoloActive: false,
    budgetRemaining: 100_000,
  };
}

describe('Cache Prefix Baseline', () => {
  it('cache prefix fingerprint 锁住当前稳定前缀（whole-profile snapshot）', () => {
    const b = new PromptBuilder();
    const out = b.build(buildRealisticInput());

    // profile = 整个 cache 前缀的指纹 + 每个 section 的字节/字符数
    //   漂移时这个 snapshot 会"红了"，从 diff 一眼看出哪个 section 变了
    const profile = {
      cachePrefixHash: out.cachePrefixHash,
      totalTokens: out.totalTokens,
      prefixSections: out.sections
        .filter((s) =>
          [
            'system.core',
            'system.capabilities',
            'system.project',
            'system.session_stable',
            'tools[]',
          ].includes(s.name),
        )
        .map((s) => ({ name: s.name, hash: s.hash, bytes: s.text.length })),
    };

    // 任何 prompt-builder / shell-tools / manifest 改动让这里漂移
    // → snapshot 失败 → CI 拦截
    // 下次"修不好"时看到这个 diff 一眼定位
    //
    // 🟢 BASELINE @ d6f05f9 (v1.87) — 此 snapshot 是稳定基线，任何使它漂移
    //    的改动必须 explicit 解释接受（更新 snapshot）或者回退。
    // 📌 本次漂移原因：system.core 模板重写 —— 行为准则改为「指令优先级 + 工作准则」
    //    结构化表述，并去掉内联的版本行（版本号由 SYSTEM_CORE_VERSION 常量单独管理）。
    //    字节数 454 → 671，system.core 与整条 cachePrefixHash 的 hash 随之变化。
    expect(profile).toMatchInlineSnapshot(`
      {
        "cachePrefixHash": "b2aad54893cff9a808de25b97963c8e6ebf0ec4ba8204f6bd703efb0acb92982",
        "prefixSections": [
          {
            "bytes": 872,
            "hash": "87615355911f911049be4c44e8ad388e2d9e8fbce93c3ffb7991c8e9c80b744a",
            "name": "system.core",
          },
          {
            "bytes": 308,
            "hash": "497baa2cbdd91cf1bb21ac363ede8a87441dee9905b86c166586604e9331f75c",
            "name": "system.capabilities",
          },
          {
            "bytes": 13,
            "hash": "1dc694df096be6ffce5a5e2ad93244b37568da728d0d573cb1b0c8414342c175",
            "name": "system.project",
          },
          {
            "bytes": 87,
            "hash": "d232f85791603ba59862c9186866799e796217188a36aabae902d0a16956d6d0",
            "name": "system.session_stable",
          },
          {
            "bytes": 460,
            "hash": "2d761a7543144941d7d3658c35e797edb2360dcad170f7fe89df22769e2399ff",
            "name": "tools[]",
          },
        ],
        "totalTokens": 695,
      }
    `);
  });

  it('同输入 → cache prefix 确定性（无抖动）', () => {
    const b = new PromptBuilder();
    const input = buildRealisticInput();
    const h1 = b.build(input).cachePrefixHash;
    const h2 = b.build(input).cachePrefixHash;
    expect(h1).toBe(h2);
  });

  // P2：Stable Memory Pack 是唯一进入 cache 前缀的记忆段。
  //   断言三件事：进前缀、同内容稳定、内容变化才改变 prefix hash。
  it('memory_pack 进入缓存前缀；同内容稳定、内容变化才漂移', () => {
    const b = new PromptBuilder();
    const base = buildRealisticInput();
    const pack = {
      renderedBlock:
        '<memory_pack>\n<!-- memory-pack v1 hash=abcdef12 -->\n<!-- 永久保留 -->\n- [pinned/偏好] 用 pnpm\n</memory_pack>',
    };
    const withPack = { ...base, memoryPack: pack };

    const out = b.build(withPack);
    expect(out.sections.some((s) => s.name === 'system.memory_pack')).toBe(true);
    expect(out.sections.find((s) => s.name === 'system.memory_pack')?.text).toBe(
      pack.renderedBlock,
    );

    const h1 = out.cachePrefixHash;
    const h2 = b.build({
      ...base,
      memoryPack: { renderedBlock: pack.renderedBlock },
    }).cachePrefixHash;
    expect(h2).toBe(h1);

    const changed = b.build({
      ...base,
      memoryPack: { renderedBlock: pack.renderedBlock.replace('pnpm', 'yarn') },
    });
    expect(changed.cachePrefixHash).not.toBe(h1);
  });
});
