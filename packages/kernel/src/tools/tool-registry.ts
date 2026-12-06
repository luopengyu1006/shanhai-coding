import type {
  AgentStage,
  CapabilityRequirement,
  LlmToolSchema,
  PermissionTier,
  TokenCount,
  Tool,
  ToolManifest,
} from '@shanhai/contracts';
import { estimateToolsTokens } from '@shanhai/contracts';

export interface SelectCriteria {
  stage: AgentStage;
  compoundStages?: AgentStage[];
  permissions: PermissionTier[];
  enabledCapabilities: string[];
  /**
   * 当前 runtime 实际装配的服务键（`availableServiceCapabilities(ctx.services)`）。
   *   提供时，`manifest.requiredCapabilities` 未满足的工具会从目录中裁掉（P1-8）；
   *   不提供则跳过该过滤（测试 / 离线场景保持旧行为）。
   */
  availableCapabilities?: string[];
  intent?: string;
  maxSchemaTokens: TokenCount;
  sessionAllowlist?: string[];
  yolo: boolean;
  /**
   * B2 (experimental): 当 true 时，select() 会额外生成一个 selectionGuide 字符串，
   *   内容是本轮选中工具的 whenToUse / whenNotToUse / conflictsWith 摘要，
   *   上游可拼进 system.session_dynamic 段供 LLM 看到。
   *   默认 false —— 上游不显式开就维持原行为，避免无谓增长 message 长度。
   */
  emitSelectionGuide?: boolean;
}

export interface SelectionResult {
  tools: Tool[];
  schemas: LlmToolSchema[];
  dropped: string[];
  tokens: TokenCount;
  /**
   * B2 (experimental): 工具选择指南。emitSelectionGuide=true 时生成。
   *   格式：每工具一行 `name: whenToUse; not: whenNotToUse; conflicts: a,b`，
   *   行数 ≤ 本轮选中工具数。
   */
  selectionGuide?: string;
}

export const CORE_TOOL_NAMES = [
  'read_file',
  'write_file',
  'edit_file',
  'grep',
  'glob',
  'run_command',
  'todo_write',
  'todo_patch',
  'subagent',
] as const;

/**
 * 2026-11-18（bilibili 实测）：浏览器「交互链」工具永不因 schema 预算被裁剪。
 *   实测模型拿到的工具列表只剩 frames/guide/memory/plan/screenshot/scroll/snapshot/
 *   status/wait —— navigate/click/type/press 全被裁掉，模型只能去写 CDP 脚本绕路，
 *   15 轮打不开页面。plan/run/task/learn/upload/memory/vault 仍可被裁剪（次要能力）。
 */
export const PROTECTED_MCP_TOOL_PATTERN =
  /^mcp__browser__browser_(navigate|snapshot|click|type|press|scroll|wait|screenshot|status|guide|frames)$/u;

/**
 * 2026-11-18（附件实测）：artifact 读取链同样不允许被 schema 预算裁掉。
 *   背景：maxSchemaTokens=6000，60 个工具按 intent 分数裁剪时 artifact_read /
 *   artifact_stat / artifact_find 会被整组删掉（复现：6000 预算下三者全不在）。
 *   后果比浏览器那次更隐蔽 —— 模型读不到任何「外部化内容」（粘贴/上传附件、
 *   超长工具结果、大文本附件），提示里写的 artifact_read 变成不存在的工具，
 *   实测模型说「artifact_read 在当前会话不可用」，转而 read_file / 全盘搜磁盘
 *   上的同名旧文件，答案基于错误内容。
 *   这三个 schema 很小（各几十 token），常驻成本可接受。
 */
export const PROTECTED_ARTIFACT_TOOL_PATTERN = /^artifact_(read|stat|find|list)$/u;

/**
 * 2026-11-19（终端实测）：终端交互链同样不允许被 schema 预算裁掉。
 *   背景：run_command 的 whenToUse / blocking=false 提示 / suggestedTool 全程引导
 *   terminal_create —— 被裁 = 引导指向不存在的工具，与 artifact 事故同构；
 *   MCP 浏览器工具在场时（十几件受保护工具挤占预算）必然复现。
 *   只保 create/send/read 三件链路刚需（建、写、读）；
 *   status/kill/list 是辅助面（状态查询/清理/找回），被裁不断链，允许预算竞争。
 */
export const PROTECTED_TERMINAL_TOOL_PATTERN = /^terminal_(create|send|read)$/u;

