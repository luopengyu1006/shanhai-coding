// SPEC §14.6 / §19 M4-11 / ADR-0054 — 内置斜杠命令 handler 测试
//
//   覆盖：16 builtin 全部 handler 行为
//     - 必填参数缺失 → usage 文案
//     - active session 缺失 → 友好文案
//     - 真实可工作 handler（/help / /budget / /status / /memory-list）→ 正确格式化
//     - stub handler（/clear / /compact / /rollback / /fork）→ 显式 stub 文案（§0.4 不静默）

import { describe, expect, it } from 'vitest';
import {
  InMemorySkillsFileSystem,
  joinFsKey,
  makeSkillMd,
  SkillsLoaderRuntime,
} from './skills-loader-runtime.ts';
import {
  type BuiltinSlashAction,
  type BuiltinSlashCommandDeps,
  type CostCapLike,
  createBuiltinSlashCommandHandlers,
  createBuiltinSlashCommandRegistry,
  type GuardLike,
  type HistoryServiceLike,
  type MemoryServiceLike,
  type SlashCommand,
  type SlashCommandHandler,
  type SlashCommandHandlerResult,
} from './slash-command-handlers.ts';

// 集中处理 Partial<Record<...>> 的 handler narrowing：测试断言 builtin 已注册，
//   调用前一次性 toBeDefined 守门 + 非空守卫，避免每处散落的 `!`（§0.1 hard rule 9 改源码消 warning）。
async function invokeBuiltinHandler(
  handlers: Partial<Record<BuiltinSlashAction, SlashCommandHandler>>,
  name: BuiltinSlashAction,
  cmd: SlashCommand,
  args: readonly string[],
): Promise<SlashCommandHandlerResult> {
  const h = handlers[name];
  expect(h).toBeDefined();
  if (!h) throw new Error(`builtin handler not registered: ${name}`);
  return h(cmd, args);
}

function makeDeps(
  opts: {
    sessionId?: string | null;
    memory?: MemoryServiceLike;
    guard?: Partial<GuardLike>;
    costCap?: Partial<CostCapLike>;
    history?: Partial<HistoryServiceLike>;
  } = {},
): BuiltinSlashCommandDeps {
  const memory: MemoryServiceLike = opts.memory ?? {
    list: () => [],
  };
  const guard: GuardLike = {
    listRules: () => [],
    isYoloEnabled: () => false,
    ...opts.guard,
  };
  const costCap: CostCapLike = {
    snapshot: () => ({
      daily: { capUsd: 100, usedUsd: 1.2345, remainingUsd: 98.7655 },
      monthly: { capUsd: null, usedUsd: 12.5, remainingUsd: null },
    }),
    ...opts.costCap,
  };
  const history: HistoryServiceLike = {
    listSummaries: () => [],
    ...opts.history,
  };
  return {
    memoryService: memory,
    guard,
    costCap,
    history,
    currentSessionId: opts.sessionId === undefined ? 'sess-1' : (opts.sessionId as never),
  } as unknown as BuiltinSlashCommandDeps;
}

