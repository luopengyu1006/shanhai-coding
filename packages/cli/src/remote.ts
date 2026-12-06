// §remote-v1 — CLI daemon 内的飞书远程桥装配。
//
//   与 desktop attach-remote 同构，差别：
//     - 没有 renderer：权限审批用 RemotePermissionBroker（飞书卡片是唯一出口）
//     - 没有 models.json：provider 从 ~/.shanhai/config.json + env 解析
//     - 单实例租约：desktop 已启用远程时，daemon 会因 remote.lease.json 拒绝启动

import { existsSync, readFileSync } from 'node:fs';
import {
  asProviderId,
  type LlmRequest,
  type LlmStreamChunk,
  type ProviderConfig,
} from '@shanhai/contracts';
import { bootstrapRuntime } from '@shanhai/kernel';
import { OpenAiCompatibleProvider } from '@shanhai/providers';
import {
  createFeishuSdkPorts,
  loadRemoteSettings,
  RemotePermissionBroker,
  RemoteService,
  RuntimeRemoteAdapter,
} from '@shanhai/remote';
import { loadConfig, mergeEnvOverrides, resolveEffectiveProfile } from './config.ts';

export interface StartRemoteOptions {
  dataDir: string;
  workspace: string;
  profileName: string;
}

export interface RemoteDaemonHandle {
  stop: () => Promise<void>;
}

export async function startRemoteService(opts: StartRemoteOptions): Promise<RemoteDaemonHandle> {
  const loaded = await loadRemoteSettings(opts.dataDir);
  if (loaded.settings === null) {
    throw new Error(
      `飞书远程未启用或配置不完整：${loaded.reason ?? 'unknown'}（${loaded.filePath}）`,
    );
  }
  const settings = loaded.settings;
  const broker = new RemotePermissionBroker({ timeoutMs: settings.permissionTimeoutMs });

  const config = loadConfig();
  const resolved = resolveEffectiveProfile(config, { profile: opts.profileName });
  const profile = mergeEnvOverrides(resolved.profile);
  if (profile.provider === 'mock' || profile.apiKey === null || profile.apiKey.length === 0) {
    throw new Error('远程 daemon 需要真实 LLM provider：请配置 profile.apiKey / OPENAI_API_KEY');
  }
  const providerConfig: ProviderConfig = {
    id: asProviderId('remote'),
    kind: 'openai_compatible',
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey,
    enabled: true,
    createdAt: new Date().toISOString() as never,
    updatedAt: new Date().toISOString() as never,
  };
  const provider = new OpenAiCompatibleProvider({
    config: providerConfig,
    modelId: profile.model,
  });
  const chat = async function* (request: LlmRequest): AsyncIterable<LlmStreamChunk> {
    yield* provider.chatStream(request);
  };

  const runtime = await bootstrapRuntime({
    dataDir: opts.dataDir,
    workspaceRoot: opts.workspace,
    humanInputTimeoutMs: settings.askUserTimeoutMs,
    requestPermissionDecision: (detail, ctx) => broker.request(detail, ctx),
    providers: { chat },
  });
  // §10.6 v2 定时任务服务由 bootstrapRuntime 内部启动（scheduleService.start()）；
  //   原 v1 taskScheduler 已随 §10.6 v1 下线移除，这里无需再显式启动调度器。
  const ports = await createFeishuSdkPorts({
    appId: settings.appId,
    appSecret: settings.appSecret,
    logger: (message, detail) => {
      process.stderr.write(`[shanhai remote] ${message}\n`);
      if (detail !== undefined) process.stderr.write(`${String(detail)}\n`);
    },
  });
  const adapter = new RuntimeRemoteAdapter({
    runtime: runtime as unknown as ConstructorParameters<typeof RuntimeRemoteAdapter>[0]['runtime'],
    permission: broker,
    // §remote-rules：CLI 与桌面共用 Guard（权限规则查看 / 增删）
    ...(runtime.guard !== undefined ? { guard: runtime.guard } : {}),
  });
  const service = new RemoteService({
    settings,
    repo: runtime.remoteRepo,
    runtime: adapter,
    api: ports.api,
    transport: ports.transport,
    dataDir: opts.dataDir,
    logger: (message, detail) => {
      process.stderr.write(`[shanhai remote] ${message}\n`);
      if (detail !== undefined) process.stderr.write(`${String(detail)}\n`);
    },
  });
  const offPermission = broker.onRequest((view) => {
    void service.handlePermissionRequest(view);
  });
  await service.start();
  process.stderr.write('[shanhai remote] feishu bridge started\n');

  return {
    stop: async () => {
      offPermission();
      await service.stop();
      broker.cancelAll('daemon shutdown');
      await runtime.shutdown();
    },
  };
}

export interface RemoteLeaseStatus {
  running: boolean;
  pid?: number;
  heartbeatAt?: number;
}

/** `shanhai remote status`：读 remote.lease.json 并探活。 */
export function remoteLeaseStatus(dataDir: string): RemoteLeaseStatus {
  const path = `${dataDir}/remote.lease.json`;
  if (!existsSync(path)) return { running: false };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as {
      pid?: number;
      heartbeatAt?: number;
    };
    if (typeof raw.pid !== 'number') return { running: false };
    let alive = false;
    try {
      process.kill(raw.pid, 0);
      alive = true;
    } catch (e) {
      alive = (e as NodeJS.ErrnoException).code === 'EPERM';
    }
    return {
      running: alive,
      pid: raw.pid,
      ...(typeof raw.heartbeatAt === 'number' ? { heartbeatAt: raw.heartbeatAt } : {}),
    };
  } catch {
    return { running: false };
  }
}
