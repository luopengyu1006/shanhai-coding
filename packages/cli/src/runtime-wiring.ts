// CLI 侧的 runtime 能力装配 —— 与桌面端（desktop/src/main/main.ts）对齐。
//
// 为什么需要这个文件：
//   桌面端在启动期注入了三样东西，让 GUI 输入框里的会话拥有完整能力：
//     · skillClassifier —— Skill 自动激活（ADR-0055）
//     · skillCatalog    —— 每轮注入 system prompt 的 <available_skills> 目录
//     · skills          —— 挂到 ctx.services.skills，模型可调 `skill` 工具
//   但 CLI 的 `run` 与 `mission` 两条 headless 路径此前都没注入：
//     · buildBuiltinToolRegistry(opts.skills !== undefined) → 不注册 skill/create_skill
//       → 模型看不到任何 skill 工具；
//     · system prompt 里没有 <available_skills> 目录；
//     · MCP 工具也没有接入（`run` 有、mission 没有）。
//   结果：AgentHub 托管的 codeL 生成任务，能力**弱于**用户在桌面输入框手动发指令。
//
//   本模块把「能力装配」从「执行路径」里抽出来，让 run / mission / serve
//   三条路径共用同一套装配逻辑，与桌面端保持一致。

import type { RuntimeHandle } from '@shanhai/kernel';
import {
  defaultDshSearchDirs,
  formatDescribe,
  McpBridge,
  type McpConfigFile,
  parsePromptTokens,
  readSkillStateAt,
  SkillStateStore,
  SkillsLoaderRuntime,
} from '@shanhai/plugins';

import {
  ensureBrowserServer,
  loadMcpConfig,
  resolveBrowserHostLaunch,
  saveMcpConfig,
} from './mcp-config.ts';

// ─── 1. Skills 装配 ──────────────────────────────────────────────────────

export interface SkillsWiring {
  /** 注入 bootstrapRuntime 的 skillClassifier（duck-type：matchTrigger + activate） */
  classifier: SkillsLoaderRuntime;
  /** 注入 bootstrapRuntime 的 skillCatalog（每轮现取） */
  catalog: () => ReturnType<SkillsLoaderRuntime['catalogForInjection']>;
  /** 注入 bootstrapRuntime 的 skills（ctx.services.skills） */
  handle: SkillsLoaderRuntime;
  /** 用户级技能根（受信任写根）—— create_skill(scope=user) 写入免审核 */
  trustedWriteRoots: string[];
  /** 用户级技能根（受信任读根）—— read_file / grep 读技能资源不再越界弹窗 */
  additionalRoots: string[];
  /** 已扫描到的技能名（诊断用） */
  scanned: string[];
}

/**
 * 按桌面端同款搜索目录装配 SkillsLoaderRuntime。
 *
 * 搜索目录（defaultDshSearchDirs，低 → 高优先级）：
 *   builtin → ~/.agents/skills → ~/.dsh/skills
 *   → <workspace>/.shanhai/skills → <workspace>/.agents/skills → <workspace>/.dsh/skills
 *
 * stateDir（可选）—— 技能**激活/禁用状态**的读取来源：
 *   状态文件是 <dir>/skills.json。桌面端把状态存在桌面数据目录；
 *   headless 路径的 dataDir 常是隔离目录（如 AgentHub 的 attempt 目录），
 *   那里没有 skills.json → 目录为空 → 模型看不到任何技能。
 *   传入 stateDir 就能读到与桌面端**同一份**激活状态（可见性一致），
 *   而写入仍落在 dataDir（不污染用户的桌面状态）。
 *
 * 失败语义：扫描失败 → 返回 null（不注入 skills，skill 工具不注册），
 *   与桌面端一致（desktop main.ts 捕获异常后返回 null）。
 */