/**
 * 2026-11-20（ask_user 缺失实测）：人机交互链同样不允许被 schema 预算裁掉。
 *   背景：maxSchemaTokens=6000 是「只有内置工具」时代标定的额度；MCP 工具
 *   （Browser Host 默认 enabled=true，启动即 connectAll + attachToRegistry
 *   全量注册）是后加的挤占者，且携带 server 端完整 inputSchema —— 单件成本
 *   远高于内置工具。实测「内置 + 11 个 MCP 浏览器工具」时 schema tokens
 *   4984 → 5948，ask_user / finish_run 被预算裁掉（与该会话实际可见的
 *   工具清单完全吻合）。
 *   后果：模型完全丧失提问手段 —— 系统提示要求「歧义即问，先 ask_user」，
 *   但工具不在目录里，模型只能退化为在正文里手写问题（无法阻塞等待）。
 *   ask_user 是会话级阻塞能力，finish_run 是 run 收尾契约，二者都不该
 *   因 server 数量增加而消失；schema 很小，常驻成本可接受。
 *   同型事故谱系：2026-11-18 附件链、2026-11-19 终端链 —— 本条补齐第三条。
 *   根治方案见 ADR-0096（渐进披露 + 预算分池），本条为 Phase 0 止血。
 */
/**
 * 2026-12-06（bili-radar 插件实测）：用户显式启用的插件工具（origin='plugin'）
 *   不允许被 schema 预算静默裁掉。
 *   背景：maxSchemaTokens=6000 下，19 个受保护的 MCP 浏览器工具（约三千 token）
 *   + 内置工具即逼近上限；插件工具经 onAfterBoot 后注册、无 INTENT_TOOL_MAP
 *   加成，按分数排序落在裁剪区 —— 实测 bili-radar 六件工具被裁掉五件，
 *   且因同分按注册顺序从前往后砍，恰好只剩最后注册的 bili_creator_list
 *   （两个会话复现同一指纹）。模型在会话中反复自述 "The tool only has
 *   bili_creator_list"，转而 grep 磁盘 / 解 app.asar 找数据。
 *   与浏览器链同论：插件是用户在 config.json 里显式 enabled 的 opt-in 能力，
 *   被裁 = 功能凭空消失且零信号。根治仍是 ADR-0096（渐进披露 + 预算分池），
 *   本条为 Phase 0 止血（同型事故谱系第五条）。
 */
export const isProtectedPluginTool = (t: Tool): boolean => t.manifest.origin === 'plugin';

export const PROTECTED_HUMAN_INPUT_TOOL_PATTERN = /^(ask_user|finish_run)$/u;

