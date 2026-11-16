// §remote-v1 — 远程配置读取（desktop 与 CLI daemon 共用）。
//
//   <dataDir>/remote.json 只存 appSecretRef；真实 app_secret 在 secrets.enc
//   （SecretStore，AES-256-GCM）。这样配置文件可以安全地进版本控制 / 截图分享。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createLocalSecretStore } from '@shanhai/guard';
import type { RemoteFeishuSettings, RemoteProjectConfig } from './types.ts';

export const REMOTE_SETTINGS_FILE = 'remote.json';
export const DEFAULT_APP_SECRET_REF = 'feishu.appSecret';
/** 桌面端会话用过的目录自动登记在这里（不写 remote.json，避免和设置页互相覆盖）。 */
const AUTO_PROJECTS_FILE = 'remote.projects.json';
/** 入口卡 message_id / 上次使用的项目等轻量 UI 状态。 */
const UI_STATE_FILE = 'remote.ui.json';
const MAX_AUTO_PROJECTS = 20;

export interface RemoteUiState {
  /** 上次成功建会话用的项目别名（`/new <任务>` 省略别名时优先用它） */
  lastProjectAlias: string | null;
  /** 同步群里的「新建会话」入口卡片（桥重启时原地更新，不重复发） */
  entryCard: { chatId: string; messageId: string } | null;
}

interface AutoProjectRecord extends RemoteProjectConfig {
  updatedAt: string;
}

/** 超时默认值（load / 设置页 / 保存共用同一份，避免两处漂移）。 */
export const REMOTE_DEFAULTS = {
  askUserTimeoutMs: 24 * 60 * 60 * 1000,
  permissionTimeoutMs: 30 * 60 * 1000,
  progressUpdateMs: 1_200,
} as const;

export interface RemoteSettingsFile {
  enabled?: boolean;
  appId?: string;
  appSecretRef?: string;
  allowedOpenIds?: string[];
  projects?: Array<{ alias?: string; label?: string; workspaceRoot?: string }>;
  defaultProject?: string | null;
  askUserTimeoutMs?: number;
  permissionTimeoutMs?: number;
  progressUpdateMs?: number;
  allowSessionScope?: boolean;
  groupMode?: 'topic' | 'off';
  historyExportFormat?: 'markdown';
  /** 桌面端新建会话时自动同步话题的飞书群 chat_id */
  sessionSyncChatId?: string;
  streamMode?: 'off' | 'summary';
  allowBroadScope?: boolean;
  /** run 结果里的图片 / 视频是否作为飞书媒体消息下发（缺省 = true）。 */
  deliverMedia?: boolean;
}

export interface LoadedRemoteSettings {
  settings: RemoteFeishuSettings | null;
  reason: string | null;
  filePath: string;
}

