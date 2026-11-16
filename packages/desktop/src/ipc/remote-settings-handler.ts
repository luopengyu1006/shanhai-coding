/**
 * §remote-settings — 飞书远程机器人配置（desktop 主进程）。
 *
 *   shanhai.remoteSettings.get     → 读 remote.json（回显用；app_secret 只回 hasAppSecret）
 *   shanhai.remoteSettings.set     → 校验 + 落盘（remote.json + SecretStore）+ 热重启桥
 *   shanhai.remoteSettings.status  → 当前桥运行状态
 *   shanhai.remoteSettings.restart → 手动重启桥（配置未改时也可用）
 *
 * 与 memory / models settings handler 同型：ipcMain.handle 直挂、显式 envelope，
 * 不走 IpcRouter 业务流。
 *
 * 安全不变量：
 *   1) app_secret 只写不读 —— get / set 的返回值里没有明文；
 *   2) 白名单为空时不允许启用（fail-closed，避免"人人可用"）；
 *   3) 启用时必填 appId / 至少一个项目 / 已有或新填 app_secret。
 */
import { existsSync, statSync } from 'node:fs';
import type {
  RemoteProjectView,
  RemoteSettingsSaveParams,
  RemoteSettingsSaveResult,
  RemoteSettingsView,
  RemoteStatusView,
} from '@shanhai/contracts';
import {
  hasRemoteAppSecret,
  loadRemoteSettings,
  REMOTE_DEFAULTS,
  readAutoProjects,
  readRemoteSettingsFile,
  saveRemoteSettingsFile,
} from '@shanhai/remote';

/** main.ts 侧的桥状态快照（attached 由 deps 推导，不在快照里）。 */
export interface RemoteStatusSnapshot {
  running: boolean;
  connected: boolean;
  lastError: string | null;
  allowedUsers: number;
  projects: number;
  boundSessions: number;
  pending: number;
}

export interface RemoteSettingsHandlerDeps {
  dataDir: string;
  /** 远程桥未装配时返回 null */
  status: () => RemoteStatusSnapshot | null;
  /**
   * 「配置已启用但桥未装配」的原因（与 status 独立：未装配时 status 为 null，
   *   但用户仍需要看到为什么没起来）。
   */
  issue?: () => string | null;
  /** 停掉旧桥（若在跑）并按磁盘配置重新装配；返回是否装配成功 */
  restart: () => Promise<{ ok: boolean; error: string | null }>;
}

export interface RemoteSettingsIpc {
  get(): Promise<RemoteSettingsView>;
  set(params: RemoteSettingsSaveParams): Promise<RemoteSettingsSaveResult>;
  status(): RemoteStatusView;
  restart(): Promise<RemoteSettingsSaveResult>;
}

const ASK_USER_MIN_MS = 5 * 60 * 1000;
const ASK_USER_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const PERMISSION_MIN_MS = 60 * 1000;
const PERMISSION_MAX_MS = 24 * 60 * 60 * 1000;
const PROGRESS_MIN_MS = 1_000;
const PROGRESS_MAX_MS = 60_000;