describe('createBuiltinSlashCommandHandlers · §14.6 16 builtin', () => {
  it('returns a handler map keyed by BuiltinSlashAction', () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    expect(handlers.clear).toBeDefined();
    expect(handlers.compact).toBeDefined();
    expect(handlers.model).toBeDefined();
    expect(handlers.budget).toBeDefined();
    expect(handlers.rollback).toBeDefined();
    expect(handlers.memory).toBeDefined();
    expect(handlers.status).toBeDefined();
    expect(handlers.fork).toBeDefined();
    expect(handlers.label).toBeDefined();
    expect(handlers.export).toBeDefined();
    expect(handlers.import).toBeDefined();
    expect(handlers.yolo).toBeDefined();
    expect(handlers['budget-set']).toBeDefined();
    expect(handlers['memory-list']).toBeDefined();
    expect(handlers.skill).toBeDefined();
    expect(handlers.help).toBeDefined();
  });

  it('help: lists all 16 commands', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(handlers, 'help', { name: 'help' } as never, []);
    expect(r.text).toContain('/help');
    expect(r.text).toContain('/budget');
    expect(r.text).toContain('/memory-list');
    expect(r.text).toContain('/export');
    expect(r.text).toContain('/yolo');
    // 数一下包含 16 个 slash 命令说明
    const slashCount = (r.text.match(/\/[a-z-]+\s/g) ?? []).length;
    expect(slashCount).toBeGreaterThanOrEqual(16);
  });

  it('budget: returns daily + monthly snapshot formatted', async () => {
    const handlers = createBuiltinSlashCommandHandlers(
      makeDeps({
        costCap: {
          snapshot: () => ({
            daily: { capUsd: 50, usedUsd: 12.3456, remainingUsd: 37.6544 },
            monthly: { capUsd: null, usedUsd: 100, remainingUsd: null },
          }),
        },
      }),
    );
    const r = await invokeBuiltinHandler(handlers, 'budget', { name: 'budget' } as never, []);
    expect(r.text).toContain('daily');
    expect(r.text).toContain('cap=50');
    expect(r.text).toContain('monthly');
    expect(r.text).toContain('cap=unlimited');
  });

  it('status: shows current session + budget + recent sessions', async () => {
    const handlers = createBuiltinSlashCommandHandlers(
      makeDeps({
        sessionId: 'sess-xyz',
        history: {
          listSummaries: () => [
            {
              id: 'sess-a',
              title: 'first',
              status: 'idle',
              createdAt: '2026-10-01T00:00:00.000Z',
              updatedAt: '2026-10-01T00:01:00.000Z',
              lastEventSeq: 5,
            },
          ],
        },
        guard: { isYoloEnabled: () => true },
      }),
    );
    const r = await invokeBuiltinHandler(handlers, 'status', { name: 'status' } as never, []);
    expect(r.text).toContain('sess-xyz');
    expect(r.text).toContain('yolo=on');
    expect(r.text).toContain('recent sessions');
    expect(r.text).toContain('sess-a');
  });

  it('status: no active session shows (none)', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps({ sessionId: null }));
    const r = await invokeBuiltinHandler(handlers, 'status', { name: 'status' } as never, []);
    expect(r.text).toContain('current=(none)');
  });

  it('memoryList: empty + filters', async () => {
    const handlers = createBuiltinSlashCommandHandlers(
      makeDeps({
        memory: {
          list: (filter) => {
            expect(filter).toEqual({ layer: ['longterm'] });
            return [
              {
                id: 'm1',
                layer: 'longterm',
                status: 'active',
                content: 'use pnpm',
                tags: [],
                createdAt: '2026-10-01T00:00:00.000Z',
              },
            ];
          },
        },
      }),
    );
    const r = await invokeBuiltinHandler(
      handlers,
      'memory-list',
      { name: 'memory-list' } as never,
      ['longterm'],
    );
    expect(r.text).toContain('memory-list (layer=longterm status=*): 1 条');
    expect(r.text).toContain('m1');
    expect(r.text).toContain('use pnpm');
    expect(r.refresh).toBe('memory');
  });

  it('memoryList: empty result → 友好文案', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(
      handlers,
      'memory-list',
      { name: 'memory-list' } as never,
      [],
    );
    expect(r.text).toContain('暂无条目');
  });

  it('memory: shows recent entries', async () => {
    const handlers = createBuiltinSlashCommandHandlers(
      makeDeps({
        memory: {
          list: () => [
            {
              id: 'm1',
              layer: 'longterm',
              status: 'active',
              content: 'prefers pnpm',
              tags: [],
              createdAt: '2026-10-01T00:00:00.000Z',
            },
            {
              id: 'm2',
              layer: 'project',
              status: 'active',
              content: 'AGENTS.md at root',
              tags: [],
              createdAt: '2026-10-02T00:00:00.000Z',
            },
          ],
        },
      }),
    );
    const r = await invokeBuiltinHandler(handlers, 'memory', { name: 'memory' } as never, []);
    expect(r.text).toContain('memory (最近 2 条)');
    expect(r.text).toContain('prefers pnpm');
    expect(r.text).toContain('AGENTS.md at root');
  });

  it('model: missing arg → usage', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(handlers, 'model', { name: 'model' } as never, []);
    expect(r.text).toBe('usage: /model <name>');
  });

  it('label: missing arg → usage', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(handlers, 'label', { name: 'label' } as never, []);
    expect(r.text).toBe('usage: /label <tag>');
  });

  it('label: no active session → friendly', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps({ sessionId: null }));
    const r = await invokeBuiltinHandler(handlers, 'label', { name: 'label' } as never, ['urgent']);
    expect(r.text).toContain('no active session');
  });

  it('yolo: invalid arg → usage', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(handlers, 'yolo', { name: 'yolo' } as never, ['garbage']);
    expect(r.text).toBe('usage: /yolo [on|off]');
  });

  it('budgetSet: invalid usd → usage', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(handlers, 'budget-set', { name: 'budget-set' } as never, [
      'abc',
    ]);
    expect(r.text).toBe('usage: /budget-set <usd> [tokens]');
  });

  it('budgetSet: 0 usd → stub message (not silent)', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(handlers, 'budget-set', { name: 'budget-set' } as never, [
      '0',
    ]);
    expect(r.text).toContain('budget-set');
    expect(r.text).toContain('usd=$0');
    expect(r.refresh).toBe('budget');
  });

  it('import: missing path → usage', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(handlers, 'import', { name: 'import' } as never, []);
    expect(r.text).toBe('usage: /import <path>');
  });

  it('skill: missing name → usage', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const r = await invokeBuiltinHandler(handlers, 'skill', { name: 'skill' } as never, []);
    expect(r.text).toBe('usage: /skill <name>');
  });

  it('export: no active session → friendly', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps({ sessionId: null }));
    const r = await invokeBuiltinHandler(handlers, 'export', { name: 'export' } as never, []);
    expect(r.text).toContain('no active session');
  });

  // §0.4 显式失败：stub handler 不静默吞错
  it('stub handlers: clear/compact/rollback/fork 回显「stub」提示（不静默失败）', async () => {
    const handlers = createBuiltinSlashCommandHandlers(makeDeps());
    const clear = await invokeBuiltinHandler(handlers, 'clear', { name: 'clear' } as never, []);
    expect(clear.text).toContain('stub');
    expect(clear.refresh).toBe('session');
    const compact = await invokeBuiltinHandler(
      handlers,
      'compact',
      { name: 'compact' } as never,
      [],
    );
    expect(compact.text).toContain('stub');
    const rollback = await invokeBuiltinHandler(
      handlers,
      'rollback',
      { name: 'rollback' } as never,
      [],
    );
    expect(rollback.text).toContain('stub');
    const fork = await invokeBuiltinHandler(handlers, 'fork', { name: 'fork' } as never, []);
    expect(fork.text).toContain('stub');
  });
});

