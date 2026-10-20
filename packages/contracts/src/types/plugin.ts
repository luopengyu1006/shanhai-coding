// SPEC §9.5 / §9.6 / §9.7 / §9.8 / §19 M4-05~M4-10 — 插件 / MCP / Hooks / Skills 类型定义
//   所有 interface 在此定义；plugins 包负责实现。
//
//   §9.5 McpServerConfig / McpBridge
//   §9.6 PluginManifest / ShanhaiPlugin / PluginHost
//   §9.7 HookPoint / HookHandler / HookRegistry
//   §9.8 SkillDefinition / SlashCommand

import type { AgentEvent } from './agent-event.ts';
import type { IsoTimestamp, RunId, SessionId } from './ids.ts';
import type { LlmRequest, LlmStreamChunk } from './llm.ts';
import type { Message } from './message.ts';
import type { PermissionTier } from './permission.ts';
import type { ToolManifest, ToolProgressEventPayload } from './tool.ts';

// ─── 9.5 MCP 集成 ──────────────────────────────────
export type McpTransport = 'stdio' | 'sse' | 'streamable_http';

export interface McpServerConfig {
  id: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  permissionTierOverride?: PermissionTier;
  timeoutMs: number;
  autoApprove: boolean;
}

export type McpServerStatus = 'connecting' | 'connected' | 'error' | 'disabled' | 'reconnecting';

export interface McpConnection {
  id: string;
  serverId: string;
  status: McpServerStatus;
  connectedAt?: IsoTimestamp;
  errorMessage?: string;
  tools: ToolManifest[];
  // H-3 / ADR-0030：MCP server 暴露的 prompts 列表（§9.5 规则 6 + §9.8 斜杠命令映射）
  prompts?: McpPromptInfo[];
}

export interface McpServerStatusEntry {
  id: string;
  status: McpServerStatus;
  toolCount: number;
  connectedAt?: IsoTimestamp;
  errorMessage?: string;
}

export interface McpToolHints {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
  hints?: McpToolHints;
}

export interface McpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptInfo {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; required: boolean; description?: string }>;
}

// ─── 9.6 本地插件 ──────────────────────────────────
export interface PluginManifest {
  name: string;
  version: string;
  displayName: string;
  description: string;
  entry: string;
  permissions: PermissionTier[];
  capabilities: string[];
  minHostVersion: string;
  configSchema?: Record<string, unknown>;
}

export type PluginTrustState = 'untrusted' | 'trusted' | 'revoked';

export interface PluginTrustRecord {
  name: string;
  state: PluginTrustState;
  grantedPermissions: PermissionTier[];
  grantedAt?: IsoTimestamp;
  revokedAt?: IsoTimestamp;
  manifestHash: string;
}

export type PluginState = 'loading' | 'loaded' | 'error' | 'disabled' | 'reloading';

export interface PluginInfo {
  name: string;
  version: string;
  state: PluginState;
  trustState: PluginTrustState;
  permissions: PermissionTier[];
  errorMessage?: string;
}

export type PluginOrigin = 'builtin' | 'mcp' | 'plugin' | 'skill';

export type MemoryBackendKind = 'sqlite' | 'json' | 'plugin';

export interface MemoryBackend {
  kind: MemoryBackendKind;
  name: string;
  recall?(query: string): Promise<Array<{ id: string; content: string; score: number }>>;
  write?(entry: { content: string; tags?: string[] }): Promise<{ id: string }>;
}

export interface PluginServices {
  logger: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
  };
  config: Record<string, unknown>;
  metrics: { record(name: string, value: number, tags?: Record<string, string>): void };
  artifacts: {
    get(id: string): Promise<{ content: string } | null>;
    put(content: string, mimeType: string): Promise<{ id: string }>;
  };
}

export interface PluginHost {
  registerTool(
    tool: ToolManifest & {
      origin: 'plugin';
      execute: (input: unknown, ctx: unknown) => Promise<unknown>;
    },
  ): void;
  registerHook(point: HookPoint, fn: HookHandler<HookPoint>): void;
  registerSkill(skill: SkillDefinition): void;
  registerProvider(provider: {
    id: string;
    name: string;
    chat(req: LlmRequest): AsyncIterable<LlmStreamChunk>;
  }): void;
  registerMemoryBackend(backend: MemoryBackend): void;
  getConfig(): Readonly<Record<string, unknown>>;
  getServices(): Readonly<PluginServices>;
  hostVersion: string;
}

// ─── 9.7 Hooks / 中间件 ───────────────────────────
export type HookPoint =
  | 'session.start'
  | 'session.end'
  | 'run.start'
  | 'run.end'
  | 'prompt.build.before'
  | 'prompt.build.after'
  | 'llm.request.before'
  | 'llm.response.after'
  | 'tool.call.before'
  | 'tool.call.after'
  | 'tool.call.error'
  | 'context.compact.before'
  | 'context.compact.after'
  | 'permission.request'
  | 'permission.decide'
  | 'memory.write'
  | 'memory.recall'
  | 'file.write.before'
  | 'file.write.after'
  | 'command.exec.before'
  | 'command.exec.after'
  | 'error';

export const ALL_HOOK_POINTS: readonly HookPoint[] = [
  'session.start',
  'session.end',
  'run.start',
  'run.end',
  'prompt.build.before',
  'prompt.build.after',
  'llm.request.before',
  'llm.response.after',
  'tool.call.before',
  'tool.call.after',
  'tool.call.error',
  'context.compact.before',
  'context.compact.after',
  'permission.request',
  'permission.decide',
  'memory.write',
  'memory.recall',
  'file.write.before',
  'file.write.after',
  'command.exec.before',
  'command.exec.after',
  'error',
];

