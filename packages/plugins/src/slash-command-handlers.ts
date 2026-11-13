// SPEC §14.6 / §19 M4-11 — 内置斜杠命令 handler 路由层（ADR-0054）
//
//   设计要点（§0.1 hard rule 9 — 做窄）：
//     1) Plugins 包只暴露纯数据 handler + 路由；不持任何 runtime 状态
//     2) handlers 依赖最小 duck-type（MemoryServiceLike + GuardLike + CostCapLike + HistoryServiceLike）
//        —— caller（desktop / cli）传运行时对象进来即可
//     3) 16 builtin 全部覆盖：clear / compact / budget / status / fork / label / export /
//        import / yolo / budget-set / memory / memory-list / skill / rollback / model / help
//     4) 部分 handler（compact / rollback / fork / yolo）标 stub：返「not yet wired」+
//        refresh hint 让 caller 触发对应 IPC；不假装完成（§0.4 显式失败）
//
// 期望 caller 在 `onAfterBoot` 阶段调 `registerBuiltinSlashCommandHandlers(runtime)`
//   然后把所有 builtinAction handler 注入到 SlashCommandRegistry。

import type {
  BuiltinSlashAction,
  IsoTimestamp,
  SessionId,
  SlashCommand,
  SlashCommandHandler,
  SlashCommandHandlerResult,
} from '@shanhai/contracts';
import type { SkillsLoaderRuntime } from './skills-loader-runtime.ts';

export type { BuiltinSlashAction, SlashCommand, SlashCommandHandler, SlashCommandHandlerResult };

// ─── duck-type 接口：caller 传 runtime 对象进来 ────────────────────────

export interface MemoryServiceLike {
  list(filter?: { layer?: readonly string[]; status?: readonly string[] }): Array<{
    id: string;
    layer: string;
    status: string;
    content: string;
    tags?: readonly string[];
    createdAt: IsoTimestamp;
  }>;
}

export interface GuardLike {
  // §14.6：handler 只把规则表渲染成 text；scope 域值比 AllowScope 多一个 'all'，用 string 兼容两者
  // 形态对齐 PermissionRule（toolName 在 match.toolName），handler 暂未使用 listRules（占位给未来 rule editor）
  listRules?(scope?: string): Array<{
    id: string;
    scope: string;
    effect: 'allow' | 'deny' | 'ask';
    match: { toolName: string | readonly string[] };
  }>;
  isYoloEnabled(): boolean;
}

export interface CostCapLike {
  /** §6.2 / §19 M5-19：返当前预算状态快照（纯读，不修改） */
  snapshot(): {
    daily: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
    monthly: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
  };
}

export interface HistoryServiceLike {
  /** §19 M5-09 / ADR-0046：返轻量列表（不含 events） */
  listSummaries(opts?: { limit?: number; status?: string }): Array<{
    // §3.2 DI：caller 传 runtime 对象；id 用 plain string 避免 caller 必须 brand SessionId
    id: string;
    title: string;
    status: string;
    createdAt: IsoTimestamp;
    updatedAt: IsoTimestamp;
    lastEventSeq: number;
  }>;
}

export interface BuiltinSlashCommandDeps {
  memoryService: MemoryServiceLike;
  guard: GuardLike;
  costCap: CostCapLike;
  history: HistoryServiceLike;
  /**
   * 活动 session id（slash 命令作用于该 session）；空字符串 → 「no active session」
   */
  currentSessionId: SessionId | null;
  /** ISO 时间戳生成器（注入便于测试） */
  now?: () => IsoTimestamp;
  /** DeepSeek Harness 式 Skills：/skill <name> 显式加载 */
  skillsLoader?: SkillsLoaderRuntime | null;
}

// ─── handler 工厂：16 个 builtin 一对一 ─────────────────────────────────

/**
 * §19 M4-11：构造 16 个 builtin 斜杠命令 handler。
 * caller 把 deps 传进来（plugins 不依赖 @shanhai/kernel）。
 */