export const INTENT_TOOL_MAP: Record<string, readonly string[]> = {
  explore_code: [
    'retrieval_search',
    'codeintel_symbols',
    'codeintel_definition',
    'list_dir',
    'artifact_read',
    'artifact_list',
  ],
  edit_code: ['edit_file', 'write_file', 'apply_patch', 'codeintel_symbols'],
  run_verify: ['run_command', 'test_analyze', 'project_verify'],
  git_ops: [
    'git_status',
    'git_diff',
    'git_log',
    'git_blame',
    'git_show',
    'git_commit',
    'git_branch',
  ],
  memory_ops: [
    'memory_recall',
    'memory_write',
    'memory_list',
    'scratchpad_write',
    'scratchpad_clear',
  ],
};

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool, opts: { replace?: boolean } = {}): void {
    if (!opts.replace && this.tools.has(tool.manifest.name)) {
      throw new Error(`tool already registered: ${tool.manifest.name}`);
    }
    this.tools.set(tool.manifest.name, tool);
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  all(): Tool[] {
    return [...this.tools.values()];
  }

  refreshSchemas(): void {}

  select(criteria: SelectCriteria): SelectionResult {
    const allowedTiers = new Set(criteria.permissions);
    const enabledCaps = new Set(criteria.enabledCapabilities);
    const availableCaps =
      criteria.availableCapabilities !== undefined ? new Set(criteria.availableCapabilities) : null;

    // §9.2 步骤 1：基础集 = origin 已启用 && requires 全部满足 && permission ∈ 允许等级
    const base = this.all().filter((t) => {
      // manifest.enabled 是可选字段（仅 MCP / plugin 热重载时显式置 false）；
      // 未显式关闭即视为启用，否则内置工具会被整体过滤掉
      if (t.manifest.enabled === false) return false;
      if (!allowedTiers.has(t.manifest.permission)) return false;
      if (!this.requirementsSatisfied(t.manifest.requires, enabledCaps)) return false;
      // P1-8：requiredCapabilities 是硬依赖 —— runtime 未装配的服务不再出现在目录里，
      //   避免模型调用一个必然失败的工具。
      if (availableCaps !== null) {
        const required = t.manifest.requiredCapabilities ?? [];
        if (required.some((name) => !availableCaps.has(name))) return false;
      }
      return true;
    });
    const baseByName = new Map(base.map((t) => [t.manifest.name, t]));

    // §9.2 步骤 2：强制集 = CORE_TOOLS ∩ 基础集（永不被裁剪）
    const forced = base.filter((t) =>
      (CORE_TOOL_NAMES as readonly string[]).includes(t.manifest.name),
    );

    // 2026-11-27（方案 A · 根因修复）：stage 不再参与工具裁剪。
    //   背景：StageDetector.detect() 在生产路径上无调用方 → stage 恒为 'explore'
    //   （orchestrator.ts:2520 兜底也是 'explore'）。于是「按 stage 裁工具」退化成
    //   一张写死的白名单，并与 SYSTEM_CORE_TEMPLATE 的无条件引导直接冲突 ——
    //   core 要求「结束调用 finish_run」「语义/跨文件用 codeintel_*」，而 explore 面里
    //   这两个工具根本不存在（实测：模型被指向不存在的工具）。
    //   这类事故此前已用 PROTECTED_* 模式逐个打补丁（终端链 ADR-0094 / 浏览器链 ADR-0096
    //   / artifact 链 / 人机交互链），根因未动 → 补丁永远打不完。本改动一次性移除来源。
    //
    //   stage 参数保留，仅用于预算超限时 scoreIntent() 的排序打分（tie-break），
    //   不再决定「某个工具是否出现」。
    //
    //   预算兜底不变：maxSchemaTokens 超限时仍按分数裁剪；PROTECTED_* 名单保证
    //   ask_user / finish_run / 终端链 / 浏览器链 / artifact 链不会被裁掉。
    //   实测：43 个内置工具全开 = 5559 tokens（预算 6000 内，不触发裁剪）。
    const stageSet = base;

    // §9.2：sessionAllowlist 强制包含 + intent→工具集追加。
    //   两者都只能从基础集里取，否则会绕过 permission / requires 过滤造成越权
    const allow = new Set<string>(criteria.sessionAllowlist ?? []);
    const intentAdd = (criteria.intent && INTENT_TOOL_MAP[criteria.intent]) ?? [];
    for (const name of intentAdd) allow.add(name);
    const allowSet = [...allow].map((n) => baseByName.get(n)).filter((t): t is Tool => t != null);

    const candidate = [
      ...new Map([...forced, ...stageSet, ...allowSet].map((t) => [t.manifest.name, t])).values(),
    ];

    let selected = candidate;
    let tokens = estimateToolsTokens(toselectedSchemas(selected));

    // §9.2 步骤 5：超预算时按 intent 相关性打分，从低分开始剔除「非强制集」工具
    if (tokens > criteria.maxSchemaTokens) {
      const protectedNames = new Set<string>(forced.map((t) => t.manifest.name));
      const ranked = candidate
        .filter(
          (t) =>
            !protectedNames.has(t.manifest.name) &&
            // 2026-11-18：浏览器交互链工具不允许被预算裁掉（见 PROTECTED_MCP_TOOL_PATTERN）
            !PROTECTED_MCP_TOOL_PATTERN.test(t.manifest.name) &&
            // 2026-11-18：artifact 读取链同理 —— 裁掉后所有外部化内容（附件/长结果）
            //   都读不到，模型会退化成 read_file 全盘找文件。
            !PROTECTED_ARTIFACT_TOOL_PATTERN.test(t.manifest.name) &&
            // 2026-11-19：终端交互链同理 —— run_command 全程引导 terminal_create，
            //   被裁 = 引导指向不存在的工具（见 PROTECTED_TERMINAL_TOOL_PATTERN）。
            !PROTECTED_TERMINAL_TOOL_PATTERN.test(t.manifest.name) &&
            // 2026-11-20：人机交互链同理 —— ask_user 被裁 = 模型丧失提问手段，
            //   finish_run 被裁 = run 无收尾契约（见 PROTECTED_HUMAN_INPUT_TOOL_PATTERN）。
            !PROTECTED_HUMAN_INPUT_TOOL_PATTERN.test(t.manifest.name) &&
            // 2026-12-06：用户显式启用的插件工具同理 —— 被裁 = 插件功能凭空消失
            //   且零信号（见 isProtectedPluginTool 注释）。
            !isProtectedPluginTool(t),
        )
        .map((t) => ({ tool: t, score: scoreIntent(t.manifest, criteria.intent, criteria.stage) }))
        .sort((a, b) => a.score - b.score);
      while (tokens > criteria.maxSchemaTokens && ranked.length > 0) {
        const removed = ranked.shift();
        if (!removed) break;
        selected = selected.filter((s) => s.manifest.name !== removed.tool.manifest.name);
        tokens = estimateToolsTokens(toselectedSchemas(selected));
      }
    }

    // §9.2 步骤 6：被剔除工具记入 dropped（阶段裁剪 + 预算裁剪），UI 与 trace 可见
    const selectedNames = new Set(selected.map((t) => t.manifest.name));
    const dropped = base
      .filter((t) => !selectedNames.has(t.manifest.name))
      .map((t) => t.manifest.name);

    // B2 (experimental): 工具选择指南 — 仅在调用方显式开启时生成
    let selectionGuide: string | undefined;
    if (criteria.emitSelectionGuide === true) {
      selectionGuide = composeSelectionGuide(selected);
    }

    return {
      tools: selected,
      schemas: toselectedSchemas(selected),
      dropped,
      tokens,
      ...(selectionGuide !== undefined ? { selectionGuide } : {}),
    };
  }

  private requirementsSatisfied(
    reqs: readonly CapabilityRequirement[],
    enabled: Set<string>,
  ): boolean {
    for (const r of reqs) {
      if (r.kind === 'binary' || r.kind === 'feature') {
        if (!enabled.has(r.name)) return false;
      }
    }
    return true;
  }
}