export function attachRemoteSettingsIpc(deps: RemoteSettingsHandlerDeps): RemoteSettingsIpc {
  async function view(): Promise<RemoteSettingsView> {
    const raw = readRemoteSettingsFile(deps.dataDir);
    const loaded = await loadRemoteSettings(deps.dataDir);
    // 人工配置 + 桌面端自动登记的目录（手机端下拉里都能选）
    const projects = mergeAutoProjects(deps.dataDir, normalizeProjects(raw.file.projects));
    const hasSecret = await hasRemoteAppSecret(deps.dataDir, raw.file.appSecretRef);
    const defaultProject =
      (typeof raw.file.defaultProject === 'string' && raw.file.defaultProject.length > 0
        ? raw.file.defaultProject
        : loaded.settings?.defaultProject) ??
      projects[0]?.alias ??
      null;
    return {
      filePath: raw.filePath,
      exists: raw.exists,
      enabled: raw.file.enabled === true,
      appId: typeof raw.file.appId === 'string' ? raw.file.appId : '',
      hasAppSecret: hasSecret,
      allowedOpenIds: normalizeList(raw.file.allowedOpenIds),
      projects,
      defaultProject,
      askUserTimeoutMs: positive(raw.file.askUserTimeoutMs, REMOTE_DEFAULTS.askUserTimeoutMs),
      permissionTimeoutMs: positive(
        raw.file.permissionTimeoutMs,
        REMOTE_DEFAULTS.permissionTimeoutMs,
      ),
      progressUpdateMs: positive(raw.file.progressUpdateMs, REMOTE_DEFAULTS.progressUpdateMs),
      allowSessionScope: raw.file.allowSessionScope !== false,
      groupMode: raw.file.groupMode === 'off' ? 'off' : 'topic',
      sessionSyncChatId:
        typeof raw.file.sessionSyncChatId === 'string' ? raw.file.sessionSyncChatId : '',
      streamMode: raw.file.streamMode === 'off' ? 'off' : 'summary',
      allowBroadScope: raw.file.allowBroadScope === true,
      deliverMedia: raw.file.deliverMedia !== false,
      issue: loaded.reason,
    };
  }

  function status(): RemoteStatusView {
    const snap = deps.status();
    return {
      attached: snap !== null,
      running: snap?.running ?? false,
      connected: snap?.connected ?? false,
      lastError: snap?.lastError ?? null,
      allowedUsers: snap?.allowedUsers ?? 0,
      projects: snap?.projects ?? 0,
      boundSessions: snap?.boundSessions ?? 0,
      pending: snap?.pending ?? 0,
      issue: deps.issue?.() ?? null,
    };
  }

  async function restart(): Promise<RemoteSettingsSaveResult> {
    const result = await deps.restart();
    return {
      settings: await view(),
      status: status(),
      restarted: result.ok,
      error: result.error,
    };
  }

  return {
    get: view,
    status,

    async set(params: RemoteSettingsSaveParams): Promise<RemoteSettingsSaveResult> {
      const enabled = params?.enabled === true;
      const appId = String(params?.appId ?? '').trim();
      const projects = normalizeProjects(params?.projects);
      const allowedOpenIds = normalizeList(params?.allowedOpenIds);
      const appSecret =
        typeof params?.appSecret === 'string'
          ? params.appSecret.trim()
          : params?.appSecret === null
            ? null
            : undefined;

      assertProjectAliases(projects);
      if (enabled) {
        if (appId.length === 0) throw new Error('启用飞书远程前请填写 App ID');
        if (projects.length === 0) throw new Error('启用飞书远程前至少需要配置一个项目');
        if (allowedOpenIds.length === 0) {
          throw new Error('允许使用者白名单不能为空（fail-closed：空名单会导致任何人都无法使用）');
        }
        for (const project of projects) {
          assertWorkspaceRoot(project.workspaceRoot);
        }
        const raw = readRemoteSettingsFile(deps.dataDir);
        const hasSecret =
          appSecret !== null && appSecret !== undefined && appSecret.length > 0
            ? true
            : await hasRemoteAppSecret(deps.dataDir, raw.file.appSecretRef);
        if (!hasSecret) throw new Error('启用飞书远程前请填写 App Secret');
      }

      const aliases = new Set(projects.map((p) => p.alias));
      const defaultProject =
        typeof params?.defaultProject === 'string' && aliases.has(params.defaultProject)
          ? params.defaultProject
          : (projects[0]?.alias ?? null);

      await saveRemoteSettingsFile(deps.dataDir, {
        enabled,
        appId,
        ...(appSecret !== undefined ? { appSecret } : {}),
        allowedOpenIds,
        projects,
        defaultProject,
        askUserTimeoutMs: clamp(
          params?.askUserTimeoutMs,
          ASK_USER_MIN_MS,
          ASK_USER_MAX_MS,
          REMOTE_DEFAULTS.askUserTimeoutMs,
        ),
        permissionTimeoutMs: clamp(
          params?.permissionTimeoutMs,
          PERMISSION_MIN_MS,
          PERMISSION_MAX_MS,
          REMOTE_DEFAULTS.permissionTimeoutMs,
        ),
        progressUpdateMs: clamp(
          params?.progressUpdateMs,
          PROGRESS_MIN_MS,
          PROGRESS_MAX_MS,
          REMOTE_DEFAULTS.progressUpdateMs,
        ),
        allowSessionScope: params?.allowSessionScope !== false,
        groupMode: params?.groupMode === 'off' ? 'off' : 'topic',
        sessionSyncChatId: String(params?.sessionSyncChatId ?? '').trim(),
        streamMode: params?.streamMode === 'off' ? 'off' : 'summary',
        allowBroadScope: params?.allowBroadScope === true,
        deliverMedia: params?.deliverMedia !== false,
      });

      return restart();
    },

    restart,
  };
}

function normalizeList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

const pathKey = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 人工配置优先；自动登记的同目录项目去重后追加（手机端下拉可见）。 */
function mergeAutoProjects(dataDir: string, configured: RemoteProjectView[]): RemoteProjectView[] {
  const seen = new Set(configured.map((p) => pathKey(p.workspaceRoot)));
  const merged = [...configured];
  for (const project of readAutoProjects(dataDir)) {
    const key = pathKey(project.workspaceRoot);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      alias: project.alias,
      label: project.label,
      workspaceRoot: project.workspaceRoot,
    });
  }
  return merged;
}

function normalizeProjects(input: unknown): RemoteProjectView[] {
  if (!Array.isArray(input)) return [];
  const out: RemoteProjectView[] = [];
  for (const item of input) {
    if (item === null || typeof item !== 'object') continue;
    const row = item as { alias?: unknown; label?: unknown; workspaceRoot?: unknown };
    const alias = String(row.alias ?? '').trim();
    const workspaceRoot = String(row.workspaceRoot ?? '').trim();
    if (alias.length === 0 || workspaceRoot.length === 0) continue;
    out.push({
      alias,
      label: String(row.label ?? alias).trim() || alias,
      workspaceRoot,
    });
  }
  return out;
}

function assertProjectAliases(projects: RemoteProjectView[]): void {
  const seen = new Set<string>();
  for (const project of projects) {
    if (seen.has(project.alias)) throw new Error(`项目别名重复：${project.alias}`);
    seen.add(project.alias);
  }
}

function assertWorkspaceRoot(root: string): void {
  if (!existsSync(root)) throw new Error(`项目目录不存在：${root}`);
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error(`项目路径不是目录：${root}`);
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