export async function buildSkillsWiring(opts: {
  dataDir: string;
  workspaceRoot: string;
  /** 技能状态读取来源目录（含 skills.json）；缺省 → 环境变量 → dataDir */
  stateDir?: string | null;
}): Promise<SkillsWiring | null> {
  const searchDirs = defaultDshSearchDirs({
    dataDir: opts.dataDir,
    workspaceRoot: opts.workspaceRoot,
  });
  // 状态来源优先级：显式参数 > SHANHAI_SKILL_STATE_DIR 环境变量 > dataDir。
  //   环境变量让外部调用方（AgentHub / serve）无需新增 CLI 开关就能对齐桌面端可见性。
  const stateDir =
    opts.stateDir !== undefined && opts.stateDir !== null
      ? opts.stateDir
      : (process.env['SHANHAI_SKILL_STATE_DIR'] ?? opts.dataDir);
  try {
    const loader = new SkillsLoaderRuntime({
      searchDirs,
      // §19 M4-09：激活 / 禁用状态持久化到 <dataDir>/skills.json
      //   —— 与桌面端共用同一份状态文件，同一技能在 GUI 与 CLI 下的可见性一致。
      dataDir: opts.dataDir,
      // 状态真值可来自别处（见 stateDir 说明）；写回仍落 dataDir。
      state: new SkillStateStore(readSkillStateAt(stateDir)),
    });
    const loaded = await loader.scan();
    const userDirs = searchDirs.filter((d) => d.origin === 'user');
    return {
      classifier: loader,
      catalog: () => loader.catalogForInjection(),
      handle: loader,
      trustedWriteRoots: userDirs.map((d) => d.path),
      additionalRoots: userDirs
        .filter((d) => !opts.workspaceRoot || !d.path.startsWith(opts.workspaceRoot))
        .map((d) => d.path),
      scanned: loaded.map((s) => s.name),
    };
  } catch {
    // §0.1 hard rule 10：skills 装配失败不阻塞 run（能力降级，不功能失败）
    return null;
  }
}

// ─── 2. MCP 装配 ─────────────────────────────────────────────────────────

export interface McpWiring {
  bridge: McpBridge | null;
  /** 已挂到工具注册表的 MCP 工具数 */
  attachedTools: number;
  /** 人类可读摘要（进 ndjson 事件） */
  summary: string;
}

/**
 * 读 mcp.json → connectAll → attachToRegistry（§9.5 规则 4）。
 *
 * 与桌面端同型：MCP 工具挂到 toolRegistry 后，模型即可调用。
 * 任一环节失败都不阻塞内核（§9.5 规则 4），仅返回错误摘要。
 *
 * 与 run 路径的历史差异：run 路径会先确保 Browser Host 在册（ADR-0090），
 * 这里保留同样行为 —— 保证 CLI 与桌面端看到同一批 MCP server。
 */
export async function attachMcpTools(opts: {
  runtime: RuntimeHandle;
  printEvent: (kind: string, data: unknown) => void;
  /** 是否自动注入 Browser Host（vitest 下应关闭） */
  ensureBrowser?: boolean;
  /** 是否真实连接 MCP server 并挂载工具（vitest 下应关闭） */
  connect?: boolean;
}): Promise<McpWiring> {
  // vitest 环境不连真实 MCP server：connectAll 会 spawn 子进程（stdio transport），
  //   在并行单测里既拖慢又可能超时（基线：改动前测试从不拉起 MCP 子进程）。
  const mayConnect = opts.connect !== false && process.env['VITEST'] === undefined;
  let mcpCfg: McpConfigFile = loadMcpConfig();
  let browserSummary = 'browser:test-skip';
  if (opts.ensureBrowser === true) {
    const ensuredBrowser = ensureBrowserServer(
      mcpCfg,
      resolveBrowserHostLaunch({ isElectron: false }),
    );
    if (ensuredBrowser.changed) {
      try {
        saveMcpConfig(ensuredBrowser.config);
        mcpCfg = ensuredBrowser.config;
        browserSummary = ensuredBrowser.reason === 'updated' ? 'browser:updated' : 'browser:seeded';
      } catch (e) {
        opts.printEvent('mcp.browser', { status: 'seed-failed', message: (e as Error).message });
        browserSummary = 'browser:seed-failed';
      }
    } else {
      browserSummary =
        ensuredBrowser.reason === 'no-launch' ? 'browser:no-entry' : 'browser:present';
    }
  }

  let bridge: McpBridge | null = null;
  let attachedTools = 0;
  let summary = `mcp:skipped (no mcp.json); ${browserSummary}`;
  if (!mayConnect) {
    summary = `mcp:test-skip; ${browserSummary}`;
  } else if (mcpCfg.servers.length > 0) {
    try {
      bridge = new McpBridge();
      const conns = await bridge.connectAll(mcpCfg.servers);
      attachedTools = bridge.attachToRegistry(opts.runtime.toolRegistry);
      const ok = conns.filter((c) => c.status === 'connected').length;
      summary = `mcp:${ok}/${mcpCfg.servers.length} connected, ${attachedTools} tools attached; ${browserSummary}`;
    } catch (e) {
      bridge = null;
      summary = `mcp:error ${(e as Error).message}; ${browserSummary}`;
    }
  }
  opts.printEvent('mcp.boot', { summary, attachedTools });
  return { bridge, attachedTools, summary };
}