export async function loadRemoteSettings(dataDir: string): Promise<LoadedRemoteSettings> {
  const filePath = join(dataDir, REMOTE_SETTINGS_FILE);
  if (!existsSync(filePath)) {
    return { settings: null, reason: `未找到 ${REMOTE_SETTINGS_FILE}`, filePath };
  }
  let raw: RemoteSettingsFile;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf-8')) as RemoteSettingsFile;
  } catch (e) {
    return { settings: null, reason: `解析失败：${(e as Error).message}`, filePath };
  }
  if (raw.enabled !== true) {
    return { settings: null, reason: 'remote.enabled=false', filePath };
  }
  const appId = String(raw.appId ?? '').trim();
  if (appId.length === 0) return { settings: null, reason: '缺少 appId', filePath };
  const appSecretRef = String(raw.appSecretRef ?? DEFAULT_APP_SECRET_REF);
  const secret = await readSecret(dataDir, appSecretRef);
  if (secret === null || secret.length === 0) {
    return {
      settings: null,
      reason: `缺少 app_secret（SecretStore 键 ${appSecretRef}）`,
      filePath,
    };
  }
  const projects = mergeProjects(normalizeProjects(raw.projects), readAutoProjects(dataDir));
  if (projects.length === 0) return { settings: null, reason: 'projects 为空', filePath };
  const allowedOpenIds = (raw.allowedOpenIds ?? []).filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  );
  if (allowedOpenIds.length === 0) {
    return { settings: null, reason: 'allowedOpenIds 为空（fail-closed）', filePath };
  }
  const settings: RemoteFeishuSettings = {
    enabled: true,
    appId,
    appSecret: secret,
    allowedOpenIds,
    projects,
    defaultProject: resolveDefaultProject(raw.defaultProject, projects, dataDir),
    askUserTimeoutMs: positive(raw.askUserTimeoutMs, REMOTE_DEFAULTS.askUserTimeoutMs),
    permissionTimeoutMs: positive(raw.permissionTimeoutMs, REMOTE_DEFAULTS.permissionTimeoutMs),
    progressUpdateMs: positive(raw.progressUpdateMs, REMOTE_DEFAULTS.progressUpdateMs),
    allowSessionScope: raw.allowSessionScope !== false,
    groupMode: raw.groupMode === 'off' ? 'off' : 'topic',
    historyExportFormat: 'markdown',
    sessionSyncChatId:
      typeof raw.sessionSyncChatId === 'string' && raw.sessionSyncChatId.trim().length > 0
        ? raw.sessionSyncChatId.trim()
        : null,
    streamMode: raw.streamMode === 'off' ? 'off' : 'summary',
    allowBroadScope: raw.allowBroadScope === true,
    deliverMedia: raw.deliverMedia !== false,
  };
  return { settings, reason: null, filePath };
}

export async function saveRemoteAppSecret(
  dataDir: string,
  value: string,
  ref = DEFAULT_APP_SECRET_REF,
): Promise<void> {
  const store = createLocalSecretStore(join(dataDir, 'secrets.enc'), secretPassword());
  await store.set(ref, value, 'global');
}

export async function hasRemoteAppSecret(
  dataDir: string,
  ref = DEFAULT_APP_SECRET_REF,
): Promise<boolean> {
  const value = await readSecret(dataDir, ref);
  return value !== null && value.length > 0;
}

/** 读原始配置文件（不校验、不解密），供设置页回显。文件不存在时返回空对象。 */
export function readRemoteSettingsFile(dataDir: string): {
  file: RemoteSettingsFile;
  exists: boolean;
  filePath: string;
} {
  const filePath = join(dataDir, REMOTE_SETTINGS_FILE);
  if (!existsSync(filePath)) return { file: {}, exists: false, filePath };
  try {
    return {
      file: JSON.parse(readFileSync(filePath, 'utf-8')) as RemoteSettingsFile,
      exists: true,
      filePath,
    };
  } catch {
    return { file: {}, exists: true, filePath };
  }
}

export interface SaveRemoteSettingsInput {
  enabled: boolean;
  appId: string;
  /** 非空字符串 = 覆盖 SecretStore 中的值；null = 清除；undefined = 保留原值。 */
  appSecret?: string | null;
  allowedOpenIds: string[];
  projects: RemoteProjectConfig[];
  defaultProject: string | null;
  askUserTimeoutMs: number;
  permissionTimeoutMs: number;
  progressUpdateMs: number;
  allowSessionScope: boolean;
  groupMode: 'topic' | 'off';
  sessionSyncChatId?: string | null;
  streamMode?: 'off' | 'summary';
  allowBroadScope?: boolean;
  deliverMedia?: boolean;
}

/**
 * 写 remote.json（app_secret 只进 SecretStore，永不落 json）。
 *   appSecretRef 沿用已有配置（默认 feishu.appSecret），保证 CLI / 设置页互不打断。
 */
