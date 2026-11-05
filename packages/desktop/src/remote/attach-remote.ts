// §remote-v1 — desktop 主进程装配：把飞书远程桥接到现有 runtime。
//
//   与桌面 UI 并行工作：
//     - 事件：pool.subscribe（与 renderer 的 shanhai.session.subscribe 同一出口）
//     - 提问：SQLiteHumanInputBridge（listPending / resumeHuman）
//     - 审批：PermissionBroker.onRequest（与 renderer 弹窗同时收到）
//     - 任务书：MissionService.approve（读 .shanhai/mission/state/*.json 找待批准项）

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  createFeishuSdkPorts,
  type LoadedRemoteSettings,
  loadRemoteSettings,
  type RemoteFeishuSettings,
  type RemoteMissionPending,
  type RemoteMissionPort,
  RemoteService,
  type RemoteServiceStatus,
  RuntimeRemoteAdapter,
} from '@shanhai/remote';
import type { MissionService } from '../ipc/mission-handler.ts';
import type { PermissionBroker } from '../ipc/permission-broker.ts';
import type { RuntimeHandle } from '../runtime/runtime-bootstrap.ts';

export interface AttachRemoteDeps {
  runtime: RuntimeHandle;
  permissionBroker: PermissionBroker;
  missionService: MissionService;
  dataDir: string;
  logger?: (message: string, detail?: unknown) => void;
  /** 上下文占用（当前 / 上限 tokens），与桌面右栏同一数据源 */
  contextUsage?: (sessionId: string) => { used: number; total: number } | null;
}

export interface AttachedRemote {
  service: RemoteService;
  settings: LoadedRemoteSettings;
  status: () => RemoteServiceStatus;
  dispose: () => Promise<void>;
}

export async function attachRemote(deps: AttachRemoteDeps): Promise<AttachedRemote | null> {
  const logger = deps.logger ?? ((message: string) => console.warn(message));
  const loaded = await loadRemoteSettings(deps.dataDir);
  if (loaded.settings === null) {
    logger(`[remote] 未启动：${loaded.reason ?? 'disabled'}（${loaded.filePath}）`);
    return null;
  }
  const settings = loaded.settings;
  const ports = await createFeishuSdkPorts({
    appId: settings.appId,
    appSecret: settings.appSecret,
    logger,
  });
  const runtime = new RuntimeRemoteAdapter({
    // §3.2：RuntimeHandle 的公开面比适配器 duck-type 宽；这里显式收窄。
    runtime: deps.runtime as unknown as ConstructorParameters<
      typeof RuntimeRemoteAdapter
    >[0]['runtime'],
    permission: deps.permissionBroker as unknown as ConstructorParameters<
      typeof RuntimeRemoteAdapter
    >[0]['permission'],
    // §remote-rules：权限规则查看 / 增删（与桌面「权限规则」面板同一份 Guard）
    ...(() => {
      const guard = (
        deps.runtime as unknown as {
          guard?: NonNullable<ConstructorParameters<typeof RuntimeRemoteAdapter>[0]['guard']>;
        }
      ).guard;
      return guard !== undefined ? { guard } : {};
    })(),
  });
  const service = new RemoteService({
    settings,
    repo: deps.runtime.remoteRepo,
    runtime,
    api: ports.api,
    transport: ports.transport,
    dataDir: deps.dataDir,
    mission: createMissionPort(settings, deps.missionService),
    logger,
    ...(deps.contextUsage !== undefined ? { contextUsage: deps.contextUsage } : {}),
  });

  // 权限请求与 renderer 弹窗并行推送（broker 支持多订阅者）
  const offPermission = deps.permissionBroker.onRequest((view) => {
    void service.handlePermissionRequest({
      requestId: view.requestId,
      sessionId: view.sessionId,
      runId: view.runId,
      createdAt: view.createdAt,
    });
  });

  try {
    await service.start();
  } catch (e) {
    offPermission();
    logger(`[remote] 启动失败：${(e as Error).message}`);
    return null;
  }

  return {
    service,
    settings: loaded,
    status: () => service.status(),
    dispose: async () => {
      offPermission();
      await service.stop();
    },
  };
}

