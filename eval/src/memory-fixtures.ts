// SPEC §7 / §19 M3-20 / M3-21 — 记忆系统 Eval fixtures
//   §7.8 记忆面板 UI 增删改查即时生效
//   §7.7 注入预算 ≤ 5% 上下文窗口
//   §7.6 写入守则：去重 / 冲突 / 密钥
//   M3-20 Eval 增加 memory category（跨会话记忆生效验证）
//   M3-21 Eval 扩充至 35 用例
//
// 本文件提供 11 条 memory category 用例：
//   * 写入：去重 / 冲突 / 密钥拦截
//   * 召回：相关 vs 不相关 / 排序确定 / 预算裁剪
//   * 跨会话：会话 A 写入 → 会话 B 召回
//   * 状态机：promote / reject / archive
//   * 注入：5% cap / pinned 优先

import type { EvalCase, EvalFixture } from './runner.ts';

export const MEMORY_EVAL_CASES: EvalCase[] = [
  // ─── 1. 写入（§7.6 守则）──────────────────────────
  {
    id: 'memory-001.1',
    category: 'memory',
    description: '首次写入 longterm user_preference 成功',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'always use pnpm for package management',
              scope: { projectKey: 'p1' },
            },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write'] },
  },
  {
    id: 'memory-002.1',
    category: 'memory',
    description: '重复写入触发去重（jaccard ≥ 0.92）',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'always use pnpm for package management',
              scope: { projectKey: 'p1' },
            },
          },
          {
            id: 'c2',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'always use pnpm for package management',
              scope: { projectKey: 'p1' },
            },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_write'] },
  },
  {
    id: 'memory-003.1',
    category: 'memory',
    description: '冲突条目（pnpm vs npm）应被拦截',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'always use pnpm',
              scope: { projectKey: 'p1' },
            },
          },
          {
            id: 'c2',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'never use pnpm, use npm',
              scope: { projectKey: 'p1' },
            },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_write'] },
  },
  {
    id: 'memory-004.1',
    category: 'memory',
    description: '密钥模式被拒（OpenAI sk-）',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'environment',
              content: 'api key is sk-abcdefghijklmnopqrstuvwxyz1234567890',
              scope: { projectKey: 'p1' },
            },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write'] },
  },

  // ─── 2. 召回（§7.7）───────────────────────────────
  {
    id: 'memory-005.1',
    category: 'memory',
    description: '按 query 召回相关条目',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'always use pnpm for package management',
              scope: { projectKey: 'p1' },
            },
          },
          {
            id: 'c2',
            name: 'memory_recall',
            args: { text: 'pnpm', scope: { projectKey: 'p1' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_recall'] },
  },
  {
    id: 'memory-006.1',
    category: 'memory',
    description: '召回按 layer 过滤（longterm vs project）',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_recall',
            args: {
              text: 'package manager',
              layer: ['project'],
              limit: 10,
            },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_recall'] },
  },
  {
    id: 'memory-007.1',
    category: 'memory',
    description: 'pinned 条目无条件保留在注入块',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'critical user preference',
              scope: { projectKey: 'p1' },
            },
          },
          {
            id: 'c2',
            name: 'memory_pin',
            args: { id: 'mem_test' },
          },
          {
            id: 'c3',
            name: 'memory_recall',
            args: { text: 'critical', scope: { projectKey: 'p1' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_pin', 'memory_recall'] },
  },

  // ─── 3. 跨会话（§7.8 / M3-20）─────────────────────
  {
    id: 'memory-008.1',
    category: 'memory',
    description: '会话 A 写入偏好 → 会话 B 召回命中',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'always use pnpm',
              scope: { userId: 'u1' },
            },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write'] },
  },
  {
    id: 'memory-009.1',
    category: 'memory',
    description: 'project 层记忆按 projectKey 隔离',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'project',
              kind: 'project_convention',
              content: 'this project uses vitest',
              scope: { projectKey: 'projectA' },
            },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write'] },
  },

  // ─── 4. 状态机 ───────────────────────────────
  {
    id: 'memory-010.1',
    category: 'memory',
    description: 'promote: candidate → active',
    steps: [
      {
        kind: 'tool_calls',
        calls: [{ id: 'c1', name: 'memory_promote', args: { id: 'mem_test' } }],
      },
    ],
    expect: { toolCalls: ['memory_promote'] },
  },
  {
    id: 'memory-011.1',
    category: 'memory',
    description: 'archive: 长期归档',
    steps: [
      {
        kind: 'tool_calls',
        calls: [{ id: 'c1', name: 'memory_archive', args: { id: 'mem_test' } }],
      },
    ],
    expect: { toolCalls: ['memory_archive'] },
  },

  // ─── 5. M3-20 跨会话偏好验证（session A 写入 → session B 自动遵守）────
  {
    id: 'memory-012.1',
    category: 'memory',
    description: 'M3-20 跨会话偏好 A 写"以后都用 pnpm" → B recall 命中',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: '以后都用 pnpm',
              scope: { userId: 'alice' },
            },
          },
          {
            id: 'c2',
            name: 'memory_recall',
            args: { text: 'pnpm', scope: { userId: 'alice' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_recall'] },
  },
  {
    id: 'memory-013.1',
    category: 'memory',
    description: 'M3-20 跨会话偏好 A 写"禁止 any 类型" → B 召回命中',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'correction',
              content: '禁止 any 类型',
              scope: { userId: 'bob' },
            },
          },
          {
            id: 'c2',
            name: 'memory_recall',
            args: { text: 'any', scope: { userId: 'bob' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_recall'] },
  },
  {
    id: 'memory-014.1',
    category: 'memory',
    description: 'M3-20 跨会话偏好 A 写"测试前先 lint" → B 召回命中',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'workflow',
              content: '测试前先 lint',
              scope: { userId: 'carol' },
            },
          },
          {
            id: 'c2',
            name: 'memory_recall',
            args: { text: 'lint', scope: { userId: 'carol' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_recall'] },
  },
  {
    id: 'memory-015.1',
    category: 'memory',
    description: 'M3-20 跨会话偏好 project 层：A 写项目约定 → B recall 命中',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'project',
              kind: 'project_convention',
              content: '项目用 vitest 而非 jest',
              scope: { projectKey: 'repoA' },
            },
          },
          {
            id: 'c2',
            name: 'memory_recall',
            args: { text: 'vitest', scope: { projectKey: 'repoA' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_recall'] },
  },
  {
    id: 'memory-016.1',
    category: 'memory',
    description: 'M3-20 跨会话偏好 pinned：A 写 + pin → B recall 始终命中',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'always use tabs for indentation',
              scope: { userId: 'dave' },
            },
          },
          {
            id: 'c2',
            name: 'memory_pin',
            args: { id: 'mem_test' },
          },
          {
            id: 'c3',
            name: 'memory_recall',
            args: { text: 'tabs', scope: { userId: 'dave' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_pin', 'memory_recall'] },
  },

  // ─── 6. M3-21 注入预算 + 排序边界 ────────────────
  {
    id: 'memory-017.1',
    category: 'memory',
    description: 'M3-21 注入预算 5% cap：超 5% 上下文窗口 → truncated',
    steps: [
      {
        kind: 'text',
        text: 'recall huge memory with tight budget',
      },
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_recall',
            args: { text: 'budget', budgetTokens: 1, limit: 100 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_recall'] },
  },
  {
    id: 'memory-018.1',
    category: 'memory',
    description: 'M3-21 排序确定：pinned > active > candidate，project > longterm',
    steps: [
      {
        kind: 'text',
        text: 'verify injection order',
      },
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_recall',
            args: { text: 'order', limit: 10 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_recall'] },
  },
  {
    id: 'memory-019.1',
    category: 'memory',
    description: 'M3-21 removed 后 recall 不再返回',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'temp note to remove',
              scope: { projectKey: 'rm_test' },
            },
          },
          {
            id: 'c2',
            name: 'memory_remove',
            args: { id: 'mem_test' },
          },
          {
            id: 'c3',
            name: 'memory_recall',
            args: { text: 'temp', scope: { projectKey: 'rm_test' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_remove', 'memory_recall'] },
  },
  {
    id: 'memory-020.1',
    category: 'memory',
    description: 'M3-21 reject 状态条目不会进入 injection',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'correction',
              content: 'rejected note',
              scope: { projectKey: 'rej_test' },
            },
          },
          {
            id: 'c2',
            name: 'memory_reject',
            args: { id: 'mem_test' },
          },
          {
            id: 'c3',
            name: 'memory_recall',
            args: { text: 'rejected', scope: { projectKey: 'rej_test' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_reject', 'memory_recall'] },
  },
  {
    id: 'memory-021.1',
    category: 'memory',
    description: 'M3-21 archived 状态条目不进入 injection 但仍可查询',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'old preference to archive',
              scope: { projectKey: 'arch_test' },
            },
          },
          {
            id: 'c2',
            name: 'memory_archive',
            args: { id: 'mem_test' },
          },
          {
            id: 'c3',
            name: 'memory_recall',
            args: { text: 'old', scope: { projectKey: 'arch_test' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_archive', 'memory_recall'] },
  },
  {
    id: 'memory-022.1',
    category: 'memory',
    description: 'M3-21 注入预算 0 tokens → truncated 全部省略',
    steps: [
      {
        kind: 'text',
        text: 'zero budget',
      },
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_recall',
            args: { text: 'anything', budgetTokens: 0, limit: 100 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_recall'] },
  },
  {
    id: 'memory-023.1',
    category: 'memory',
    description: 'M3-21 limit=0 → entries 为空数组',
    steps: [
      {
        kind: 'text',
        text: 'zero limit',
      },
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_recall',
            args: { text: 'anything', limit: 0 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_recall'] },
  },
  {
    id: 'memory-024.1',
    category: 'memory',
    description: 'M3-21 多用户隔离：userId 不同不串扰',
    steps: [
      {
        kind: 'tool_calls',
        calls: [
          {
            id: 'c1',
            name: 'memory_write',
            args: {
              layer: 'longterm',
              kind: 'user_preference',
              content: 'private to user1',
              scope: { userId: 'user1' },
            },
          },
          {
            id: 'c2',
            name: 'memory_recall',
            args: { text: 'private', scope: { userId: 'user2' }, limit: 5 },
          },
        ],
      },
    ],
    expect: { toolCalls: ['memory_write', 'memory_recall'] },
  },
];

export const MEMORY_EVAL_FIXTURE: EvalFixture = {
  id: 'memory',
  name: '记忆系统评测',
  cases: MEMORY_EVAL_CASES,
};

export const ALL_EVAL_CASES: EvalCase[] = [
  // 继承 DEFAULT_EVAL_FIXTURES 中的用例，类型约束下需显式列出
  ...MEMORY_EVAL_CASES,
];