export async function saveRemoteSettingsFile(
  dataDir: string,
  input: SaveRemoteSettingsInput,
): Promise<{ filePath: string }> {
  const filePath = join(dataDir, REMOTE_SETTINGS_FILE);
  const current = readRemoteSettingsFile(dataDir).file;
  const appSecretRef =
    typeof current.appSecretRef === 'string' && current.appSecretRef.length > 0
      ? current.appSecretRef
      : DEFAULT_APP_SECRET_REF;

  if (typeof input.appSecret === 'string' && input.appSecret.length > 0) {
    await saveRemoteAppSecret(dataDir, input.appSecret, appSecretRef);
  } else if (input.appSecret === null) {
    const store = createLocalSecretStore(join(dataDir, 'secrets.enc'), secretPassword());
    await store.delete(appSecretRef, 'global');
  }

  const payload: RemoteSettingsFile = {
    enabled: input.enabled,
    appId: input.appId,
    appSecretRef,
    allowedOpenIds: input.allowedOpenIds,
    projects: input.projects.map((p) => ({
      alias: p.alias,
      label: p.label,
      workspaceRoot: p.workspaceRoot,
    })),
    defaultProject: input.defaultProject,
    askUserTimeoutMs: input.askUserTimeoutMs,
    permissionTimeoutMs: input.permissionTimeoutMs,
    progressUpdateMs: input.progressUpdateMs,
    allowSessionScope: input.allowSessionScope,
    groupMode: input.groupMode,
    historyExportFormat: 'markdown',
    ...(typeof input.sessionSyncChatId === 'string' && input.sessionSyncChatId.trim().length > 0
      ? { sessionSyncChatId: input.sessionSyncChatId.trim() }
      : {}),
    ...(input.streamMode !== undefined ? { streamMode: input.streamMode } : {}),
    ...(input.allowBroadScope !== undefined ? { allowBroadScope: input.allowBroadScope } : {}),
    ...(input.deliverMedia !== undefined ? { deliverMedia: input.deliverMedia } : {}),
  };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf-8');
  return { filePath };
}

async function readSecret(dataDir: string, ref: string): Promise<string | null> {
  try {
    const store = createLocalSecretStore(join(dataDir, 'secrets.enc'), secretPassword());
    return await store.get(ref, 'global');
  } catch {
    return null;
  }
}

function secretPassword(): string {
  return process.env['SHANHAI_SECRET_PASSWORD'] ?? 'shanhai-local';
}