describe('createBuiltinSlashCommandRegistry · §14.6 集成工厂', () => {
  function makeSkillsLoader(
    builtinName: string,
    builtinDir = '/skills/builtin',
  ): SkillsLoaderRuntime {
    const root: Record<string, { kind: 'file' | 'dir'; content?: string }> = {
      [builtinDir]: { kind: 'dir' },
      [joinFsKey(builtinDir, builtinName)]: { kind: 'dir' },
      [joinFsKey(builtinDir, builtinName, 'SKILL.md')]: {
        kind: 'file',
        content: makeSkillMd({
          name: builtinName,
          displayName: builtinName,
          description: 'auto-loaded',
        }),
      },
    };
    const slr = new SkillsLoaderRuntime({
      builtinDir,
      userDir: '/skills/user',
      projectDir: '/skills/project',
      fs: new InMemorySkillsFileSystem(root),
    });
    return slr;
  }

  it('registers all 16 builtin + skill extras + routes /help to builtin', async () => {
    const slr = makeSkillsLoader('review');
    await slr.scan();
    const reg = createBuiltinSlashCommandRegistry({
      ...makeDeps(),
      skillsLoader: slr,
    });
    expect(reg.list().length).toBeGreaterThanOrEqual(16);
    // /review 是 skill 命令（注入 extras）
    expect(reg.list().some((c) => c.name === 'review')).toBe(true);
    const help = await reg.invoke('/help');
    expect(help.text).toContain('/help');
    const budget = await reg.invoke('/budget');
    expect(budget.text).toContain('budget snapshot');
  });

  it('routes /<skill-name> and /skill <name> to real activation + body', async () => {
    const slr = makeSkillsLoader('review');
    await slr.scan();
    const reg = createBuiltinSlashCommandRegistry({
      ...makeDeps(),
      skillsLoader: slr,
    });
    const viaNamed = await reg.invoke('/review');
    expect(viaNamed.text).toContain('# Skill: review');
    expect(slr.isActivated('review')).toBe(true);

    slr.deactivate('review');
    const viaSkill = await reg.invoke('/skill review');
    expect(viaSkill.text).toContain('# Skill: review');
    expect(slr.isActivated('review')).toBe(true);

    const missing = await reg.invoke('/skill no-such');
    expect(missing.text).toContain('未找到 skill');
  });

  it('routes /budget to builtin handler returning cost cap snapshot', async () => {
    const reg = createBuiltinSlashCommandRegistry(makeDeps());
    const r = await reg.invoke('/budget');
    expect(r.text).toContain('daily');
    expect(r.text).toContain('monthly');
  });

  it('routes /status with current session + recent sessions', async () => {
    const reg = createBuiltinSlashCommandRegistry(
      makeDeps({
        sessionId: 'sess-current',
        history: {
          listSummaries: () => [
            {
              id: 'sess-a',
              title: 'alpha',
              status: 'idle',
              createdAt: '2026-10-01T00:00:00.000Z',
              updatedAt: '2026-10-01T00:01:00.000Z',
              lastEventSeq: 5,
            },
          ],
        },
      }),
    );
    const r = await reg.invoke('/status');
    expect(r.text).toContain('sess-current');
    expect(r.text).toContain('sess-a');
  });

  it('routes /memory to formatted rows + refresh hint', async () => {
    const reg = createBuiltinSlashCommandRegistry(
      makeDeps({
        memory: {
          list: () => [
            {
              id: 'm1',
              layer: 'longterm',
              status: 'active',
              content: 'use pnpm',
              tags: [],
              createdAt: '2026-10-01T00:00:00.000Z',
            },
          ],
        },
      }),
    );
    const r = await reg.invoke('/memory');
    expect(r.text).toContain('use pnpm');
    expect(r.refresh).toBe('memory');
  });

  it('no handler scenario returns explicit message (not silent)', async () => {
    const reg = createBuiltinSlashCommandRegistry(makeDeps());
    // /unknown 不在 builtin 也不在 skill；SlashCommandRegistry.invoke 自己返「unknown command」
    const r = await reg.invoke('/this-does-not-exist');
    expect(r.text).toContain('unknown command');
  });
});