// ── 日志落盘（打包版排查用） ──────────────────────────────────────────

const REMOTE_LOG_MAX_BYTES = 2 * 1024 * 1024;

/**
 * §remote-diag：打包版没有可见控制台 → 把桥日志同时追加到 <dataDir>/remote.log。
 *   超过 2MB 轮换成 remote.log.1（只留一份历史）；写入失败静默，不影响主链路。
 */
export function createRemoteFileLogger(
  dataDir: string,
  base?: (message: string, detail?: unknown) => void,
): (message: string, detail?: unknown) => void {
  const file = join(dataDir, 'remote.log');
  return (message, detail) => {
    base?.(message, detail);
    try {
      mkdirSync(dataDir, { recursive: true });
      try {
        if (statSync(file).size > REMOTE_LOG_MAX_BYTES) renameSync(file, `${file}.1`);
      } catch {
        // 首次写入：文件还不存在
      }
      const suffix = detail === undefined ? '' : ` ${formatDetail(detail)}`;
      appendFileSync(file, `${new Date().toISOString()} ${message}${suffix}\n`, 'utf-8');
    } catch {
      // 日志失败忽略
    }
  };
}

function formatDetail(detail: unknown): string {
  // 飞书 SDK 抛的是 AxiosError：真正的错误码在 response.data 里（如 230099 / 11310），
  // 只打 message 会丢掉「哪张卡片哪个字段不合法」这条关键信息。
  const response = (detail as { response?: { status?: number; data?: unknown } } | null)?.response;
  const http =
    response !== undefined && response !== null
      ? ` http=${response.status ?? '?'} body=${safeJson(response.data)}`
      : '';
  if (detail instanceof Error) {
    return `${detail.name}: ${detail.message}${http}\n${detail.stack ?? ''}`;
  }
  if (typeof detail === 'string') return detail;
  return `${safeJson(detail)}${http}`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// ── 任务书待批准事项 ──────────────────────────────────────────────────

interface MissionStateFile {
  taskId?: string;
  workspace?: string;
  status?: string;
  spec?: { file?: string };
  pendingDecision?: { kind?: string; detail?: string; createdAt?: string };
}

function createMissionPort(
  settings: RemoteFeishuSettings,
  mission: MissionService,
): RemoteMissionPort {
  const roots = settings.projects.map((p) => p.workspaceRoot);

  const scan = (): Array<{ item: RemoteMissionPending; specFile: string | null }> => {
    const out: Array<{ item: RemoteMissionPending; specFile: string | null }> = [];
    for (const root of roots) {
      const dir = join(root, '.shanhai', 'mission', 'state');
      if (!existsSync(dir)) continue;
      let entries: string[];
      try {
        entries = readdirSync(dir).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const file of entries) {
        try {
          const state = JSON.parse(readFileSync(join(dir, file), 'utf-8')) as MissionStateFile;
          if (state.status !== 'awaiting_human' || !state.pendingDecision) continue;
          if (typeof state.taskId !== 'string') continue;
          out.push({
            item: {
              taskId: state.taskId,
              workspace: typeof state.workspace === 'string' ? state.workspace : root,
              kind: String(state.pendingDecision.kind ?? 'pending'),
              detail: String(state.pendingDecision.detail ?? ''),
              createdAt: String(state.pendingDecision.createdAt ?? new Date().toISOString()),
            },
            specFile: typeof state.spec?.file === 'string' ? state.spec.file : null,
          });
        } catch {
          // 单文件解析失败不影响其它任务书
        }
      }
    }
    return out.sort((a, b) => b.item.createdAt.localeCompare(a.item.createdAt));
  };

  return {
    async listPending() {
      return scan().map((entry) => entry.item);
    },
    async approve(taskId: string) {
      const hit = scan().find((entry) => entry.item.taskId === taskId);
      if (!hit) return { ok: false, message: '待批准事项已失效' };
      try {
        await mission.approve({
          taskId,
          workspaceRoot: hit.item.workspace,
          ...(hit.specFile !== null ? { specPath: hit.specFile } : {}),
        });
        return { ok: true, message: '已批准' };
      } catch (e) {
        return { ok: false, message: (e as Error).message };
      }
    },
  };
}