export function createBuiltinSlashCommandHandlers(
  deps: BuiltinSlashCommandDeps,
): Partial<Record<BuiltinSlashAction, SlashCommandHandler>> {
  const current = deps.currentSessionId;

  // 局部 helper：把 /memory-list 的 layer/status 过滤条件描述成可读后缀
  const describeFilter = (layer: string | undefined, status: string | undefined): string => {
    if (layer === undefined && status === undefined) return '';
    return ` (layer=${layer ?? '*'} status=${status ?? '*'})`;
  };

  // 局部 helper：把对象数组表格式化为 text
  const formatRows = <T extends Record<string, unknown>>(
    rows: readonly T[],
    cols: ReadonlyArray<{ key: keyof T & string; label: string }>,
  ): string => {
    if (rows.length === 0) return '（无记录）';
    const widths = cols.map((c) =>
      Math.max(c.label.length, ...rows.map((r) => String(r[c.key] ?? '').length)),
    );
    const fmt = (vals: readonly string[]) =>
      vals.map((v, i) => String(v).padEnd(widths[i] ?? 0)).join('  ');
    const lines: string[] = [];
    lines.push(fmt(cols.map((c) => c.label)));
    lines.push(widths.map((w) => '-'.repeat(w)).join('  '));
    for (const r of rows) lines.push(fmt(cols.map((c) => String(r[c.key] ?? ''))));
    return lines.join('\n');
  };

  return {
    // §14.6: 1) /clear — 清空当前会话上下文
    //   v1 仅标 stub（清空需 orchestrator 介入；M4-11 范围外）
    clear: async () => ({
      text: 'clear: stub（M4-11 范围外 — 等 orchestrator.clearSession 接入）',
      refresh: 'session' as const,
    }),

    // §14.6: 2) /compact — 手动触发上下文压缩
    compact: async () => ({
      text: 'compact: stub（M4-11 范围外 — 等 orchestrator.compactContext 接入）',
      refresh: 'session' as const,
    }),

    // §14.6: 3) /model <name> — 切换当前模型
    //   v1 路由存在但 ModelRouter.setActiveModel 接入留 M4-11 续
    model: async (_cmd: SlashCommand, args: readonly string[]) => {
      const name = args[0];
      if (!name) {
        return { text: 'usage: /model <name>' };
      }
      return {
        text: `model: ${name}（stub — ModelRouter.setActiveModel 接入留 M4-11 续）`,
        refresh: 'config' as const,
      };
    },

    // §14.6: 4) /budget — 查看当前 run 预算
    budget: async () => {
      const s = deps.costCap.snapshot();
      const fmt = (
        label: string,
        b: { capUsd: number | null; usedUsd: number; remainingUsd: number | null },
      ) =>
        `  ${label}: cap=${b.capUsd ?? 'unlimited'} used=${b.usedUsd.toFixed(4)} remaining=${b.remainingUsd ?? 'unlimited'}`;
      return {
        text: ['budget snapshot:', fmt('daily', s.daily), fmt('monthly', s.monthly)].join('\n'),
      };
    },

    // §14.6: 5) /rollback — 回滚到最近 checkpoint
    //   v1 标 stub：checkpoint restore 由 orchestrator 触发（M5-04 已就位）
    rollback: async () => ({
      text: 'rollback: stub（M4-11 范围外 — orchestrator.checkpointRestore 接入留续）',
      refresh: 'session' as const,
    }),

    // §14.6: 6) /memory — 记忆面板（stub：UI 跳转；CLI 打印最近条目摘要）
    memory: async () => {
      const rows = deps.memoryService.list().slice(0, 5);
      if (rows.length === 0) {
        return { text: 'memory: 暂无条目（用 `/memory-list` 按层过滤）' };
      }
      const text = formatRows(rows, [
        { key: 'id', label: 'id' },
        { key: 'layer', label: 'layer' },
        { key: 'status', label: 'status' },
        { key: 'content', label: 'content' },
      ]);
      return { text: `memory (最近 ${rows.length} 条):\n${text}`, refresh: 'memory' as const };
    },

    // §14.6: 7) /status — 会话 / 索引 / 预算 / 模型状态
    status: async () => {
      const sessions = deps.history.listSummaries({ limit: 5 });
      const yolo = deps.guard.isYoloEnabled();
      const s = deps.costCap.snapshot();
      const lines: string[] = ['status:'];
      lines.push(`  session: current=${current ?? '(none)'} (yolo=${yolo ? 'on' : 'off'})`);
      lines.push(
        `  budget: daily.used=$${s.daily.usedUsd.toFixed(4)} monthly.used=$${s.monthly.usedUsd.toFixed(4)}`,
      );
      if (sessions.length > 0) {
        lines.push('  recent sessions:');
        for (const ses of sessions) {
          lines.push(
            `    - ${ses.id}  ${ses.title}  status=${ses.status}  seq=${ses.lastEventSeq}`,
          );
        }
      }
      return { text: lines.join('\n') };
    },

    // §14.6: 8) /fork [at] — 从当前会话分叉一条新会话
    //   v1 标 stub（M5-09 Phase 2 续做 SessionRepository.clone + RuntimePool）
    fork: async () => ({
      text: 'fork: stub（M5-09 Phase 2 续 — SessionRepository.clone + RuntimePool）',
      refresh: 'session' as const,
    }),

    // §14.6: 9) /label <tag> — 给当前会话加标签
    label: async (_cmd: SlashCommand, args: readonly string[]) => {
      const tag = args[0];
      if (!tag) return { text: 'usage: /label <tag>' };
      if (current === null) return { text: 'label: no active session' };
      return {
        text: `label: ${tag}（stub — SessionRepository.setTags 接入留 M4-11 续）`,
        refresh: 'session' as const,
      };
    },

    // §14.6: 10) /export [format] — 导出当前会话
    //   v1 走 IPC 路径；CLI 直走 SessionRepository.exportMarkdown / exportEventsJson（M4-09 已实现）
    export: async (_cmd: SlashCommand, args: readonly string[]) => {
      const fmt = args[0] === 'json' ? 'json' : 'md';
      if (current === null) return { text: 'export: no active session' };
      return {
        text: `export: format=${fmt} session=${current}（CLI 走 shanhai session export <id> --export-format ${fmt}；renderer 走 shanhai.session.export IPC）`,
      };
    },

    // §14.6: 11) /import <path> — 从文件导入会话
    import: async (_cmd: SlashCommand, args: readonly string[]) => {
      const path = args[0];
      if (!path) return { text: 'usage: /import <path>' };
      return {
        text: `import: path=${path}（stub — SessionRepository.import 接入留 M4-11 续）`,
      };
    },

    // §14.6: 12) /yolo [on|off] — 切换 YOLO 模式
    yolo: async (_cmd: SlashCommand, args: readonly string[]) => {
      const state = args[0] ?? 'toggle';
      if (state !== 'on' && state !== 'off' && state !== 'toggle') {
        return { text: 'usage: /yolo [on|off]' };
      }
      return {
        text: `yolo: ${state}（stub — Guard.setYolo 接入留 M4-11 续；当前=${deps.guard.isYoloEnabled() ? 'on' : 'off'}）`,
        refresh: 'config' as const,
      };
    },

    // §14.6: 13) /budget-set <usd> [tokens] — 设置当前 run 预算
    'budget-set': async (_cmd: SlashCommand, args: readonly string[]) => {
      const usd = Number(args[0]);
      const tokens = args[1] !== undefined ? Number(args[1]) : null;
      if (Number.isNaN(usd) || usd < 0) {
        return { text: 'usage: /budget-set <usd> [tokens]' };
      }
      return {
        text: `budget-set: usd=$${usd} tokens=${tokens ?? 'unchanged'}（stub — Orchestrator.startCostCapOverride 接入留 M4-11 续）`,
        refresh: 'budget' as const,
      };
    },

    // §14.6: 14) /memory-list [layer] [status] — 列出记忆条目
    'memory-list': async (_cmd: SlashCommand, args: readonly string[]) => {
      const layer = args[0];
      const status = args[1];
      const filterDesc = describeFilter(layer, status);
      const rows = deps.memoryService.list({
        ...(layer !== undefined ? { layer: [layer] } : {}),
        ...(status !== undefined ? { status: [status] } : {}),
      });
      if (rows.length === 0) {
        return { text: `memory-list${filterDesc}: 暂无条目`, refresh: 'memory' as const };
      }
      const text = formatRows(rows, [
        { key: 'id', label: 'id' },
        { key: 'layer', label: 'layer' },
        { key: 'status', label: 'status' },
        { key: 'content', label: 'content' },
      ]);
      return {
        text: `memory-list${filterDesc}: ${rows.length} 条\n${text}`,
        refresh: 'memory' as const,
      };
    },

    // §14.6: 15) /skill <name> — 显式加载并激活一个 skill
    //   DeepSeek Harness 式：返回完整正文，caller（CLI / UI）可直接消费。
    skill: async (_cmd: SlashCommand, args: readonly string[]) => {
      const name = args[0];
      if (!name) {
        const loader = deps.skillsLoader;
        const names =
          loader
            ?.listAll()
            .filter((s) => !loader.isDisabled(s.name))
            .filter((s) => s.userInvocable !== false)
            .map((s) => s.name) ?? [];
        return {
          text:
            names.length > 0
              ? `usage: /skill <name>\n可用 skills: ${names.join(', ')}`
              : 'usage: /skill <name>',
        };
      }
      if (!deps.skillsLoader) return { text: 'skills loader 未装配（§0.4）' };
      return loadSkillForSlash(deps.skillsLoader, name);
    },

    // §14.6: 16) /help — 列出所有斜杠命令
    //   SlashCommandRegistry.list() 已有；这里返 §14.6 描述性帮助
    help: async () => ({
      text: [
        'shanhai slash commands (§14.6):',
        '  /clear              清空当前会话上下文',
        '  /compact            手动触发上下文压缩',
        '  /model <name>       切换当前模型',
        '  /budget             查看当前 run 预算',
        '  /rollback           回滚到最近 checkpoint',
        '  /memory             记忆面板',
        '  /status             会话 / 索引 / 预算 / 模型状态',
        '  /fork [at]          从当前会话分叉一条新会话',
        '  /label <tag>        给当前会话加标签',
        '  /export [format]    导出当前会话（md | json）',
        '  /import <path>      从文件导入会话',
        '  /yolo [on|off]      切换 YOLO 模式',
        '  /budget-set <usd>   设置当前 run 预算',
        '  /memory-list        列出记忆条目（按 layer / status 过滤）',
        '  /skill <name>       显式激活一个 skill',
        '  /help               显示本帮助',
      ].join('\n'),
    }),
  };
}