function toselectedSchemas(tools: Tool[]): LlmToolSchema[] {
  return tools.map((t) => ({
    name: t.manifest.name,
    description: t.manifest.description,
    parameters: t.manifest.inputSchema,
  }));
}

// J-1 / ADR-0033 · L0.3：把 toselectedSchemas 从内部 helper 升为 export，
//   让 orchestrator.assembleLlmRequest 能直接消费 — 之前因 §13.4 死代码纪律
//   与 §21.4 文档一致性要求被搁置，现在接真 LLM 的 prerequisite 故复活。
//   注意：保持原顺序与字段形状，让 ToolRegistry.select() 第 130/143/155 行的
//   内部调用零迁移成本。
export function toolsToLlmSchemas(tools: Tool[]): LlmToolSchema[] {
  return toselectedSchemas(tools);
}

/**
 * B2 (experimental): 把本轮选中的工具清单翻译成"工具选择指南"字符串。
 *   每行格式：`<name>: when=<whenToUse>; not=<whenNotToUse>; conflicts=<a,b>`
 *   总长度上限 1800 字符（约 600 token），超出截断并加 `... (truncated)`。
 *   只在调用方显式开 `emitSelectionGuide: true` 时被 select() 调用。
 */
function composeSelectionGuide(tools: readonly Tool[]): string {
  const lines: string[] = ['Tool Selection Guide:'];
  for (const t of tools) {
    const m = t.manifest;
    const parts: string[] = [];
    parts.push(`when=${m.whenToUse}`);
    if (m.whenNotToUse) parts.push(`not=${m.whenNotToUse}`);
    if (m.conflictsWith && m.conflictsWith.length > 0) {
      parts.push(`conflicts=${m.conflictsWith.join(',')}`);
    }
    lines.push(`- ${m.name}: ${parts.join('; ')}`);
  }
  let s = lines.join('\n');
  if (s.length > 1800) s = `${s.slice(0, 1797)}... (truncated)`;
  return s;
}

function scoreIntent(
  manifest: ToolManifest,
  intent: string | undefined,
  stage: AgentStage,
): number {
  let score = 0;
  if (intent && INTENT_TOOL_MAP[intent]) {
    if ((INTENT_TOOL_MAP[intent] as readonly string[]).includes(manifest.name)) score += 10;
  }
  if (manifest.stages.includes(stage)) score += 5;
  for (const tag of manifest.tags) {
    if (tag === intent) score += 3;
  }
  return score;
}

export function makeDefaultCriteria(opts: Partial<SelectCriteria> = {}): SelectCriteria {
  return {
    stage: opts.stage ?? 'explore',
    permissions: opts.permissions ?? ['read', 'write'],
    enabledCapabilities: opts.enabledCapabilities ?? [],
    maxSchemaTokens: opts.maxSchemaTokens ?? 6000,
    yolo: opts.yolo ?? false,
    ...(opts.availableCapabilities ? { availableCapabilities: opts.availableCapabilities } : {}),
    ...(opts.compoundStages ? { compoundStages: opts.compoundStages } : {}),
    ...(opts.intent ? { intent: opts.intent } : {}),
    ...(opts.sessionAllowlist ? { sessionAllowlist: opts.sessionAllowlist } : {}),
  };
}
