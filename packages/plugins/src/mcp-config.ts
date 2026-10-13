// SPEC §9.5 / §19 M4-04 — MCP 配置持久化模块
//   - 路径约定：默认 ~/.shanhai/mcp.json；环境变量 SHANHAI_MCP_CONFIG_PATH 可覆盖
//   - 与 shanhai config（~/.shanhai/config.json）独立，但落盘风格一致（version + 顶层字段）
//   - 数据形态：{ version, servers: McpServerConfig[] }
//   - shanhai mcp {list, add, remove, doctor, call} 均经本模块读写
//   - 写盘用 atomic 风格：先写 tmp，再 rename —— 但 stdio fs 在 Windows rename 易 EPERM，
//     这里简单覆盖（§9.5 规则 4：MCP 启动失败不阻塞内核；用户可见的写失败也容忍）
//
// §9.5：每个 server 配置字段（id / transport / command / args / env / enabled / timeoutMs /
//   autoApprove / toolAllowlist / toolDenylist / permissionTierOverride）。SSE / streamable_http
//   留待 H-2；本卡只落 transport=stdio。
//
// §19 M4-04 / ADR-0062：本模块从 packages/cli 迁到 packages/plugins —— desktop 不能依赖 cli（§3.2 同层规则），
//   但 desktop / IPC router 都需要直接读写 MCP 配置。CLI 子命令（shanhai mcp {list,add,...}）仍走此模块，cli 包 re-export。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { McpServerConfig, McpTransport, PermissionTier } from '@shanhai/contracts';

export const MCP_CONFIG_VERSION = 1 as const;

export interface McpConfigFile {
  version: typeof MCP_CONFIG_VERSION;
  servers: McpServerConfig[];
}

// ─── 路径解析 ──────────────────────────────────────
// CLI 传统路径：环境变量 SHANHAI_MCP_CONFIG_PATH 优先；否则 ~/.shanhai/mcp.json
export function mcpConfigPath(): string {
  const fromEnv = process.env['SHANHAI_MCP_CONFIG_PATH'];
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv);
  return join(homedir(), '.shanhai', 'mcp.json');
}

// §19 M4-04 / ADR-0062：显式 dataDir 路径解析（desktop / IPC 调用）。
//   优先于环境变量，保证多 desktop 实例 / headless 都拿到唯一路径。
export function resolveMcpConfigPath(dataDir: string): string {
  return join(dataDir, 'mcp.json');
}

// ─── 默认（空）配置 ──────────────────────────────────────
export function defaultMcpConfig(): McpConfigFile {
  return { version: MCP_CONFIG_VERSION, servers: [] };
}

// ─── 读取：不存在 / 解析失败 → 兜底默认（与 shanhai config 同策略） ──────
// CLI 兼容：环境变量 / ~/.shanhai/mcp.json
export function loadMcpConfig(): McpConfigFile {
  return loadMcpConfigAt(mcpConfigPath());
}

// §19 M4-04 / ADR-0062：显式 dataDir 读取（desktop / IPC 调用）。
//   dataDir 必传；不允许既用这个变量又用环境变量。
export function loadMcpConfigAt(dataDir: string): McpConfigFile {
  const path = resolveMcpConfigPath(dataDir);
  return loadMcpConfigFromPath(path);
}

function loadMcpConfigFromPath(path: string): McpConfigFile {
  if (!existsSync(path)) return defaultMcpConfig();
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    return normalizeMcpConfig(raw);
  } catch {
    return defaultMcpConfig();
  }
}

// ─── 写入：保证目录存在；atomic 风格（先 tmp 再 rename） ──────
// CLI 兼容：环境变量 / ~/.shanhai/mcp.json
export function saveMcpConfig(cfg: McpConfigFile): void {
  saveMcpConfigAt(mcpConfigPath(), cfg);
}