// ─── 便利工厂：构造一个完整的 SlashCommandRegistry（含 §14.6 16 个 builtin handler） ───
//
//   caller 把 runtime 字段传进来；本工厂把 builtin handlers 注入到 SlashCommandRegistry。
//   SkillsLoaderRuntime.extras（每个 skill 一条 kind='skill' 命令）也会一并注入。
//
//   用例：
//     const reg = createBuiltinSlashCommandRegistry({
//       memoryService, guard, costCap, history,
//       currentSessionId: 'sess-1',
//       skillsLoader, // optional
//     });
//     const r = await reg.invoke('/budget');

import { SlashCommandRegistry } from './skills-loader.ts';

export type BuiltinSlashCommandRegistryDeps = BuiltinSlashCommandDeps;

/**
 * DeepSeek Harness 式 `/skill-name`：加载 skill 正文并标记激活。
 *   返回完整 instructions，caller 可直接展示 / 注入。
 */
export function loadSkillForSlash(
  loader: SkillsLoaderRuntime,
  name: string,
): SlashCommandHandlerResult {
  // §19 M4-09 修复：已禁用的 skill 不再能通过斜杠命令使用
  if (loader.isDisabled(name)) {
    return {
      text: `skill "${name}" 已被禁用，无法使用`,
    };
  }
  const target = loader.loadForUser(name);
  // DSH user-invocable: false → 不允许用户手动触发
  if (target !== null && target.userInvocable === false) {
    return {
      text: `skill "${name}" 未开放用户调用（user-invocable: false）`,
    };
  }
  const skill = loader.activate(name);
  if (!skill) {
    const names = loader
      .listAll()
      .filter((s) => !loader.isDisabled(s.name))
      .filter((s) => s.userInvocable !== false)
      .map((s) => s.name);
    return {
      text:
        names.length > 0
          ? `未找到 skill: ${name}\n可用 skills: ${names.join(', ')}`
          : `未找到 skill: ${name}（当前没有可用 skill）`,
    };
  }
  return {
    text: [
      `# Skill: ${skill.name} (${skill.displayName})`,
      skill.description,
      '',
      skill.instructions.trim(),
    ].join('\n'),
    refresh: 'session',
  };
}

export function createBuiltinSlashCommandRegistry(
  deps: BuiltinSlashCommandRegistryDeps,
): SlashCommandRegistry {
  const builtinHandlers = createBuiltinSlashCommandHandlers(deps);
  const skillCommands = deps.skillsLoader?.buildSkillSlashCommands() ?? [];
  const loader = deps.skillsLoader;
  return new SlashCommandRegistry({
    handlers: builtinHandlers,
    ...(skillCommands.length > 0 ? { extras: skillCommands } : {}),
    ...(loader
      ? {
          skillHandler: async (cmd: SlashCommand) =>
            loadSkillForSlash(loader, cmd.skillName ?? cmd.name),
        }
      : {}),
  });
}