// ─── 3. MCP prompt 前缀解析（§9.5 规则 6）────────────────────────────────
//
//   从 program.ts 抽出，供 run 与 serve 共用；program.ts 保留 re-export
//   （program.test.ts 直接 import 自 program.ts）。

const MCP_PROMPT_PREFIX_RE = /^\/?mcp__([a-zA-Z0-9_-]+)__([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/;

/** 只取 bridge 上需要的两个方法（duck-type；便于单测注入 fake） */
export interface McpPromptSourceLike {
  listPrompts(serverId: string): Promise<
    Array<{
      name: string;
      description?: string;
      arguments?: Array<{ name: string; required?: boolean; description?: string }>;
    }>
  >;
  getPrompt(
    serverId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ description?: string; messages: Array<{ role: string; content: unknown }> } | null>;
}

export type McpPromptResolution =
  | { kind: 'resolved'; text: string; serverId: string; promptName: string }
  | { kind: 'not_found'; serverId: string; promptName: string };

export async function resolveMcpPromptPrefix(
  rawPrompt: string,
  bridge: McpPromptSourceLike,
  cfg: { servers: ReadonlyArray<{ id: string }> },
): Promise<McpPromptResolution | null> {
  const m = MCP_PROMPT_PREFIX_RE.exec(rawPrompt.trim());
  if (m === null) return null;
  const serverId = m[1] ?? '';
  const promptName = m[2] ?? '';
  const tokens = (m[3] ?? '').split(/\s+/).filter((t) => t.length > 0);

  if (!cfg.servers.some((s) => s.id === serverId)) {
    return { kind: 'not_found', serverId, promptName };
  }

  let declared: Array<{ name: string; required: boolean; description: string }> = [];
  try {
    const prompts = await bridge.listPrompts(serverId);
    const found = prompts.find((p) => p.name === promptName);
    declared = (found?.arguments ?? []).map((a) => ({
      name: a.name,
      required: a.required === true,
      description: a.description ?? '',
    }));
  } catch {
    // listPrompts 失败 → 空声明集合；仍尝试 getPrompt（§0.1 硬规则 10）
  }

  const args = parsePromptTokens(tokens, declared);
  const result = await bridge.getPrompt(serverId, promptName, args);
  if (result === null) return { kind: 'not_found', serverId, promptName };

  const body = result.messages
    .map((msg) => {
      const c = msg.content;
      if (typeof c === 'object' && c !== null && 'text' in c) {
        return `[${msg.role}] ${String((c as { text: unknown }).text)}`;
      }
      return `[${msg.role}] ${JSON.stringify(c)}`;
    })
    .join('\n\n');
  const describe = formatDescribe({ description: result.description });
  return {
    kind: 'resolved',
    text: describe.length > 0 ? `${describe}\n\n${body}` : body,
    serverId,
    promptName,
  };
}