// §19 M4-04 / ADR-0062：显式 dataDir 写入（desktop / IPC 调用）。
export function saveMcpConfigAt(dataDir: string, cfg: McpConfigFile): void {
  const path = resolveMcpConfigPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`, 'utf-8');
}

// ─── CRUD 辅助 ──────────────────────────────────────
export function findServer(cfg: McpConfigFile, id: string): McpServerConfig | undefined {
  return cfg.servers.find((s) => s.id === id);
}

export function upsertServer(cfg: McpConfigFile, server: McpServerConfig): McpConfigFile {
  const idx = cfg.servers.findIndex((s) => s.id === server.id);
  const servers = [...cfg.servers];
  if (idx >= 0) servers[idx] = server;
  else servers.push(server);
  return { version: MCP_CONFIG_VERSION, servers };
}

export function removeServer(cfg: McpConfigFile, id: string): McpConfigFile {
  return {
    version: MCP_CONFIG_VERSION,
    servers: cfg.servers.filter((s) => s.id !== id),
  };
}

// ─── 输入构造（CLI 友好） ──────────────────────────────────────
export interface BuildServerInput {
  id: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  enabled: boolean;
  timeoutMs: number;
  autoApprove: boolean;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  permissionTierOverride?: PermissionTier;
  transport?: McpTransport;
  url?: string;
  headers?: Record<string, string>;
}

export function buildServerConfig(input: BuildServerInput): McpServerConfig {
  const args = input.args ?? [];
  const out: McpServerConfig = {
    id: input.id,
    transport: input.transport ?? 'stdio',
    enabled: input.enabled,
    timeoutMs: input.timeoutMs,
    autoApprove: input.autoApprove,
  };
  if (input.command.length > 0) out.command = input.command;
  if (input.url !== undefined && input.url.length > 0) out.url = input.url;
  if (args.length > 0) out.args = args;
  if (input.env !== undefined && Object.keys(input.env).length > 0) out.env = input.env;
  if (input.headers !== undefined && Object.keys(input.headers).length > 0) {
    out.headers = input.headers;
  }
  if (input.toolAllowlist !== undefined && input.toolAllowlist.length > 0) {
    out.toolAllowlist = input.toolAllowlist;
  }
  if (input.toolDenylist !== undefined && input.toolDenylist.length > 0) {
    out.toolDenylist = input.toolDenylist;
  }
  if (input.permissionTierOverride !== undefined) {
    out.permissionTierOverride = input.permissionTierOverride;
  }
  return out;
}

// ─── 校验 + 标准化（不可信 JSON → 合法 McpConfigFile） ──────────────────
function normalizeMcpConfig(raw: unknown): McpConfigFile {
  if (typeof raw !== 'object' || raw === null) return defaultMcpConfig();
  const obj = raw as Partial<McpConfigFile>;
  const serversRaw = Array.isArray(obj.servers) ? obj.servers : [];
  const servers: McpServerConfig[] = [];
  for (const s of serversRaw) {
    const norm = normalizeServer(s);
    if (norm !== null) servers.push(norm);
  }
  return { version: MCP_CONFIG_VERSION, servers };
}

function normalizeServer(raw: unknown): McpServerConfig | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Partial<McpServerConfig> & {
    toolAllowlist?: unknown;
    toolDenylist?: unknown;
    env?: unknown;
    args?: unknown;
    headers?: unknown;
    url?: unknown;
  };
  if (typeof o.id !== 'string' || o.id.length === 0) return null;
  const transport = normalizeTransport(o.transport);
  if (!validateTransportRequirements(o, transport)) return null;
  const out: McpServerConfig = {
    id: o.id,
    transport,
    enabled: o.enabled !== false,
    timeoutMs: typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? o.timeoutMs : 30000,
    autoApprove: o.autoApprove === true,
  };
  applyOptionalString(out, 'command', o.command);
  applyOptionalString(out, 'url', o.url);
  attachOptionalStringArray(out, 'args', normalizeStringArray(o.args));
  const env = normalizeEnvMaybe(o.env);
  if (env !== null) out.env = env;
  const headers = normalizeHeadersMaybe(o.headers);
  if (headers !== null) out.headers = headers;
  attachOptionalStringArray(out, 'toolAllowlist', normalizeStringArray(o.toolAllowlist));
  attachOptionalStringArray(out, 'toolDenylist', normalizeStringArray(o.toolDenylist));
  const override = normalizePermissionTier(o.permissionTierOverride);
  if (override !== undefined) out.permissionTierOverride = override;
  return out;
}

function validateTransportRequirements(
  o: { command?: unknown; url?: unknown },
  transport: McpTransport,
): boolean {
  if (transport === 'stdio') {
    return typeof o.command === 'string' && o.command.length > 0;
  }
  return typeof o.url === 'string' && o.url.length > 0;
}

function applyOptionalString(out: McpServerConfig, key: 'command' | 'url', raw: unknown): void {
  if (typeof raw === 'string' && raw.length > 0) {
    out[key] = raw;
  }
}

function normalizeTransport(raw: unknown): McpTransport {
  if (raw === 'sse' || raw === 'streamable_http') return raw;
  return 'stdio';
}

function attachOptionalStringArray(
  out: McpServerConfig,
  key: 'args' | 'toolAllowlist' | 'toolDenylist',
  value: string[] | null,
): void {
  if (value === null || value.length === 0) return;
  out[key] = value;
}

function normalizeStringArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (!raw.every((a) => typeof a === 'string')) return null;
  return raw as string[];
}

function normalizeEnvMaybe(raw: unknown): Record<string, string> | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'object' || raw === null) return null;
  return normalizeEnv(raw);
}

function normalizeHeadersMaybe(raw: unknown): Record<string, string> | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'object' || raw === null) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizePermissionTier(raw: unknown): PermissionTier | undefined {
  if (
    raw === 'read' ||
    raw === 'write' ||
    raw === 'destructive' ||
    raw === 'network' ||
    raw === 'execute'
  ) {
    return raw;
  }
  return undefined;
}

function normalizeEnv(raw: unknown): Record<string, string> {
  if (typeof raw !== 'object' || raw === null) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

// 给 CLI 输出用：把绝对 / 相对路径信息拼出来（不一定落地）
export function describeServer(s: McpServerConfig): {
  serverId: string;
  transport: string;
  command: string;
  args: string[];
  url: string;
  headerCount: number;
  envCount: number;
  enabled: boolean;
  timeoutMs: number;
  autoApprove: boolean;
  toolAllowCount: number;
  toolDenyCount: number;
  hasPermissionOverride: boolean;
} {
  return {
    serverId: s.id,
    transport: s.transport,
    command: s.command ?? '(none)',
    args: s.args ?? [],
    url: s.url ?? '(none)',
    headerCount: s.headers ? Object.keys(s.headers).length : 0,
    envCount: s.env ? Object.keys(s.env).length : 0,
    enabled: s.enabled,
    timeoutMs: s.timeoutMs,
    autoApprove: s.autoApprove,
    toolAllowCount: s.toolAllowlist?.length ?? 0,
    toolDenyCount: s.toolDenylist?.length ?? 0,
    hasPermissionOverride: s.permissionTierOverride !== undefined,
  };
}

// 内部 helper：把当前进程 cwd / 环境路径放进 command 解析。Windows / Unix 通用 split
export function splitCommand(cmd: string): { command: string; args: string[] } {
  const tokens: string[] = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (ch === ' ' && !inQuote) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  const command = tokens[0] ?? cmd;
  const args = tokens.slice(1);
  if (command.length > 0 && !isAbsolute(command)) {
    return { command: resolve(process.cwd(), command), args };
  }
  return { command, args };
}