export interface HookControl {
  abort(reason: string): never;
  skip(): void;
  log(level: string, msg: string): void;
}

export type HookResult<K extends HookPoint> =
  | { action: 'continue' }
  | { action: 'continue'; payload: HookPayload[K] }
  | { action: 'block'; reason: string; userMessage?: string }
  | { action: 'replace'; result: unknown };

export type HookPayload = {
  'session.start': { sessionId: SessionId; workspaceRoot: string };
  'session.end': { sessionId: SessionId };
  'run.start': { sessionId: SessionId; runId: RunId; trigger: string };
  'run.end': { sessionId: SessionId; runId: RunId; status: string };
  'prompt.build.before': { sessionId: SessionId; messages: Message[] };
  'prompt.build.after': { sessionId: SessionId; messages: Message[]; tokens: number };
  'llm.request.before': { sessionId: SessionId; request: LlmRequest };
  'llm.response.after': { sessionId: SessionId; chunks: LlmStreamChunk[] };
  'tool.call.before': {
    sessionId: SessionId;
    toolName: string;
    args: unknown;
    toolCallId: string;
  };
  'tool.call.after': {
    sessionId: SessionId;
    toolName: string;
    toolCallId: string;
    result: unknown;
    durationMs: number;
  };
  'tool.call.error': { sessionId: SessionId; toolName: string; toolCallId: string; error: Error };
  'context.compact.before': { sessionId: SessionId; fromLevel: number; toLevel: number };
  'context.compact.after': { sessionId: SessionId; tokensSaved: number };
  'permission.request': { sessionId: SessionId; toolName: string; tier: PermissionTier };
  'permission.decide': {
    sessionId: SessionId;
    toolName: string;
    decision: 'allow' | 'deny';
  };
  'memory.write': { sessionId: SessionId; entryId: string; content: string };
  'memory.recall': { sessionId: SessionId; query: string; resultIds: string[] };
  'file.write.before': { path: string; content: string };
  'file.write.after': { path: string; bytes: number };
  'command.exec.before': { command: string; cwd?: string };
  'command.exec.after': { command: string; exitCode: number; durationMs: number };
  error: { sessionId?: SessionId; error: Error; event?: AgentEvent };
};

export type HookHandler<K extends HookPoint = HookPoint> = (
  payload: HookPayload[K],
  ctrl: HookControl,
) => Promise<HookResult<K>> | HookResult<K>;

export interface HookRegistration {
  id: string;
  source: string;
  point: HookPoint;
  priority: number;
  handler: HookHandler;
}

export type HookRunOutcome<K extends HookPoint> =
  | { blocked: true; reason: string; userMessage?: string }
  | { blocked: false; payload: HookPayload[K]; replaced?: unknown };

// ─── 9.8 Skills / 斜杠命令 ─────────────────────────
export type SkillOrigin = 'builtin' | 'user' | 'plugin' | 'mcp_prompt';

export interface SkillDefinition {
  name: string;
  displayName: string;
  description: string;
  triggers: string[];
  instructions: string;
  files?: string[];
  allowedTools?: string[];
  whenNotToUse?: string;
  /** 何时使用（DSH whenToUse；仅作提示，不参与硬匹配） */
  whenToUse?: string;
  /** DSH disable-model-invocation：true 时模型不能主动加载，只能用户手动触发 */
  disableModelInvocation?: boolean;
  /** DSH user-invocable：false 时不出现在斜杠命令列表，也不允许手动触发 */
  userInvocable?: boolean;
  origin: SkillOrigin;
}

export interface SkillFrontmatter {
  name: string;
  displayName: string;
  description: string;
  triggers?: string[];
  whenNotToUse?: string;
  whenToUse?: string;
  allowedTools?: string[];
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
}

export type SlashCommandKind = 'prompt' | 'builtin' | 'skill';

// M4-11：§14.6 全部 16 个内置 builtinAction 枚举（路由层契约）。
// 各 builtin 的实际 handler 由 plugins 包 SlashCommandHandlerPort 实现。
export type BuiltinSlashAction =
  | 'clear'
  | 'compact'
  | 'model'
  | 'budget'
  | 'rollback'
  | 'memory'
  | 'status'
  | 'fork'
  | 'label'
  | 'export'
  | 'import'
  | 'yolo'
  | 'budget-set'
  | 'memory-list'
  | 'skill'
  | 'help';

export interface SlashCommand {
  name: string;
  description: string;
  args: Array<{ name: string; required: boolean; description: string }>;
  kind: SlashCommandKind;
  template?: string;
  skillName?: string;
  builtinAction?: BuiltinSlashAction;
}

// §19 M4-11 / ADR-0054 — slash command invoke 返回值（contracts canonical）
//   plugins 包只负责实现；IPC envelope 复用此 shape
export interface SlashCommandHandlerResult {
  /** 给用户看的文本（CLI 直接打印；UI 在输入框附近提示） */
  text: string;
  /** 可选：触发副作用事件（renderer 刷新对应 panel） */
  refresh?: 'memory' | 'session' | 'budget' | 'config' | null;
  /** 可选：弹出 UI（modal / confirm） */
  prompt?: 'confirm_yolo' | 'pick_session' | 'pick_memory' | null;
}

export type SlashCommandHandler = (
  cmd: SlashCommand,
  args: readonly string[],
) => Promise<SlashCommandHandlerResult>;

// ─── 工具调用事件载荷 ──────────────────────────────
export type { ToolProgressEventPayload };