function normalizeProjects(input: RemoteSettingsFile['projects']): RemoteProjectConfig[] {
  if (!Array.isArray(input)) return [];
  const out: RemoteProjectConfig[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (item === null || typeof item !== 'object') continue;
    const alias = String(item.alias ?? '').trim();
    const workspaceRoot = String(item.workspaceRoot ?? '').trim();
    if (alias.length === 0 || workspaceRoot.length === 0 || seen.has(alias)) continue;
    seen.add(alias);
    out.push({ alias, label: String(item.label ?? alias).trim() || alias, workspaceRoot });
  }
  return out;
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

// ── 自动登记的项目 + 轻量 UI 状态 ─────────────────────────────────────

function comparablePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function sanitizeAlias(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return cleaned.length > 0 ? cleaned : 'project';
}

function uniqueAlias(existing: readonly { alias: string }[], base: string): string {
  const taken = new Set(existing.map((p) => p.alias));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/** 桌面端会话用过的目录 → 自动项目（只读 remote.projects.json，不改 remote.json）。 */
export function readAutoProjects(dataDir: string): RemoteProjectConfig[] {
  const filePath = join(dataDir, AUTO_PROJECTS_FILE);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: RemoteProjectConfig[] = [];
    for (const item of parsed as AutoProjectRecord[]) {
      if (item === null || typeof item !== 'object') continue;
      const alias = String(item.alias ?? '').trim();
      const workspaceRoot = String(item.workspaceRoot ?? '').trim();
      if (alias.length === 0 || workspaceRoot.length === 0) continue;
      out.push({ alias, label: String(item.label ?? alias).trim() || alias, workspaceRoot });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * §remote-auto-project：桌面端新建会话时把工作目录登记成手机端可选项，
 *   手机上就不用记别名、也不用每次手动加项目。超过 20 个按最近使用淘汰。
 */
export function registerAutoProject(
  dataDir: string,
  input: { workspaceRoot: string; label?: string },
): void {
  const root = input.workspaceRoot.trim();
  if (root.length === 0) return;
  const key = comparablePath(root);
  const configured = normalizeProjects(readRemoteSettingsFile(dataDir).file.projects);
  if (configured.some((p) => comparablePath(p.workspaceRoot) === key)) return;
  const filePath = join(dataDir, AUTO_PROJECTS_FILE);
  let existing: AutoProjectRecord[] = [];
  try {
    const parsed = existsSync(filePath)
      ? (JSON.parse(readFileSync(filePath, 'utf-8')) as unknown)
      : [];
    existing = Array.isArray(parsed) ? (parsed as AutoProjectRecord[]) : [];
  } catch {
    existing = [];
  }
  const prev = existing.find((p) => comparablePath(String(p.workspaceRoot ?? '')) === key);
  const base = sanitizeAlias(input.label ?? basename(root));
  const alias = prev?.alias ?? uniqueAlias([...configured, ...existing], base);
  const label = prev?.label ?? (String(input.label ?? '').trim() || alias);
  const next = [
    ...existing.filter((p) => comparablePath(String(p.workspaceRoot ?? '')) !== key),
    { alias, label: label || alias, workspaceRoot: root, updatedAt: new Date().toISOString() },
  ]
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, MAX_AUTO_PROJECTS);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
}

export function readUiState(dataDir: string): RemoteUiState {
  const filePath = join(dataDir, UI_STATE_FILE);
  if (!existsSync(filePath)) return { lastProjectAlias: null, entryCard: null };
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as Partial<RemoteUiState>;
    const card = raw.entryCard;
    return {
      lastProjectAlias:
        typeof raw.lastProjectAlias === 'string' && raw.lastProjectAlias.length > 0
          ? raw.lastProjectAlias
          : null,
      entryCard:
        card !== null &&
        typeof card === 'object' &&
        typeof card.chatId === 'string' &&
        typeof card.messageId === 'string' &&
        card.chatId.length > 0 &&
        card.messageId.length > 0
          ? { chatId: card.chatId, messageId: card.messageId }
          : null,
    };
  } catch {
    return { lastProjectAlias: null, entryCard: null };
  }
}

export function writeUiState(dataDir: string, patch: Partial<RemoteUiState>): void {
  const next: RemoteUiState = { ...readUiState(dataDir), ...patch };
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, UI_STATE_FILE), `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
}

/** 合并人工配置与自动登记项目（按路径去重，人工配置优先）。 */
function mergeProjects(
  configured: RemoteProjectConfig[],
  auto: RemoteProjectConfig[],
): RemoteProjectConfig[] {
  const seen = new Set(configured.map((p) => comparablePath(p.workspaceRoot)));
  const aliases = new Set(configured.map((p) => p.alias));
  const merged = [...configured];
  for (const project of auto) {
    const key = comparablePath(project.workspaceRoot);
    if (seen.has(key)) continue;
    seen.add(key);
    const alias = aliases.has(project.alias) ? `${project.alias}-auto` : project.alias;
    aliases.add(alias);
    merged.push({ ...project, alias });
  }
  return merged;
}

function resolveDefaultProject(
  rawDefault: unknown,
  projects: RemoteProjectConfig[],
  dataDir: string,
): string | null {
  const has = (alias: string): boolean => projects.some((p) => p.alias === alias);
  if (typeof rawDefault === 'string' && rawDefault.length > 0 && has(rawDefault)) return rawDefault;
  const last = readUiState(dataDir).lastProjectAlias;
  if (last !== null && has(last)) return last;
  return projects[0]?.alias ?? null;
}
