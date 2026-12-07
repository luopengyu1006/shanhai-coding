/**
 * SPEC §13 + §11.7：Electron 主进程
 *
 * 职责：
 *   1) §11.7 安全基线（contextIsolation / sandbox / CSP / 单实例锁 / 外链白名单）
 *   2) 启动 Runtime（runtime-bootstrap.ts）
 *   3) 装配 IPC 路由器（ipc-router.ts）并挂到 webContents
 *   4) 启动 Preload 注入（preload-api.ts）
 *   5) 控制应用生命周期（quit / second-instance / window-all-closed）
 *
 * electron 包未安装到 dependencies，因此本文件仅在编译期被 tsc
 *   检查（类型来自 electron-ambient.d.ts）；运行时由 Electron 二进制以
 *   shanhai 项目根为 cwd 启动本入口。electron 的全部值导入都在
 *   startDesktop / bootstrapElectronEntry 内部经动态 import() 惰性加载，
 *   顶层只有 import type（verbatimModuleSyntax 下运行时被完全擦除）——
 *   这保证 electron 不存在的环境（纯 Node 单测 / typecheck）也能安全
 *   import 本模块，兑现「仅导出函数而不自执行」的契约。
 */

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  AgentEvent,
  IpcChannel,
  IpcEventEnvelope,
  IpcRequestEnvelope,
  IpcResponseEnvelope,
  MemoryEntry,
  MissionPickDocParams,
  MissionPickDocResult,
  RemoteSettingsSaveParams,
  RemoteSettingsSaveResult,
  ResourceActionParams,
  ResourceActionResult,
  ResourceStatParams,
  ResourceStatResult,
  RunId,
  SessionId,
  WorkspaceLaunchParams,
  WorkspaceLaunchResult,
  WorkspaceListResult,
  WorkspaceOpenParams,
  WorkspacePickResult,
  WorkspaceRemoveParams,
  WorkspaceStateResult,
} from '@shanhai/contracts';
import { locateGit } from '@shanhai/guard';
import { deriveProjectKeyId } from '@shanhai/kernel';
import {
  createBuiltinSlashCommandRegistry,
  createSkillsWatcher,
  defaultDshSearchDirs,
  type MountedPluginRuntime,
  mountPlugins,
  SkillsLoaderRuntime,
} from '@shanhai/plugins';
import { loadRemoteSettings, readRemoteSettingsFile, registerAutoProject } from '@shanhai/remote';
import { locateRipgrep } from '@shanhai/retrieval';
import type { BrowserWindow, WebContents } from 'electron';
import { wireCheckpointRestoreObserver } from '../ipc/checkpoint-restore-handler.ts';
import { IpcRouter, type IpcRouterHandle } from '../ipc/ipc-router.ts';
import {
  attachMemorySettingsIpc,
  type MemoryEntryView,
  readMemoryInjectionEnabled,
} from '../ipc/memory-settings-handler.ts';
import { attachMissionIpc, createMissionService } from '../ipc/mission-handler.ts';
import { attachModelsSettingsIpc } from '../ipc/models-settings-handler.ts';
import { PermissionBroker } from '../ipc/permission-broker.ts';
import {
  attachPermissionSettingsIpc,
  readPermissionMode,
} from '../ipc/permission-settings-handler.ts';
import { attachRemoteSettingsIpc } from '../ipc/remote-settings-handler.ts';
import { webContentsSink } from '../ipc/webcontents-sink.ts';
import {
  type AttachedRemote,
  attachRemote,
  createRemoteFileLogger,
} from '../remote/attach-remote.ts';
import { CrashWatcher, type CrashWatcherPayload } from '../runtime/crash-watcher.ts';
import {
  chatAdapter,
  createSessionAwareChatAdapter,
  resolveSessionWindowTokens,
  selectDesktopProvider,
} from '../runtime/llm-bridge.ts';
import { createDesktopMissionRunner } from '../runtime/mission-runner.ts';
import { bootstrapRuntime, type RuntimeHandle } from '../runtime/runtime-bootstrap.ts';
import { resolveLaunchRoot, spawnWorkspaceTerminal } from '../workspace/launch-workspace.ts';
import { WorkspaceService } from '../workspace/workspace-service.ts';
import * as ipcWrap from './ipc-wrap.ts';
import {
  type ProtocolLike,
  pickBaseRoot,
  registerResourceProtocol,
  resolveResourcePath,
  statResource,
} from './resource-protocol.ts';
import {
  CONTENT_SECURITY_POLICY,
  DEFAULT_ALLOWED_EXTERNAL_DOMAINS,
  isAllowedExternalUrl,
  SECURITY_PRESET_WEB_PREFERENCES,
} from './window-security.ts';

export interface ShanhaiDesktopOptions {
  rendererEntry: string;
  preloadEntry: string;
  dataDir: string;
  devTools?: boolean;
  /** 允许的外部域名（覆盖默认 §11.7 白名单） */
  allowedExternalDomains?: readonly string[];
}

export interface ShanhaiDesktopHandle {
  ready: Promise<{ window: BrowserWindow; runtime: RuntimeHandle; ipc: IpcRouterHandle }>;
  /**
   * §19 M5-04 + §42.9 #1 Desktop equivalent wiring：
   *   把当前 session 接入 checkpoint_restore observer，使 `checkpoint_restore.executed=true`
   *   触发 rt.onCheckpointRestore(projectKey, restoredPaths) 清理索引。
   *   返回 unsubscribe 函数。
   *
   *   多 session（M5-08）时由 session 管理器对每个 live session 调一次并保留 unsubscribe。
   */
  wireCheckpointRestore: (sessionId: SessionId) => () => void;
  shutdown: () => Promise<void>;
  // §19 M5-06 — 连续 3 次崩溃 → 桌面端停止重启通知（让 renderer 显示「崩溃循环」提示）
  onCrashLimitReached?: (cb: (payload: CrashPayload) => void) => () => void;
}

export interface CrashPayload extends CrashWatcherPayload {}

/**
 * 装配并启动 shanhai 桌面端。返回的 ready promise 解析后即可拿到窗口、Runtime、IPC。
 */
export async function startDesktop(opts: ShanhaiDesktopOptions): Promise<ShanhaiDesktopHandle> {
  // 惰性加载 electron 值绑定：仅在真实 Electron 主进程内被调用（见文件头契约）
  const {
    app,
    BrowserWindow: BrowserWindowCtor,
    Menu,
    Tray,
    ipcMain,
    session,
    shell,
    dialog,
    protocol,
  } = await import('electron');

  // §11.7：单实例锁
  //   注意：Electron 的单实例锁（Windows 上是按 userData 路径派生的 named mutex）
  //   必须在 setPath('userData') 之后调用 —— 否则锁名仍指向默认 userData，
  //   dev 与安装包会互相抢锁。startDesktop 之前已由 bootstrapElectronEntry 完成分流。
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    throw new Error('shanhai desktop: another instance is running');
  }

  // §11.7：第二实例事件
  app.on('second-instance', () => {
    focusMainWindow();
  });

  await app.whenReady();

  // §remote-v1：托盘常驻开关 —— 飞书远程启用时，关窗只隐藏窗口，不退出进程。
  let keepInTray = false;
  // §remote-resident：最近一次「配置已启用但桥未装配」的原因（托盘菜单 / 主窗口提示用）。
  //   打包版没有控制台，只写 remote.log 等于用户看不到。
  let remoteIssue: string | null = null;
  let isQuitting = false;
  let tray: InstanceType<typeof Tray> | null = null;
  let trayTimer: NodeJS.Timeout | null = null;

  // §11.7：关闭所有窗口时退出（macOS / 托盘常驻例外）
  app.on('window-all-closed', () => {
    if (process.platform === 'darwin' || keepInTray) return;
    app.quit();
  });

  // §11.7：拒绝新窗口导航到外链（默认 deny）；外链通过 shell.openExternal 白名单开启
  app.on('web-contents-created', (...args: unknown[]) => {
    const contents = args[1] as WebContents;
    contents.on('will-navigate', (...navArgs: unknown[]) => {
      const event = navArgs[0] as { url?: string; preventDefault?: () => void };
      const url = navArgs[1] as string;
      const allowed = opts.allowedExternalDomains ?? DEFAULT_ALLOWED_EXTERNAL_DOMAINS;
      if (!isAllowedExternalUrl({ url, allowedDomains: allowed })) {
        event.preventDefault?.();
      }
    });
    contents.setWindowOpenHandler((details: { url: string }) => {
      const allowed = opts.allowedExternalDomains ?? DEFAULT_ALLOWED_EXTERNAL_DOMAINS;
      if (isAllowedExternalUrl({ url: details.url, allowedDomains: allowed })) {
        void shell.openExternal(details.url);
      }
      return { action: 'deny' };
    });
  });

  // §11.7：CSP / 阻止 cleartext HTTP
  //   renderer 在 dev 下走 vite（127.0.0.1:5173 或 localhost:5173）；这两种
  //   cleartext 必须放行，否则 ERR_BLOCKED_BY_CLIENT（v1.83 反馈）。
  //   其它 http://... 视为 cleartext 外链，cancel。
  const webRequest = session.defaultSession.webRequest;
  const isLocalDevCleartext = (url: string): boolean =>
    url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1');
  webRequest.onBeforeRequest((details, cb) => {
    if (details.url.startsWith('http://') && !isLocalDevCleartext(details.url)) {
      cb({ cancel: true });
      return;
    }
    cb({});
  });

  // 注入 CSP header
  //   dev 模式（rendererEntry 是 http://）需要放宽给 vite dev server：
  //     * script-src 'unsafe-inline' / 'unsafe-eval' —— vite HMR 注入 inline script
  //     * connect-src http://127.0.0.1:5173 ws://127.0.0.1:5173 —— HMR websocket
  //   prod 模式仍走 §11.7 的严格 CSP（CONTENT_SECURITY_POLICY）。
  const isDev = opts.rendererEntry.startsWith('http://');
  const cspHeader = isDev
    ? "default-src 'self' ipc: http://ipc.localhost; " +
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob: shanhai-resource:; " +
      "media-src 'self' data: blob: shanhai-resource:; " +
      "frame-src 'self' shanhai-resource:; " +
      "connect-src 'self' ipc: http://ipc.localhost ws://127.0.0.1:5173 http://127.0.0.1:5173 ws://localhost:5173 http://localhost:5173"
    : CONTENT_SECURITY_POLICY;
  webRequest.onHeadersReceived((details, cb) => {
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [cspHeader],
      },
    });
  });

  // 隐藏默认菜单（简化 UI；M6-05 按 §14.4 完整）
  Menu.setApplicationMenu(null);

  // §19 M5-08 / ADR-0042 Step 1：RuntimePool 默认 4 session 上限（DESK 验收）
  //   pool 装配在 bootstrapRuntime 内部完成（runtime.pool 字段暴露）；
  //   IpcRouter 注入 pool 后支持多 session attach / subscribe。
  //   Step 2（v1.49+）切 utilityProcess 进程化；本卡在同进程内先把抽象层立稳。
  //
  // v1.83 §13 修复：把 LLM provider 装配成 opts.providers.chat；之前 desktop 没传
  //   → orchestrator.chat 返空流 → run 完成时 completionTokens=0, llmCalls=0（窗口里
  //   看不到真回声）。现在 selectDesktopProvider 与 CLI selectProvider 共用同一份
  //   ~/.shanhai/config.json + OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL env。
  //
  // v1.92+ Models-rescue：boot 阶段 selectDesktopProvider 仅做"catalog 有没有可用模型"
  //   的探测，返 source 串给 console.warn；真跑的 provider 由
  //   createSessionAwareChatAdapter 在每次 LLM 调用时按 req.meta.sessionId 解析
  //   session.activeModelId 决定。
  // §11.7 boot 阶段不依赖 LLM 调用（不阻塞窗口显示）—— selectDesktopProvider 仅读
  //   catalog 文件，不发起网络请求。
  const llm = selectDesktopProvider({ dataDir: opts.dataDir });
  console.warn(`[shanhai] LLM boot probe = ${llm.source}`);
  // M5/M6（v1.87）+ v1.92+（hot-toggle）：
  //   - 启动期同步读一次 → 喂给 runtime 首屏
  //   - 用 `let` 持有引用 + getter 透传给 runtime，让 assembleContext 每次现取
  //   - handler.setInjection 写完盘后通过 onInjectionChange 回调更新这个变量
  //   → 用户切换开关后，**下一个 run 的下一条 LLM 调用**即按新值走；
  //     当前正在跑的 run 沿用旧值（中途切上下文会让 LLM 困惑）。
  let memoryInjectionEnabled = readMemoryInjectionEnabled(opts.dataDir);
  const getMemoryInjectionEnabled = (): boolean => memoryInjectionEnabled;

  // P1 压缩治理：window 需在 runtime 就绪后才能按 session 读模型卡；
  //   bootstrap 时先注入一个转发闭包，稍后赋值（kernel 在 run 开始时现取）。
  let windowTokensForSession: ((sessionId: SessionId) => number | undefined) | null = null;
  // 规则变化 push 的目标窗口：runtime 在窗口创建前就 bootstrap，用可变引用延后绑定。
  let permissionNotifyWindow: BrowserWindow | null = null;

  // v1.92+ Models-rescue：先 bootstrapRuntime（拿到 sessionRepo），再把 sessionRepo
  //   注入 chatAdapter。sessionRepo 在 bootstrapRuntime 内部由 storage 装配，外部只能
  //   通过 runtime handle 反射拿（与 ipc-router / checkpoint-restore-handler 访问
  //   runtime 字段同型：duck-type + cast）。
  //
  // 工作区绑定：启动即以「上次激活的项目」为根（没有则用进程 cwd），
  //   让 snapshot / retrieval / guard 的默认根与用户所选项目一致；
  //   会话级切换由 ipc-router 在 create/send 时写 session.workspaceRoot 完成。
  const workspaces = new WorkspaceService({
    dataDir: opts.dataDir,
    fallbackRoot: process.cwd(),
  });
  const activeWorkspaceRoot = workspaces.getActiveRoot() ?? process.cwd();
  console.warn(`[shanhai] workspace = ${activeWorkspaceRoot}`);

  // ADR-0088：本地资源协议。渲染进程只能拿到 shanhai-resource:// URL，
  //   真正的 fs 读取与越界校验都留在主进程。
  const resourceRoots = (): readonly string[] => {
    const roots = workspaces.list().projects.map((p) => p.root);
    return roots.length > 0 ? roots : [process.cwd()];
  };
  registerResourceProtocol(protocol as unknown as ProtocolLike, resourceRoots);

  // 皮肤系统 skill：首次运行时把打包的内置 skill 复制到 <dataDir>/skills/builtin/
  {
    const fs = await import('node:fs');
    const builtinSrc = app.isPackaged
      ? join(process.resourcesPath, 'skills', 'builtin')
      : join(process.cwd(), 'resources', 'skills', 'builtin');
    const builtinDest = join(opts.dataDir, 'skills', 'builtin');
    try {
      if (fs.existsSync(builtinSrc) && !fs.existsSync(builtinDest)) {
        fs.mkdirSync(builtinDest, { recursive: true });
        fs.cpSync(builtinSrc, builtinDest, { recursive: true });
        console.warn(`[shanhai] copied builtin skills to ${builtinDest}`);
      }
    } catch (e) {
      console.warn(`[shanhai] builtin skills copy skipped: ${(e as Error).message}`);
    }
  }

  // §19 M4-09 / ADR-0052 + DeepSeek Harness 兼容：
  //   搜索目录（低 → 高优先级）：builtin → ~/.agents/skills → ~/.dsh/skills →
  //   <workspace>/.shanhai/skills → <workspace>/.agents/skills → <workspace>/.dsh/skills。
  //   支持 <name>/SKILL.md 与 <name>.md 两种布局；失败不阻塞启动（§9.5 规则 4）。
  const skillSearchDirs = defaultDshSearchDirs({
    dataDir: opts.dataDir,
    workspaceRoot: activeWorkspaceRoot,
  });
  // 用户级技能根（工作区外）→ 受信任写根 + 受信任读根：
  //   trustedWriteRoots：create_skill(scope=user) 声明式写入免审核。
  //   additionalRoots：read_file / grep / list_dir 等工具读取技能资源文件时
  //     不再被判 outside_workspace（~/.dsh/skills 在工作区外，必须显式声明）。
  const userSkillDirs = skillSearchDirs.filter((d) => d.origin === 'user');
  const trustedWriteRoots = userSkillDirs.map((d) => d.path);
  const additionalSkillRoots = userSkillDirs
    .filter((d) => !activeWorkspaceRoot || !d.path.startsWith(activeWorkspaceRoot))
    .map((d) => d.path);
  const skillsLoader = await (async (): Promise<SkillsLoaderRuntime | null> => {
    try {
      const slr = new SkillsLoaderRuntime({
        searchDirs: skillSearchDirs,
        // §19 M4-09 修复：激活 / 禁用状态全局持久化到 <dataDir>/skills.json
        dataDir: opts.dataDir,
      });
      const loaded = await slr.scan();
      const diagnostics = slr.diagnostics();
      console.warn(
        `[shanhai] skills loader: ${loaded.length} skills scanned, ${diagnostics.length} diagnostics`,
      );
      for (const d of diagnostics.slice(0, 10)) {
        console.warn(`[shanhai] skills ${d.code}: ${d.path}: ${d.message}`);
      }
      return slr;
    } catch (e) {
      console.warn(`[shanhai] skills loader init failed: ${(e as Error).message}`);
      return null;
    }
  })();

  // DeepSeek Harness 语义：技能文件改动自动热更新（无需重启）。
  //   debounce 300ms；目录启动时不存在则由 watcher 低频补挂。
  let skillsReloading = false;
  const skillsWatcher =
    skillsLoader === null
      ? null
      : createSkillsWatcher({
          dirs: skillsLoader.searchDirs.map((d) => d.path),
          onChange: () => {
            if (skillsReloading) return;
            skillsReloading = true;
            void skillsLoader
              .reload()
              .then((skills) => {
                console.warn(`[shanhai] skills hot reload: ${skills.length} skills`);
              })
              .catch((e: unknown) => {
                console.warn(`[shanhai] skills hot reload failed: ${(e as Error).message}`);
              })
              .finally(() => {
                skillsReloading = false;
              });
          },
          onError: (dir, error) => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              console.warn(`[shanhai] skills watch ${dir} failed: ${error.message}`);
            }
          },
        });
  skillsWatcher?.start();

  // 人工审核闸门：非 critical 的 ask 也走 UI 确认（critical 由 Guard 强制 requiresReview）
  // §remote-v1：远程启用时把审批超时拉长到 settings.permissionTimeoutMs（默认 30min），
  //   否则人不在电脑前 2 分钟就自动拒绝。
  const remotePreview = await loadRemoteSettings(opts.dataDir);
  const permissionBroker = new PermissionBroker(
    remotePreview.settings !== null
      ? { timeoutMs: remotePreview.settings.permissionTimeoutMs }
      : {},
  );

  // §19 M4 插件体系：本地插件挂载（<dataDir>/plugins/config.json 的 enabled 名单）。
  //   无配置/未启用 → null，零副作用；加载的插件工具经 onAfterBoot 注入 toolRegistry。
  let pluginMount: MountedPluginRuntime | null = null;
  try {
    pluginMount = await mountPlugins({
      dataDir: opts.dataDir,
      workspaceRoot: activeWorkspaceRoot,
      hostVersion: app.getVersion(),
    });
  } catch (e) {
    console.warn('[shanhai] plugin mount failed:', (e as Error).message);
  }

  // 审批模式：启动时从 <dataDir>/permission-settings.json 读取（缺省 balanced）
  const initialPermissionMode = readPermissionMode(opts.dataDir);

  const runtime = await bootstrapRuntime({
    dataDir: opts.dataDir,
    workspaceRoot: activeWorkspaceRoot,
    poolMax: 4,
    permissionMode: initialPermissionMode,
    // 桌面端把系统临时目录 / 构建缓存视为常规可写范围：
    //   %TEMP%、.m2、.gradle 等不再因「工作区外」反复要求审核。
    trustedSystemRoots: true,
    // 用户级技能目录（~/.dsh/skills 等）加入受信任根：read_file / grep 读技能资源不再越界弹窗
    ...(additionalSkillRoots.length > 0 ? { additionalRoots: additionalSkillRoots } : {}),
    // 技能目录（用户级）作为受信任写根：声明式写入不弹窗，其它工具照旧审核
    trustedWriteRoots,
    // §remote-v1：ask_user 挂起默认 24h（远程审核场景）；本地可用 remote.json 覆盖
    ...(remotePreview.settings !== null
      ? { humanInputTimeoutMs: remotePreview.settings.askUserTimeoutMs }
      : {}),
    // 交互式审批：注入后 ask 分支挂起等 renderer 决策，而不是静默放行
    requestPermissionDecision: (detail, ctx) => permissionBroker.request(detail, ctx),
    // 规则增删 → 通知 renderer 实时刷新设置页（窗口创建前触发时静默跳过）
    onPermissionRulesChanged: () => {
      if (permissionNotifyWindow === null) return;
      if (permissionNotifyWindow.isDestroyed?.() === true) return;
      try {
        permissionNotifyWindow.webContents.send('shanhai.permission.changed', {
          at: new Date().toISOString(),
        });
      } catch {
        /* 窗口关闭路径上 webContents 可能不可用 */
      }
    },
    providers: {
      // v1.92+ Models-rescue：先用 v1.83 单 provider 兜底，runtime 就绪后立刻替换为
      //   session-aware 版本（见下面 runtime 就绪后置代码块）。
      chat: chatAdapter(llm.provider),
    },
    // v1.92+：开关 getter（assembleContext 每次现取，支持 hot-toggle）
    memoryInjectionEnabled: getMemoryInjectionEnabled,
    // P1：上下文窗口按 session 的模型卡现取（run 开始时解析一次）
    windowTokens: (sessionId) => windowTokensForSession?.(sessionId),
    // §19 M4-10 / ADR-0055：Skill 自动激活 classifier（duck-type；§3.2 DI 透传）
    //   SkillsLoaderRuntime.matchTrigger / activate 都符合 SkillClassifierLike；
    //   kernel 通过 PromptBuilder 跑 classifyAndActivate。
    ...(skillsLoader ? { skillClassifier: skillsLoader } : {}),
    // DeepSeek Harness 式：目录进 system prompt（<available_skills>），
    // 正文由模型按需调用 `skill` 工具加载（ctx.services.skills）。
    ...(skillsLoader
      ? { skillCatalog: () => skillsLoader.catalogForInjection(), skills: skillsLoader }
      : {}),
    // §19 M4 插件体系：插件工具注入（与 MCP 同钩位 —— builtin 工具就绪、
    //   orchestrator 尚未消费任何事件时挂上，select() 立即可见）
    ...(pluginMount
      ? {
          onAfterBoot: (rt: import('@shanhai/kernel').ToolRegistry) => void pluginMount?.attach(rt),
        }
      : {}),
  });

  // v1.92+ Models-rescue：runtime 就绪后，把 chat adapter 替换为按 session 选 provider 的版本。
  //   这里通过 runtime handle 反射取 sessionRepo + orchestrator（与 ipc-router /
  //   checkpoint-restore-handler 访问 runtime 字段同型：duck-type + cast）。
  //   拿不到 → 降级单 provider，console.warn。
  try {
    const sessionRepo = (
      runtime as unknown as {
        sessionRepo?: { getById: (id: string) => { activeModelId: string | null } | null };
      }
    ).sessionRepo;
    const orchestrator = (
      runtime as unknown as { orchestrator?: { setChat?: (chat: unknown) => void } }
    ).orchestrator;
    if (sessionRepo && typeof sessionRepo.getById === 'function') {
      // §0.1 hard rule 10：闭包引用稳定（runtime 闭包持久；同进程内 sessionRepo.getById
      //   不会换实例）；每次调用现取 activeModelId 反映 SQLite 最新值。
      const getSessionActiveModelId = (sessionId: SessionId): string | null => {
        try {
          return sessionRepo.getById(sessionId as never)?.activeModelId ?? null;
        } catch {
          return null;
        }
      };
      // P1：同一份解析逻辑供 kernel 的 windowTokens（run 开始时读一次）。
      windowTokensForSession = (sessionId) =>
        resolveSessionWindowTokens({ dataDir: opts.dataDir, getSessionActiveModelId }, sessionId);

      if (orchestrator && typeof orchestrator.setChat === 'function') {
        const sessionAware = createSessionAwareChatAdapter({
          dataDir: opts.dataDir,
          getSessionActiveModelId,
        });
        // 调 orchestrator.setChat —— 让 mid-run 模型切换立即生效（kernel 端 v1.92+ 增
        // 加的公开方法；见 packages/kernel/src/orchestrator/orchestrator.ts setChat）。
        orchestrator.setChat(sessionAware as never);
        console.warn('[shanhai] LLM chat = session-aware (per-session provider, hot-toggle)');
      } else {
        console.warn(
          `[shanhai] LLM chat = single-provider fallback (sessionRepo=${!!sessionRepo}, setChat=${!!orchestrator?.setChat})`,
        );
      }
    } else {
      console.warn(
        `[shanhai] LLM chat = single-provider fallback (sessionRepo=${!!sessionRepo}, setChat=${!!orchestrator?.setChat})`,
      );
    }
  } catch (e) {
    console.warn(`[shanhai] session-aware chat adapter init failed: ${(e as Error).message}`);
  }

  // M5/M6（v1.87）：记忆设置 IPC handler（list / setInjection / archiveStale）
  //   listEntries 走 runtime.memoryService.list；
  //   archiveStale lambda 直接调 memoryService.patch(id, { status: 'archived' })
  //   （避免在 main.ts 直引 storage 层）。
  //   handler 自带 settings 文件幂等：启动时若 staleArchiveAppliedAt 未置位，
  //   主进程调一次 archiveStale 并写标记。
  // P4：记忆 scope（与 runtime assembleContext 的 pack/recall scope 保持一致）
  const memoryScopeKey = deriveProjectKeyId(activeWorkspaceRoot);
  const memoryScope = { projectKey: memoryScopeKey, userId: 'local' };
  const toMemoryView = (e: MemoryEntry): MemoryEntryView => ({
    id: String(e.id),
    layer: e.layer,
    kind: e.kind,
    content: e.content,
    ...(e.detail !== undefined ? { detail: e.detail } : {}),
    status: e.status,
    confidence: e.confidence,
    hitCount: e.hitCount,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    source: e.source,
    tags: e.tags ?? [],
    ...(e.utility !== undefined ? { utility: e.utility } : {}),
    ...(e.confirmations !== undefined ? { confirmations: e.confirmations } : {}),
    ...(e.contradictions !== undefined ? { contradictions: e.contradictions } : {}),
  });

  const memoryHandler = attachMemorySettingsIpc({
    dataDir: opts.dataDir,
    listEntries(filter): MemoryEntryView[] {
      // 拿全部非 rejected 条目；面板再按 status 分桶
      const all = runtime.memoryService.list({
        ...(filter.status ? { status: filter.status as never } : {}),
        limit: filter.limit ?? 500,
      });
      return all.filter((e) => e.status !== 'rejected').map(toMemoryView);
    },
    archiveStale(opts): { archivedIds: string[] } {
      // §Settings-redesign（v1.91+）：之前用「hitCount===0 && length<16」
      // 把 archiveStale 的命中率压到几乎为 0 —— 用户点"清库存"永远归档 0 条，
      // 反馈看不出来按钮在干嘛，直接被当 bug 投诉。
      //
      // 现在放宽：「候选」状态本身就是"待审未通过"的临时库存，hitCount=0
      // 即"从未被模型用过"，这是候选里最常见的形态。minContentChars 仍保留
      // 作为硬底门槛（默认 4）避免归档明显空 stub / 全空白；长候选里如果有
      // 真正想保留的，用户已经手动 promote / pin 过了，hitCount > 0 自然跳过。
      const minChars = opts?.minContentChars ?? 4;
      const candidates = runtime.memoryService
        .list({ status: ['candidate'], limit: 500 })
        .filter((e) => e.hitCount === 0 && e.content.length >= minChars);
      const archivedIds: string[] = [];
      for (const e of candidates) {
        // MemoryService.archive 是 async 并返 Result<MemoryEntry, MemoryNotFoundError>
        // 这里只关心是否成功（status 切到 archived 即可）；失败（id 已不存在）跳过
        const r = runtime.memoryService.archive(e.id);
        // r 是 Promise —— 我们不能在这里 await（archiveStale 签名是 sync）
        // 走 fire-and-forget：先记 id 再说；结果在 Promise resolve 后由副作用路径体现
        void r.then(
          () => {
            /* success */
          },
          () => {
            /* not found 等错误忽略 */
          },
        );
        archivedIds.push(String(e.id));
      }
      return { archivedIds };
    },
    // §Settings-redesign（v1.91+）：清空全部记忆（hard delete）——
    //   走 runtime.memoryService.purgeAll()，对所有非 rejected 条目做物理删除
    //   （store.remove + markdown 双写同步删）。不写 staleArchiveAppliedAt，
    //   也不做幂等：用户每次点都是真删。
    async purgeAll(): Promise<number> {
      return runtime.memoryService.purgeAll();
    },
    // v1.92+（hot-toggle）：handler 写完盘后调一下，把 desktop 进程内的可变变量
    //   同步成新值 → 下一次 assembleContext 经 getter 读到新值 → 下一条 LLM 调用
    //   即按新开关走。当前正在跑的 run 沿用启动期/上一轮值（§M5 决策：避免半路切换
    //   让模型上下文突变）。
    onInjectionChange(next: boolean): void {
      memoryInjectionEnabled = Boolean(next);
      console.warn(
        `[shanhai] memory injection hot-toggle → ${memoryInjectionEnabled ? 'enabled' : 'disabled'} (下一条消息生效)`,
      );
    },
    // P3：显式点赞 / 点踩 → utility 更新（异步，失败由 wrapHandler 转成错误包）
    async feedback(id: string, signal: 'useful' | 'not_useful') {
      const r = await runtime.memoryService.feedback({
        id: id as never,
        signal,
      });
      if (!r.ok) throw r.error;
      return {
        entryId: String(r.value.id),
        utility: r.value.utility ?? 0.5,
        confidence: r.value.confidence,
        status: r.value.status,
      };
    },
    // P3：「为什么注入这条」→ 最近 10 次曝光
    why(id: string) {
      return runtime.memoryService.why(id as never);
    },
    // P4：用户编辑 / 删除（emit 信号是默认行为，模型工具路径已显式关闭）
    async update(id: string, patch) {
      const r = await runtime.memoryService.update(id as never, patch as never);
      if (!r.ok) throw r.error;
      return toMemoryView(r.value);
    },
    async remove(id: string) {
      const r = await runtime.memoryService.remove(id as never);
      if (!r.ok) throw r.error;
      return { ok: true as const };
    },
    // P4：待确认队列
    reviewQueue() {
      return runtime.memoryGovernanceRepo.listReviews(memoryScopeKey).map((item) => ({
        id: item.id,
        kind: item.kind,
        reason: item.reason,
        entryIds: item.entryIds.map(String),
        suggestedAction: item.suggestedAction,
        summary: item.summary,
        status: item.status,
        createdAt: item.createdAt,
      }));
    },
    async resolveReview(id: string, action: string) {
      const item = await runtime.memoryConsolidation.resolveReview({
        id,
        action: action as never,
        scopeKey: memoryScopeKey,
      });
      return item
        ? {
            id: item.id,
            kind: item.kind,
            reason: item.reason,
            entryIds: item.entryIds.map(String),
            suggestedAction: item.suggestedAction,
            summary: item.summary,
            status: item.status,
            createdAt: item.createdAt,
          }
        : null;
    },
    // P4：固化（dryRun 由 UI 显式传 false 才落库）
    async consolidate(dryRun: boolean) {
      const report = await runtime.memoryService.consolidate(memoryScopeKey, memoryScope, {
        dryRun,
      });
      return {
        dryRun: report.dryRun,
        clusters: report.clusters,
        merged: report.merged,
        conflicted: report.conflicted,
        reviewQueued: report.reviewQueued,
        archived: report.archived,
        canonicalIds: report.canonicalIds.map(String),
        proposals: report.proposals.map((p) => ({
          kind: p.kind,
          support: p.support,
          markdown: p.markdown,
        })),
      };
    },
    // P4：AGENTS.md 提案（只返回文本，不写仓库）
    agentsProposal() {
      const proposals = runtime.memoryService.proposeAgentsMd(memoryScopeKey, memoryScope);
      return {
        markdown: proposals.map((p) => p.markdown).join('\n'),
        proposals: proposals.map((p) => ({
          kind: p.kind,
          support: p.support,
          markdown: p.markdown,
        })),
      };
    },
    // P4：Pack 预览 / 刷新 / 版本 / 回滚
    packPreview() {
      const preview = runtime.memoryPackService.preview(memoryScopeKey, memoryScope);
      if (!preview) return null;
      return {
        id: `preview-v${preview.version}`,
        version: preview.version,
        contentHash: preview.contentHash,
        tokens: preview.tokens,
        entryCount: preview.entryIds.length,
        status: 'preview',
        publishedAt: new Date().toISOString(),
        renderedText: preview.renderedBlock,
        pinned: false,
      };
    },
    packRefresh() {
      const snapshot = runtime.refreshMemoryPack();
      if (!snapshot) return null;
      return {
        id: snapshot.id,
        version: snapshot.version,
        contentHash: snapshot.contentHash,
        tokens: snapshot.tokens,
        entryCount: snapshot.entryIds.length,
        status: 'published',
        publishedAt: snapshot.publishedAt,
        renderedText: snapshot.renderedBlock,
        pinned: snapshot.pinned,
      };
    },
    packVersions() {
      return runtime.memoryPackService.listVersions(memoryScopeKey).map((record) => ({
        id: record.id,
        version: record.version,
        contentHash: record.contentHash,
        tokens: record.tokens,
        entryCount: record.entryCount,
        status: record.status,
        publishedAt: record.publishedAt,
        renderedText: record.renderedText,
        pinned: record.pinned,
      }));
    },
    packRollback(version: number) {
      const snapshot = runtime.memoryPackService.rollback(memoryScopeKey, version);
      if (!snapshot) return null;
      return {
        id: snapshot.id,
        version: snapshot.version,
        contentHash: snapshot.contentHash,
        tokens: snapshot.tokens,
        entryCount: snapshot.entryIds.length,
        status: 'published',
        publishedAt: snapshot.publishedAt,
        renderedText: snapshot.renderedBlock,
        pinned: snapshot.pinned,
      };
    },
  });
  // 启动时跑一次 M2 清理（幂等：handler 内部会写 staleArchiveAppliedAt）
  // §Settings-redesign（v1.91+）：archiveStale 现在归档的是「未命中过的候选」
  // （hitCount=0 + content.length>=minChars），所以首启时多半能归档真正用不上的
  // 候选。staleArchiveAppliedAt 仍照写，避免重复跑同一批。
  try {
    const result = memoryHandler.archiveStale();
    if (result.archived > 0) {
      console.warn(`[shanhai] M2 archiveStale 一次性清理，归档 ${result.archived} 条未用过的候选`);
    }
  } catch (e) {
    console.warn('[shanhai] M2 archiveStale 失败，不影响启动：', e);
  }

  // M5/M6（v1.87）：记忆设置 IPC（list / setInjection / archiveStale）
  //   命名走 shanhai.memorySettings.*（避开 IPC_WHITELIST 里的 shanhai.memory.list/update 占位 stub，
  //   避免与 IpcRouter.attachToIpcMain 的 ipcMain.handle 撞名）。
  //
  //   与 shanhai.window.* 范式不同的是：window.* 走 plain JSON 回包（renderer 已知
  //   是直调 BrowserWindow 同步动作，不需要 envelope），但 memorySettings.* 的
  //   业务结果走通用 ShanhaiApi.invoke 路径，preload 把请求包成 IpcRequestEnvelope，
  //   并期望主进程按 IpcResponseEnvelope 格式回包（renderer 端按 env.ok / env.result 解包）。
  //   IpcRouter.attachToIpcMain 已经按这条约定自动包 envelope；直挂的 ipcMain.handle
  //   没有这个包装 —— 因此这里显式 wrap。失败也走 envelope 错误形态，renderer 不会误判。
  function wrapHandler<TParams, TResult>(
    channel: IpcChannel,
    fn: (params: TParams) => TResult | Promise<TResult>,
  ): (
    event: unknown,
    envelope: IpcRequestEnvelope<TParams>,
  ) => Promise<IpcResponseEnvelope<TResult>> {
    return ipcWrap.wrapHandler<TParams, TResult>(channel, fn);
  }
  // 审批模式（strict / balanced / open）读写：Guard 内存态 + settings 文件双写，
  //   切换后对下一次工具调用立即生效（Guard.setMode 会清决策缓存）。
  const permissionSettingsHandler = attachPermissionSettingsIpc({
    dataDir: opts.dataDir,
    getMode: () => runtime.guard.getMode(),
    onModeChange: (mode) => runtime.guard.setMode(mode),
  });
  ipcMain.handle(
    'shanhai.permission.mode.get',
    wrapHandler('shanhai.permission.mode.get', () => permissionSettingsHandler.getMode()),
  );
  ipcMain.handle(
    'shanhai.permission.mode.set',
    wrapHandler<{ mode?: unknown }, unknown>('shanhai.permission.mode.set', (params) => {
      const result = permissionSettingsHandler.setMode(params?.mode);
      // 旧 handler 把业务错误放在 ok:true 的 result.error 里 → renderer 无法区分。
      // 这里抛错，wrapHandler 会包成 ok:false（E_INTERNAL + userMessage），
      // renderer 据此回滚模式并展示错误。
      if ('error' in result) throw new Error(result.error);
      return result;
    }),
  );
  ipcMain.handle(
    'shanhai.memorySettings.list',
    wrapHandler('shanhai.memorySettings.list', () => memoryHandler.list()),
  );
  ipcMain.handle(
    'shanhai.memorySettings.setInjection',
    wrapHandler<{ enabled: boolean }, { ok: true }>(
      'shanhai.memorySettings.setInjection',
      (params) => memoryHandler.setInjection(Boolean(params?.enabled)),
    ),
  );
  ipcMain.handle(
    'shanhai.memorySettings.archiveStale',
    wrapHandler('shanhai.memorySettings.archiveStale', () => memoryHandler.archiveStale()),
  );
  // §Settings-redesign（v1.91+）：清空全部记忆。envelope 走通；
  // purgeAll 是 async，wrapHandler 默认会 await Promise 并把结果包进 result。
  ipcMain.handle(
    'shanhai.memorySettings.purgeAll',
    wrapHandler('shanhai.memorySettings.purgeAll', () => memoryHandler.purgeAll()),
  );
  // P3：记忆价值闭环（点赞/点踩 + 为什么注入）
  ipcMain.handle(
    'shanhai.memorySettings.feedback',
    wrapHandler<{ id: string; signal: 'useful' | 'not_useful' }, unknown>(
      'shanhai.memorySettings.feedback',
      (params) => memoryHandler.feedback(String(params?.id ?? ''), params?.signal),
    ),
  );
  ipcMain.handle(
    'shanhai.memorySettings.why',
    wrapHandler<{ id: string }, unknown>('shanhai.memorySettings.why', (params) =>
      memoryHandler.why(String(params?.id ?? '')),
    ),
  );
  // P4：编辑 / 删除 / 待确认 / 固化 / 提案 / Pack
  ipcMain.handle(
    'shanhai.memorySettings.update',
    wrapHandler<{ id: string; patch: Record<string, unknown> }, unknown>(
      'shanhai.memorySettings.update',
      (params) =>
        memoryHandler.update(
          String(params?.id ?? ''),
          (params?.patch ?? {}) as Parameters<typeof memoryHandler.update>[1],
        ),
    ),
  );
  ipcMain.handle(
    'shanhai.memorySettings.remove',
    wrapHandler<{ id: string }, unknown>('shanhai.memorySettings.remove', (params) =>
      memoryHandler.remove(String(params?.id ?? '')),
    ),
  );
  ipcMain.handle(
    'shanhai.memorySettings.reviewQueue',
    wrapHandler('shanhai.memorySettings.reviewQueue', () => memoryHandler.reviewQueue()),
  );
  ipcMain.handle(
    'shanhai.memorySettings.resolveReview',
    wrapHandler<{ id: string; action: string }, unknown>(
      'shanhai.memorySettings.resolveReview',
      (params) =>
        memoryHandler.resolveReview(String(params?.id ?? ''), String(params?.action ?? '')),
    ),
  );
  ipcMain.handle(
    'shanhai.memorySettings.consolidate',
    wrapHandler<{ dryRun?: boolean }, unknown>('shanhai.memorySettings.consolidate', (params) =>
      memoryHandler.consolidate(params?.dryRun !== false),
    ),
  );
  ipcMain.handle(
    'shanhai.memorySettings.agentsProposal',
    wrapHandler('shanhai.memorySettings.agentsProposal', () => memoryHandler.agentsProposal()),
  );
  ipcMain.handle(
    'shanhai.memorySettings.packPreview',
    wrapHandler('shanhai.memorySettings.packPreview', () => memoryHandler.packPreview()),
  );
  ipcMain.handle(
    'shanhai.memorySettings.packRefresh',
    wrapHandler('shanhai.memorySettings.packRefresh', () => memoryHandler.packRefresh()),
  );
  ipcMain.handle(
    'shanhai.memorySettings.packVersions',
    wrapHandler('shanhai.memorySettings.packVersions', () => memoryHandler.packVersions()),
  );
  ipcMain.handle(
    'shanhai.memorySettings.packRollback',
    wrapHandler<{ version: number }, unknown>('shanhai.memorySettings.packRollback', (params) =>
      memoryHandler.packRollback(Number(params?.version ?? 0)),
    ),
  );

  // §19 M5+ / v1.92+ Models-rescue：模型设置 IPC（catalog CRUD + 默认）。
  //   6 个 channel 全部走 IPC_ROUTER_SKIPLIST（不进 IpcRouter），由 main.ts 直挂。
  //   数据源：
  //     - catalog: <dataDir>/models.json（与 mcp.json / memory-settings.json 同型）
  //     - session 绑定: SQLite session.active_model_id（runtime.sessionRepo）
  //   sessionRepo 通过 runtime handle 反射取（与 ipc-router 等模块同型 duck-type cast）。
  const sessionRepo = (
    runtime as unknown as {
      sessionRepo?: {
        getById: (id: string) => { activeModelId: string | null } | null;
        setActiveModel: (id: string, modelId: string | null) => void;
      };
    }
  ).sessionRepo;
  if (!sessionRepo) {
    console.warn(
      '[shanhai] sessionRepo not exposed on runtime handle; session-level model binding disabled',
    );
  }
  const modelsHandler = attachModelsSettingsIpc({
    dataDir: opts.dataDir,
    getSessionActiveModelId: (sessionId) => {
      if (!sessionRepo) return null;
      try {
        return sessionRepo.getById(sessionId as never)?.activeModelId ?? null;
      } catch {
        return null;
      }
    },
  });
  // catalog CRUD
  ipcMain.handle(
    'shanhai.models.list',
    wrapHandler('shanhai.models.list', () => modelsHandler.list()),
  );
  ipcMain.handle(
    'shanhai.models.add',
    wrapHandler('shanhai.models.add', (params: never) => modelsHandler.add(params)),
  );
  ipcMain.handle(
    'shanhai.models.update',
    wrapHandler('shanhai.models.update', (params: never) => modelsHandler.update(params)),
  );
  ipcMain.handle(
    'shanhai.models.remove',
    wrapHandler('shanhai.models.remove', (params: never) => modelsHandler.remove(params)),
  );
  ipcMain.handle(
    'shanhai.models.setDefault',
    wrapHandler('shanhai.models.setDefault', (params: never) => modelsHandler.setDefault(params)),
  );
  // §19 M5+ / v1.92+ Models-rescue：模型配置探活（铸·模提交前真实发一次最简 chat）。
  //   不写盘，仅网络可达性 + 鉴权校验；成功后才让 UI 调 add / update 落盘。
  //   handler 是 async —— wrapHandler 默认 await Promise（§Settings-redesign §B.5 contract）。
  ipcMain.handle(
    'shanhai.models.testValidity',
    wrapHandler('shanhai.models.testValidity', (params: never) =>
      modelsHandler.testValidity(params),
    ),
  );
  // §19 M5+ / v1.92+ Models-rescue：per-session 模型绑定（写 SQLite）
  //   envelope: { sessionId, modelId | null }
  //   handler: setActiveModel 写盘 → resolveModelForSession 拿视图 → 返 envelope
  //   UI 端调此 channel 后：
  //     - 立即刷新右栏 maxContext（renderer 端按 model.maxContext 渲染）
  //     - mid-run 切换：先 session.interrupt → 本 channel → session.send（新 run 走新 provider）
  ipcMain.handle(
    'shanhai.session.setActiveModel',
    wrapHandler<{ sessionId: string; modelId: string | null }, never>(
      'shanhai.session.setActiveModel',
      (params) => {
        if (!sessionRepo) {
          return {
            ok: false,
            error: {
              code: 'E_NOT_READY',
              userMessage: 'sessionRepo not bound, per-session model binding unavailable',
              retryable: false,
            },
          } as never;
        }
        const sid = params?.sessionId as import('@shanhai/contracts').SessionId;
        if (typeof sid !== 'string' || sid.length === 0) {
          return {
            ok: false,
            error: {
              code: 'E_BAD_REQUEST',
              userMessage: 'sessionId required',
              retryable: false,
            },
          } as never;
        }
        try {
          sessionRepo.setActiveModel(sid, params.modelId ?? null);
        } catch (e) {
          return {
            ok: false,
            error: {
              code: 'E_NOT_FOUND',
              userMessage: `session.setActiveModel failed: ${(e as Error)?.message ?? String(e)}`,
              retryable: false,
            },
          } as never;
        }
        return modelsHandler.setSessionActiveModel({
          sessionId: sid,
          modelId: params.modelId ?? null,
        }) as never;
      },
    ),
  );
  // §19 M5+ / v1.92+ Models-rescue：renderer 端右栏顶部 contextWindow 拉取入口
  //   - 单次 IPC 拿解析后的 model card（含 maxContext / displayName）
  //   - 解析路径：session.activeModelId → catalog.activeModelId → null
  ipcMain.handle(
    'shanhai.session.getActiveModel',
    wrapHandler<{ sessionId: string }, never>('shanhai.session.getActiveModel', (params) => {
      const sid = params?.sessionId as import('@shanhai/contracts').SessionId;
      if (typeof sid !== 'string' || sid.length === 0) {
        return {
          ok: false,
          error: {
            code: 'E_BAD_REQUEST',
            userMessage: 'sessionId required',
            retryable: false,
          },
        } as never;
      }
      return modelsHandler.getSessionActiveModel({ sessionId: sid }) as never;
    }),
  );

  // §19 M5-06 — 崩溃现场捕获 + 自动重启（3 次上限）
  //   CrashWatcher 接 process.on('uncaughtException' / 'unhandledRejection') →
  //   写 <dataDir>/crashes/crash-<ts>.json + emit('recovered' / 'stop')。
  //   onBeforeRestart 钩子允许上层加 backoff / 限流；本卡先用默认 'restart'。
  const crashWatcher = new CrashWatcher({
    dataDir: opts.dataDir,
    ...(typeof process !== 'undefined' &&
    process.versions &&
    typeof process.versions['electron'] === 'string'
      ? { electronVersion: process.versions['electron'] }
      : {}),
    onBeforeRestart: () => 'restart',
  });
  crashWatcher.attach(runtime);
  // 冷启动成功（attach 后未触发崩溃）→ 标记 count 清零
  //   这里与实际语义：「runtime 成功 boot 进入 ready」 → 算冷启动成功
  crashWatcher.markColdStartSucceeded();

  // §19 M5-06 — 桌面端崩溃循环订阅：renderer 可通过 ipc 订阅 `shanhai.runtime.crash_limit_reached`
  //   本层只暴露注册入口；具体推送由 ipc-router.ts 在 §19 M5-06 增补 channel handler
  //   实现（renderer 端 §0.1 硬规则 9：保持纯展示；崩溃提示由本端推）。
  const crashLimitListeners = new Set<(payload: CrashPayload) => void>();
  crashWatcher['opts'].onEvent = (_e: 'recovered' | 'stop', p: CrashWatcherPayload): void => {
    const payload: CrashPayload = {
      crashCount: p.crashCount,
      lastCrashFile: p.lastCrashFile,
      restarted: p.restarted,
      at: p.at,
      ...(p.cause ? { cause: p.cause } : {}),
    };
    void payload; // suppress unused warning when conditional branches are skipped
    if (p.restarted === false && (p.crashCount ?? 0) >= 3) {
      // 连续 3 次崩溃 → stop
      for (const cb of crashLimitListeners) cb(payload);
    } else if (p.restarted === true) {
      // 恢复事件由 ipc-router 推 `shanhai.runtime.recovered`（§245）
      //   本端仅记录日志；renderer 通过 ipc 接收（与 §3559 heartbeat channel 同型）
      console.warn(
        `[shanhai] runtime recovered after crash (count=${p.crashCount}, file=${p.lastCrashFile})`,
      );
    }
  };

  // IPC 路由（§19 M5-08 / ADR-0042 Step 1：注入 pool 以启用多 session 入口；
  //   §19 M5-16 / ADR-0045：注入 guard 以启用权限规则管理 3 channel；
  //   §19 M5-09 / ADR-0046：注入 history 以启用会话历史管理 5 channel）

  // §19 M4-09 / ADR-0052：Skills 加载器路由依赖（SkillsLoaderRuntime）
  //   skillsLoader 已在 bootstrapRuntime 之前构造（line 132）；此处仅注入 IpcRouter。
  // §19 M4-11 / ADR-0054：Slash 命令注册表（builtin 16 + skill extras）
  //   slashRegistry 持 builtinHandlers 闭包，handler 内 currentSessionId 留 null
  //   （§14.6 行为：no active session → 友好文案）；renderer 通过 IPC envelope 的
  //   sessionId 字段会刷新到 caller 状态（v2 留 — 现状 handler 已经能用，
  //   sessionId 透传问题留 §14.6 续卡）。
  const slashRegistry = createBuiltinSlashCommandRegistry({
    memoryService: runtime.memoryService,
    guard: runtime.guard,
    costCap: runtime.costCap,
    history: runtime.historyService,
    currentSessionId: null,
    ...(skillsLoader ? { skillsLoader } : {}),
  });

  // §19 M4-04 / ADR-0062：MCP 管理 UI 装配
  //   1) McpBridge 单例（§9.5 三传输调度）
  //   2) 启动时读 dataDir/mcp.json，把 enabled servers 全部 connectAll
  //   3) attachToRegistry 把 MCP tool 注册到 runtime 的 ToolRegistry
  //   4) 注入到 IpcRouter 让 8 channel handler 可用
  const {
    McpBridge,
    loadMcpConfigAt,
    saveMcpConfigAt,
    ensureBrowserServer,
    resolveBrowserHostLaunch,
  } = await import('@shanhai/plugins');
  const mcpBridge = new McpBridge();
  let mcpConfig = loadMcpConfigAt(opts.dataDir);
  // ADR-0090：首次启动注入 Browser Host（已存在 id="browser" 时原样保留）。
  //   dev 指向 packages/browser-agent/dist/mcp/main.js；
  //   打包态指向 resources/browser-host/main.mjs（extraResources，asar 外）。
  //   vitest 环境不注入：测试不应真实拉起 Browser Host 子进程。
  const browserLaunch =
    process.env['VITEST'] === undefined
      ? resolveBrowserHostLaunch({
          isElectron: true,
          resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
        })
      : null;
  const ensuredBrowser = ensureBrowserServer(mcpConfig, browserLaunch);
  if (ensuredBrowser.changed) {
    mcpConfig = ensuredBrowser.config;
    saveMcpConfigAt(opts.dataDir, mcpConfig);
    console.warn('[shanhai] browser server 已写入 mcp.json（可在 MCP 设置中禁用）');
  } else if (ensuredBrowser.reason === 'no-launch') {
    console.warn('[shanhai] browser server 未注入：未找到 Browser Host 入口');
  }
  const mcpEnabled = mcpConfig.servers.filter((s) => s.enabled);
  if (mcpEnabled.length > 0) {
    await mcpBridge.connectAll(mcpEnabled);
    mcpBridge.attachToRegistry(runtime.toolRegistry);
    // §19 M4-11 续 / v1.80 / ADR-0072：§9.5 规则 6 端到端接线 —— MCP prompts → 斜杠命令（§9.8）。
    //   registerPrompts 遍历 conn.prompts，为每个 prompt 注册 `mcp__<serverId>__<name>`
    //   命令并注入真调 bridge.getPrompt 的 handler；renderer 经
    //   `shanhai.slash.invoke` 通道（IpcRouter 已接线，#ADR-0054）即可真跑。
    //   此前该桥接层（registerPrompts）仅单测覆盖，生产装配从未调用（v1.79 §89.11 遗留项）。
    mcpBridge.registerPrompts(slashRegistry);
  }

  // 主窗口（先于 IpcRouter 创建；§B.3.c 装配需要 webContents 构造 sink）
  //   [DEV] center:true 让窗口强制居中主屏（避免多屏场景窗口被推到屏幕外）
  //   titleBarStyle: 'hidden' 隐藏 OS 默认标题栏；renderer 接管整套楣头
  //     （朱砂品牌条 + 自定义 min/max/close），与 §14.4 调色板完全统一。
  //   icon: 走 @shanhai/desktop/resources/icons/icon.ico（build:icon 生成的多分辨率 ICO），
  //     dev 模式启动即生效（Windows 任务栏 / Alt-Tab / 标题栏左上角小图）。
  //     必须是 ICO **路径**而不是 PNG：Electron 把 PNG/ICO 读成位图只会取最大的一档，
  //     交给 Windows 自己按任务栏尺寸挑分辨率才够清晰（同 shanhai-bestiary 的做法）。
  //   backgroundColor 设为玄夜（§14.4 / tokens.css --zh-bg），避免首屏白闪。
  const windowIcon = await resolveWindowIcon(import.meta.url);
  const trayIcon = await resolveTrayIcon(import.meta.url);
  const window = new BrowserWindowCtor({
    width: 1280,
    height: 800,
    show: false,
    center: true,
    title: '山海烛龙 · shanhai-coding',
    backgroundColor: '#0b0c10',
    titleBarStyle: 'hidden',
    ...(windowIcon ? { icon: windowIcon } : {}),
    webPreferences: {
      ...SECURITY_PRESET_WEB_PREFERENCES,
      preload: opts.preloadEntry,
    },
  });
  permissionNotifyWindow = window;
  window.once('ready-to-show', () => {
    window.show();
    window.focus();
  });
  // 注：window.on('closed') 必须在 ipc 创建后再挂（依赖 ipc 句柄）—— 见下方

  // v1.83+ 阶段 D — 自定义标题栏：renderer 接管 OS 标题栏（titleBarStyle:'hidden'），
  //   这里挂一组 ipcMain.handle 让 renderer 通过 shanhai.window.* 通道控制窗口。
  //   不走 IpcRouter：这些操作不参与 envelope envelope / runtime 业务流，
  //   是 BrowserWindow 直接调用，回包结构简单（boolean / undefined）。
  //   ipcMain 已在 startDesktop 顶部 await import('electron') 解构出来（line 70）。
  ipcMain.handle('shanhai.window.minimize', () => {
    window.minimize();
  });
  ipcMain.handle('shanhai.window.unmaximize', () => {
    if (window.isMaximized()) window.unmaximize();
  });
  ipcMain.handle('shanhai.window.maximize', () => {
    if (!window.isMaximized()) window.maximize();
  });
  ipcMain.handle('shanhai.window.toggleMaximize', () => {
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.handle('shanhai.window.close', () => {
    window.close();
  });
  ipcMain.handle('shanhai.window.isMaximized', () => window.isMaximized());

  // v1.83+ 阶段 D — 自定义标题栏：把窗口 maximize / unmaximize / enter-full-screen
  //   状态变化推到 renderer（用于切换 max 按钮图标 + 决定拖拽热区）。
  //   用独立的 'shanhai.window.state' 通道（与 'shanhai.event' 业务流分开），
  //   payload 是 { isMaximized: boolean }。renderer 通过 ipcRenderer.on 订阅。
  const pushWindowState = (): void => {
    if (window.isDestroyed()) return;
    try {
      window.webContents.send('shanhai.window.state', { isMaximized: window.isMaximized() });
    } catch {
      /* swallow — 关闭路径上可能 webContents 已 unavailable */
    }
  };
  window.on('maximize', pushWindowState);
  window.on('unmaximize', pushWindowState);
  window.on('enter-full-screen', pushWindowState);
  window.on('leave-full-screen', pushWindowState);

  // ─── 人工审核：把挂起的权限请求推给 renderer ────────────────────────────
  //   链路：ToolPipeline(ask) → permissionBroker.request() → 本订阅 → shanhai.event
  //   → renderer session-store 写 pendingPermission → PermissionDialog 弹卡。
  //   critical 敏感项（requiresReview）在卡片上只能「允许一次」。
  const unsubscribePermissionPush = permissionBroker.onRequest((view) => {
    if (window.isDestroyed()) return;
    const event: AgentEvent = {
      kind: 'permission.requested',
      runId: (view.runId ?? '') as RunId,
      requestId: view.requestId,
      detail: view.detail,
    };
    const envelope: IpcEventEnvelope = {
      channel: 'shanhai.event',
      sessionId: (view.sessionId ?? '') as SessionId,
      event,
      at: new Date().toISOString() as IpcEventEnvelope['at'],
    };
    try {
      window.webContents.send('shanhai.event', envelope);
    } catch {
      /* 窗口关闭路径上 webContents 可能不可用 */
    }
    console.warn(
      `[shanhai] permission requested id=${view.requestId} tool=${view.detail.toolName} review=${view.detail.requiresReview === true}`,
    );
  });

  // ─── 工作区（项目目录）绑定：list / pick / open / remove ─────────────────
  //   走 IPC_ROUTER_SKIPLIST：pick 需要 Electron dialog 与主窗口，且这些 channel
  //   不参与 runtime 业务流。open 成功后新会话自动落到新项目（session.create
  //   通过 getActiveWorkspace 取根）。
  const workspaceState = (): WorkspaceListResult => workspaces.list();
  ipcMain.handle(
    'shanhai.workspace.list',
    wrapHandler<void, WorkspaceListResult>('shanhai.workspace.list', () => workspaceState()),
  );
  ipcMain.handle(
    'shanhai.workspace.open',
    wrapHandler<WorkspaceOpenParams, WorkspaceStateResult>('shanhai.workspace.open', (params) => {
      if (!params || typeof params.root !== 'string' || params.root.length === 0) {
        throw new Error('workspace.open: root required');
      }
      return workspaces.open(params.root);
    }),
  );
  ipcMain.handle(
    'shanhai.workspace.remove',
    wrapHandler<WorkspaceRemoveParams, WorkspaceStateResult>(
      'shanhai.workspace.remove',
      (params) => {
        if (!params || typeof params.root !== 'string' || params.root.length === 0) {
          throw new Error('workspace.remove: root required');
        }
        return workspaces.remove(params.root);
      },
    ),
  );
  ipcMain.handle(
    'shanhai.workspace.pick',
    wrapHandler<void, WorkspacePickResult>('shanhai.workspace.pick', async () => {
      const result = await dialog.showOpenDialog(window, {
        title: '选择项目目录',
        buttonLabel: '绑定此目录',
        properties: ['openDirectory', 'createDirectory'],
      });
      const picked = result.filePaths[0];
      if (result.canceled || picked === undefined) {
        return { cancelled: true, state: workspaceState() };
      }
      return { cancelled: false, state: workspaces.open(picked) };
    }),
  );

  // ─── 中栏快捷入口：打开系统终端 / 资源管理器 ─────────────────────────────
  //   与 pick 同型走 IPC_ROUTER_SKIPLIST：主进程直挂，不参与 runtime 业务流。
  //   安全：root 必须命中已登记项目（resolveLaunchRoot 校验），且终端不拼命令行。
  const launchRoot = (params: WorkspaceLaunchParams | undefined): string =>
    resolveLaunchRoot(
      params?.root,
      workspaceState().projects.map((p) => p.root),
    );
  ipcMain.handle(
    'shanhai.workspace.openTerminal',
    wrapHandler<WorkspaceLaunchParams, WorkspaceLaunchResult>(
      'shanhai.workspace.openTerminal',
      async (params) => {
        await spawnWorkspaceTerminal(launchRoot(params));
        return { opened: true };
      },
    ),
  );
  ipcMain.handle(
    'shanhai.workspace.reveal',
    wrapHandler<WorkspaceLaunchParams, WorkspaceLaunchResult>(
      'shanhai.workspace.reveal',
      async (params) => {
        const message = await shell.openPath(launchRoot(params));
        if (message !== '') {
          throw new Error(`打开目录失败：${message}`);
        }
        return { opened: true };
      },
    ),
  );

  // ─── 资源卡片（ADR-0088）：stat / 系统打开 / 在文件夹中显示 ──────────────
  //   path 可为绝对路径或相对 workspaceRoot 的路径；主进程 realpath + 根目录
  //   包含判定后才放行，避免模型/渲染进程拿到任意本地文件。
  const resolveForAction = (params: ResourceActionParams | undefined): { file: string } => {
    if (!params || typeof params.path !== 'string' || params.path.trim().length === 0) {
      throw new Error('resource: path required');
    }
    const roots = resourceRoots();
    const base = pickBaseRoot(params.workspaceRoot, roots);
    const resolved = resolveResourcePath(params.path, roots, base);
    if (!resolved.ok) {
      throw new Error(`resource: ${resolved.reason} (${params.path})`);
    }
    return { file: resolved.file };
  };
  ipcMain.handle(
    'shanhai.resource.stat',
    wrapHandler<ResourceStatParams, ResourceStatResult>('shanhai.resource.stat', (params) => {
      if (!params || typeof params.path !== 'string') {
        throw new Error('resource.stat: path required');
      }
      const roots = resourceRoots();
      const base = pickBaseRoot(params.workspaceRoot, roots);
      return statResource(params.path, roots, base);
    }),
  );
  ipcMain.handle(
    'shanhai.resource.open',
    wrapHandler<ResourceActionParams, ResourceActionResult>(
      'shanhai.resource.open',
      async (params) => {
        const { file } = resolveForAction(params);
        const message = await shell.openPath(file);
        if (message !== '') throw new Error(`打开文件失败：${message}`);
        return { opened: true };
      },
    ),
  );
  ipcMain.handle(
    'shanhai.resource.reveal',
    wrapHandler<ResourceActionParams, ResourceActionResult>('shanhai.resource.reveal', (params) => {
      const { file } = resolveForAction(params);
      shell.showItemInFolder(file);
      return { opened: true };
    }),
  );

  // ─── 任务书（Mission）：规格驱动开发 ─────────────────────────────────────
  //   与 CLI 共用 @shanhai/cli 的执行器（状态机 / 防作弊 / CHANGELOG / 阶段门禁）。
  //   cwd = 当前激活工作区（规格文件所在目录）；过程事件通过独立通道推给 renderer。
  const missionService = createMissionService({
    getWorkspaceRoot: () => workspaces.getActiveRoot(),
    createRunner: (args) =>
      createDesktopMissionRunner({
        dataDir: args.dataDir,
        catalogDataDir: opts.dataDir,
        timeoutSec: args.timeoutSec,
      }),
    onEvent: (event) => {
      if (window.isDestroyed()) return;
      try {
        window.webContents.send('shanhai.mission.event', event);
      } catch {
        /* 窗口关闭路径上 webContents 可能不可用 */
      }
    },
  });
  attachMissionIpc({
    ipcMain,
    wrapHandler,
    service: missionService,
    pickDoc: (params: MissionPickDocParams): Promise<MissionPickDocResult> =>
      pickMissionDoc(window, workspaces.getActiveRoot(), params),
  });

  // ─── Wave 3c / ADR-0092：浏览器预览投屏推送链路 ────────────────────────
  //   browser MCP server（CDP screencast 帧 / 下载事件）→ 自定义 notification
  //   → mcpBridge.onNotification → webContents.send('shanhai.browser.preview.event')。
  //   帧是高频 UI 流：不进 shanhai.event 信封、不落 SQLite（ADR-0092 决策 1）。
  //   browser server 未连接 / SDK 传输未实现 onNotification 时返回 no-op 退订，
  //   面板无帧自然显示「预览未开启」，不产生任何错误（显式降级，ADR-0018）。
  mcpBridge.onNotification('browser', 'notifications/codel/browser_preview_frame', (params) => {
    if (window.isDestroyed()) return;
    try {
      const p = (params ?? {}) as {
        sessionId?: unknown;
        data?: unknown;
        mimeType?: unknown;
        width?: unknown;
        height?: unknown;
        timestamp?: unknown;
      };
      if (typeof p.data !== 'string' || p.data.length === 0) return;
      window.webContents.send('shanhai.browser.preview.event', {
        kind: 'frame',
        // §browser-session（ADR-0095）：帧必须带会话 id —— renderer 靠它过滤，
        //   否则切会话会看到别的会话的浏览器画面。
        sessionId: typeof p.sessionId === 'string' ? p.sessionId : '',
        data: p.data,
        mimeType: 'image/jpeg',
        width: typeof p.width === 'number' ? p.width : 0,
        height: typeof p.height === 'number' ? p.height : 0,
        timestamp: typeof p.timestamp === 'number' ? p.timestamp : Date.now(),
      });
    } catch {
      /* 窗口关闭路径上 webContents 可能不可用 */
    }
  });
  mcpBridge.onNotification('browser', 'notifications/codel/browser_download', (params) => {
    if (window.isDestroyed()) return;
    try {
      const p = (params ?? {}) as {
        sessionId?: unknown;
        state?: unknown;
        guid?: unknown;
        filename?: unknown;
        url?: unknown;
        totalBytes?: unknown;
      };
      if (typeof p.state !== 'string') return;
      window.webContents.send('shanhai.browser.preview.event', {
        kind: 'download',
        // §browser-session（ADR-0095）：下载事件同样带会话 id（renderer 按会话过滤）。
        sessionId: typeof p.sessionId === 'string' ? p.sessionId : '',
        state: p.state,
        ...(typeof p.guid === 'string' ? { guid: p.guid } : {}),
        ...(typeof p.filename === 'string' ? { filename: p.filename } : {}),
        ...(typeof p.url === 'string' ? { url: p.url } : {}),
        ...(typeof p.totalBytes === 'number' ? { totalBytes: p.totalBytes } : {}),
      });
    } catch {
      /* 窗口关闭路径上 webContents 可能不可用 */
    }
  });

  // ─── ADR-0094：终端镜像推送链路（与浏览器投屏并列的专用推送通道）──────
  //   TerminalService.onOutput/onState（main 进程内，kernel bootstrap 装配）
  //   → 16ms 微批合并 → webContents.send('shanhai.terminal.event', payload)。
  //   输出流是高频 UI 流（cat 大文件 / 构建日志洪峰）：不进 shanhai.event 信封、
  //   不落 SQLite（同 ADR-0092 决策 1）；洪峰保护 = 微批窗口 + 单终端 512KB
  //   强制冲刷。runtime 未暴露 terminals（旧内核）时整段跳过，面板显式降级。
  const terminalService = runtime.terminals;
  if (terminalService !== undefined) {
    // 双层 Map 而非 `${sessionId}|${terminalId}` 字符串 key：id 含分隔符时不会解析错位
    const terminalOutputBuf = new Map<string, Map<string, string[]>>();
    let terminalFlushTimer: NodeJS.Timeout | null = null;
    const flushTerminalOutput = (): void => {
      terminalFlushTimer = null;
      if (window.isDestroyed()) {
        terminalOutputBuf.clear();
        return;
      }
      for (const [sessionId, byTerminal] of terminalOutputBuf) {
        for (const [terminalId, chunks] of byTerminal) {
          const data = chunks.join('');
          if (data.length === 0) continue;
          try {
            window.webContents.send('shanhai.terminal.event', {
              kind: 'output',
              sessionId,
              terminalId,
              data,
              at: Date.now(),
            });
          } catch {
            /* 窗口关闭路径上 webContents 可能不可用 */
          }
        }
      }
      terminalOutputBuf.clear();
    };
    terminalService.onOutput((e) => {
      if (e.data.length === 0) return;
      let byTerminal = terminalOutputBuf.get(String(e.sessionId));
      if (byTerminal === undefined) {
        byTerminal = new Map<string, string[]>();
        terminalOutputBuf.set(String(e.sessionId), byTerminal);
      }
      const chunks = byTerminal.get(e.terminalId) ?? [];
      chunks.push(e.data);
      byTerminal.set(e.terminalId, chunks);
      const queued = chunks.reduce((n, c) => n + c.length, 0);
      if (queued >= 512 * 1024) {
        // 单终端积压超 512KB：立即冲刷，防止洪峰撑爆内存 / IPC
        flushTerminalOutput();
        return;
      }
      if (terminalFlushTimer === null) {
        terminalFlushTimer = setTimeout(flushTerminalOutput, 16);
      }
    });
    terminalService.onState((e) => {
      if (window.isDestroyed()) return;
      try {
        window.webContents.send('shanhai.terminal.event', {
          kind: 'state',
          sessionId: String(e.sessionId),
          terminal: e.terminal,
        });
      } catch {
        /* 同上 */
      }
    });
  } else {
    console.warn('[shanhai] runtime 未暴露终端服务，终端镜像面板不可用（旧内核装配）');
  }

  // §B.3.c：用 webContents 装一个真 sink（替代原 console-like 占位）。
  //   链路：runtime 事件 → IpcRouter.route → this.sink.send → webContents.send('shanhai.event', env)。
  const sink = webContentsSink(window.webContents);

  // §remote-v1 / §remote-settings / §remote-sync：飞书远程桥句柄。
  //   router 创建早于 attachRemote，闭包在调用时读取最新值。
  let remote: AttachedRemote | null = null;

  const ipc = new IpcRouter({
    runtime,
    // §human-input §cross-restart-recovery：注入 SQLite-backed bridge 让
    //   shanhai.humanInput.listPending 路由可用（desktop 重启后立刻弹卡）。
    ...(runtime.humanInput ? { humanInput: runtime.humanInput } : {}),
    ...(runtime.pool ? { pool: runtime.pool } : {}),
    // §10.6 v2：多规则定时任务服务（schedule.* 8 条 channel）
    ...(runtime.scheduleService ? { scheduleService: runtime.scheduleService } : {}),
    // P2：运行中排队消息持久化（崩溃 / 重启后恢复）
    pendingInputRepo: runtime.pendingInputRepo,
    guard: runtime.guard,
    history: runtime.historyService,
    // §branch — 会话分支路由依赖（SessionBranchService）
    ...(runtime.sessionBranchService ? { sessionBranch: runtime.sessionBranchService } : {}),
    // §19 M5-18 / ADR-0048：仪表盘 v2 路由依赖（usage 句柄 + GlobalCostCap）
    usage: runtime.usageRepo,
    globalCostCap: runtime.costCap,
    // §19 M5-17 / ADR-0051：Trace 浏览器路由依赖（TraceRepository）
    ...(runtime.traceRepository ? { traceRepository: runtime.traceRepository } : {}),
    // §19 M4-09 / ADR-0052：Skills 加载器路由依赖（SkillsLoaderRuntime）
    ...(skillsLoader ? { skillsLoader } : {}),
    // §19 M4-11 / ADR-0054：Slash 命令注册表（builtin 16 + skill extras）
    slashRegistry,
    // §19 M4-04 / ADR-0062：MCP 管理 UI 路由依赖（McpBridge + dataDir）
    mcpBridge,
    dataDir: opts.dataDir,
    // 工作区：session.create / send 缺省落到当前激活项目
    getActiveWorkspace: () => workspaces.getActiveRoot(),
    // 会话改绑 / 新建时把目录登记进「最近使用项目」
    recordWorkspace: (root: string) => {
      try {
        workspaces.open(root);
      } catch {
        // 目录已被删除：保持既有列表，不阻断会话操作
      }
    },
    // 人工审核：permission.decide 真正释放挂起的工具调用
    permissionBroker,
    // §remote-sync：桌面端新建会话 → 飞书同步话题（未启用远程时是 no-op）
    onSessionCreated: (info) => {
      if (remote === null) return;
      // §remote-auto-project：把桌面端用过的目录登记成手机端可选项
      try {
        registerAutoProject(opts.dataDir, { workspaceRoot: info.workspaceRoot });
      } catch {
        // 登记失败不影响同步
      }
      void remote.service.notifySessionCreated(info).catch((e: unknown) => {
        console.warn(`[shanhai] remote session sync failed: ${(e as Error).message}`);
      });
    },
    // 皮肤系统：SkinRepository 句柄（shanhai.skin.* 通道路由）
    ...(runtime.skinRepo ? { skinRepo: runtime.skinRepo } : {}),
    // §B.3.c：注入 webContents sink（IpcRouter.route 推 shanhai.event envelope 时调 send）
    sink,
    onRateLimit: (channel) => {
      console.warn(`[shanhai] ipc rate-limited: ${channel}`);
    },
  });

  // §B.3.c：把 router 接到 ipcMain —— 替代旧 webContents.on('ipc-message') 草稿。
  //   链路：renderer ipcRenderer.invoke(channel, envelope) → ipcMain.handle → router.handleEnvelope
  //   → router.handle(channel, params) → 返 IpcResponseEnvelope（envelope 完整含 requestId/at）。
  //   preload 端用 ipcRenderer.invoke 而非 send，配合 ipcMain.handle 形成 Promise 链，
  //   requestId 透传给 renderer 端 await 解析。
  ipc.attachToIpcMain(ipcMain);

  // §remote-v1 / §remote-settings：飞书远程桥。配置缺失 / 未启用时 attachRemote
  //   返回 null，桌面行为不变；设置页保存后可热重启（dispose + 重新装配）。
  // 关窗只隐藏：托盘常驻期间 run / 飞书审核不能被窗口关闭打断。
  //   常驻开关是 keepInTray —— 设置页停用远程后恢复"关窗即退出"。
  window.on('close', (event: unknown) => {
    // 只看 keepInTray（= 远程配置已启用）；不再要求 remote !== null，
    //   否则一次装配失败就会把「关闭」静默变成「退出」。
    if (isQuitting || !keepInTray) return;
    const ev = event as { preventDefault?: () => void };
    ev.preventDefault?.();
    window.hide();
  });

  const ensureRemoteTray = (): void => {
    if (tray !== null || trayIcon === undefined) return;
    try {
      tray = new Tray(trayIcon);
      const trayTooltip = (): string =>
        remote !== null
          ? 'shanhai · 飞书远程已启用'
          : `shanhai · 飞书远程未启动${remoteIssue !== null ? `：${remoteIssue}` : ''}`;
      tray.setToolTip(trayTooltip());
      const refreshTray = (): void => {
        if (tray === null) return;
        const s = remote?.status();
        tray.setToolTip(trayTooltip());
        tray.setContextMenu(
          Menu.buildFromTemplate([
            {
              label: '显示主窗口',
              click: () => {
                if (!window.isDestroyed?.()) {
                  window.show();
                  window.focus();
                }
              },
            },
            { type: 'separator' },
            {
              label:
                remote === null
                  ? '飞书远程：未启动'
                  : `飞书远程：${s?.connected === true ? '已连接' : '未连接'}`,
              enabled: false,
            },
            // 未启动时把原因直接摆在菜单里：打包版没有控制台，只写日志等于不可见
            ...(remote === null && remoteIssue !== null
              ? [{ label: `原因：${clipTrayLabel(remoteIssue)}`, enabled: false }]
              : []),
            { label: `待处理：${s?.pending ?? 0}`, enabled: false },
            remote === null
              ? {
                  label: '重试连接',
                  click: () => {
                    void restartRemote();
                  },
                }
              : {
                  label: '停用飞书远程',
                  click: () => {
                    void stopRemote();
                  },
                },
            { type: 'separator' },
            {
              label: '退出 shanhai',
              click: () => {
                isQuitting = true;
                app.quit();
              },
            },
          ]),
        );
      };
      refreshTray();
      trayTimer = setInterval(refreshTray, 15_000);
      tray.on('click', () => {
        if (!window.isDestroyed?.()) {
          window.show();
          window.focus();
        }
      });
    } catch (e) {
      console.warn(`[shanhai] tray init failed: ${(e as Error).message}`);
      tray = null;
    }
  };

  const stopRemote = async (): Promise<void> => {
    const current = remote;
    remote = null;
    keepInTray = false;
    // 主动停用不是「启动失败」：清掉原因，避免托盘继续显示上一次的报错
    remoteIssue = null;
    if (current !== null) await current.dispose().catch(() => undefined);
    if (trayTimer !== null) {
      clearInterval(trayTimer);
      trayTimer = null;
    }
    try {
      tray?.destroy();
    } catch {
      // ignore
    }
    tray = null;
  };

  const startRemote = async (): Promise<{ ok: boolean; error: string | null }> => {
    if (remote !== null) return { ok: true, error: null };
    // §remote-resident：常驻与「桥是否装配成功」解耦。
    //   配置层启用（remote.json enabled=true）即保持托盘常驻 + 关窗隐藏；
    //   装配失败只降级为「未启动」，不静默把「关闭」变成「退出」。
    const configured = readRemoteSettingsFile(opts.dataDir).file.enabled === true;
    const retainTrayIfConfigured = (): void => {
      if (!configured) return;
      keepInTray = true;
      ensureRemoteTray();
    };
    try {
      remote = await attachRemote({
        runtime,
        permissionBroker,
        missionService,
        dataDir: opts.dataDir,
        // §remote-context：与桌面右栏同一数据源（usage.lastPromptTokens / 当前模型 maxContext）
        contextUsage: (sessionId) => {
          try {
            const used = runtime.usageRepo.sessionAggregate(sessionId).lastPromptTokens;
            if (used === null) return null;
            const row = (
              runtime as unknown as {
                sessionRepo?: { getById: (id: string) => { activeModelId: string | null } | null };
              }
            ).sessionRepo?.getById(sessionId);
            const total =
              resolveSessionWindowTokens(
                {
                  dataDir: opts.dataDir,
                  getSessionActiveModelId: () => row?.activeModelId ?? null,
                },
                sessionId as never,
              ) ?? 120_000;
            return { used, total };
          } catch {
            return null;
          }
        },
        logger: createRemoteFileLogger(opts.dataDir, (message, detail) => {
          if (detail === undefined) console.warn(message);
          else console.warn(message, detail);
        }),
      });
    } catch (e) {
      remoteIssue = (e as Error).message;
      retainTrayIfConfigured();
      return { ok: false, error: remoteIssue };
    }
    if (remote === null) {
      const loaded = await loadRemoteSettings(opts.dataDir);
      remoteIssue = loaded.reason ?? '远程配置未启用';
      retainTrayIfConfigured();
      return { ok: false, error: remoteIssue };
    }
    remoteIssue = null;
    keepInTray = true;
    ensureRemoteTray();
    return { ok: true, error: null };
  };

  const restartRemote = async (): Promise<{ ok: boolean; error: string | null }> => {
    await stopRemote();
    return startRemote();
  };

  // §remote-settings：设置页 IPC（get / set / status / restart）
  const remoteSettingsHandler = attachRemoteSettingsIpc({
    dataDir: opts.dataDir,
    status: () => (remote === null ? null : remote.status()),
    issue: () => remoteIssue,
    restart: restartRemote,
  });
  ipcMain.handle(
    'shanhai.remoteSettings.get',
    wrapHandler('shanhai.remoteSettings.get', () => remoteSettingsHandler.get()),
  );
  ipcMain.handle(
    'shanhai.remoteSettings.set',
    wrapHandler<RemoteSettingsSaveParams, RemoteSettingsSaveResult>(
      'shanhai.remoteSettings.set',
      (params) => remoteSettingsHandler.set(params),
    ),
  );
  ipcMain.handle(
    'shanhai.remoteSettings.status',
    wrapHandler('shanhai.remoteSettings.status', () => remoteSettingsHandler.status()),
  );
  ipcMain.handle(
    'shanhai.remoteSettings.restart',
    wrapHandler('shanhai.remoteSettings.restart', () => remoteSettingsHandler.restart()),
  );

  const started = await startRemote();
  if (!started.ok) {
    // attachRemote 内部已记录详细原因；这里只标记未启动，避免重复刷屏。
    console.warn('[shanhai] remote bridge not attached');
  }

  // §dedupe-fix：renderer 重载（Ctrl+R / dev HMR / 渲染进程重建）时清掉上一代 renderer
  //   遗留的事件订阅路由。否则旧 route 仍指向同一个 webContents，新 renderer 再
  //   subscribe 后同一 AgentEvent 会被 forward 多次 —— 不带 seq 的 user.choice.recorded
  //   因此会重复渲染「我选了 X」。窗口真正关闭仍走下面的 dispose（全量清理）。
  window.webContents.on('did-start-loading', () => {
    ipc.resetRendererSubscriptions();
  });

  // 窗口关闭时 dispose router（释放 subscribe / timers / 等）
  window.on('closed', () => {
    // 窗口没了 = 没人能审：挂起的审核一律拒绝，避免 run 永久悬空
    permissionBroker.cancelAll('window closed');
    unsubscribePermissionPush();
    void ipc.dispose();
  });

  // docs/PLAN-multi-session-parallel P10：主进程退出前优雅 abort 所有 in-flight run。
  //   时机：before-quit 在所有窗口收到 close 之前触发；这里 abort 后再 quit，
  //   LLM provider 收到 AbortSignal → 断流（已发 prompt 不可退，只断后续 token）。
  //   不抛错（§0.1 hard rule 10）：abortAllRuns 内部 try/catch 包裹。
  app.on('before-quit', () => {
    isQuitting = true;
    if (trayTimer !== null) {
      clearInterval(trayTimer);
      trayTimer = null;
    }
    try {
      tray?.destroy();
    } catch {
      // ignore
    }
    void remote?.dispose().catch(() => undefined);
    // 插件生命周期：unregister 工具 + deactivate（清 timer，如 bili-radar 采集循环）
    void pluginMount?.dispose().catch(() => undefined);
    try {
      skillsWatcher?.stop();
    } catch {
      // ignore
    }
    try {
      const out = ipc.abortAllRuns();
      if (out.abortedCount > 0) {
        console.warn(`[shanhai] before-quit aborted ${out.abortedCount} run(s)`);
      }
    } catch {
      // ignore
    }
    // 规则命中次数是节流落盘 → 退出前强制 flush，避免最后一次命中丢失
    try {
      runtime.guard.flushRuleStore();
    } catch {
      // ignore
    }
  });

  // 加载 renderer 入口（M6-05 之前用 vite dev server；占位 index.html）
  await window.loadURL(opts.rendererEntry);

  if (opts.devTools) {
    window.webContents.openDevTools();
  }

  return {
    ready: Promise.resolve({
      window,
      runtime,
      ipc: { handle: ipc.handle.bind(ipc), dispose: ipc.dispose.bind(ipc) },
    }),
    wireCheckpointRestore: (sessionId: SessionId): (() => void) =>
      wireCheckpointRestoreObserver(runtime, sessionId),
    // §19 M5-06 — 桌面端订阅「连续 3 次崩溃」（让上层 caller 如 IPC router 推给 renderer）
    onCrashLimitReached: (cb: (payload: CrashPayload) => void): (() => void) => {
      crashLimitListeners.add(cb);
      return () => crashLimitListeners.delete(cb);
    },
    async shutdown() {
      // §19 M5-06 — 主动 shutdown 不算崩溃 → detach watcher 不触发 capture
      crashWatcher.detach();
      permissionBroker.cancelAll('app shutdown');
      unsubscribePermissionPush();
      await remote?.dispose().catch(() => undefined);
      await ipc.dispose();
      await runtime.shutdown();
      window.close();
    },
  };
}

function focusMainWindow(): void {
  // 仅聚焦当前已开窗口；多窗口逻辑留待 M6
  // BrowserWindow.getAllWindows() 在 ambient 中未声明；此处省略
}

/** 任务书文档选择：走 Electron dialog（主进程直挂，renderer 不碰文件系统） */
async function pickMissionDoc(
  window: BrowserWindow,
  activeRoot: string | null,
  params: MissionPickDocParams,
): Promise<MissionPickDocResult> {
  const { dialog } = await import('electron');
  const label =
    params.kind === 'decisions'
      ? '裁决文档（DECISIONS.md）'
      : params.kind === 'changelog'
        ? '变更流水（CHANGELOG.md）'
        : '规格文档（AgentHub.md）';
  const defaultDir = (params.workspaceRoot ?? activeRoot ?? '').trim();
  const result = await dialog.showOpenDialog(window, {
    title: `选择${label}`,
    buttonLabel: '选择此文件',
    properties: ['openFile'],
    filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }],
    ...(defaultDir.length > 0 ? { defaultPath: defaultDir } : {}),
  });
  const picked = result.filePaths[0];
  if (result.canceled || picked === undefined) {
    return { cancelled: true, path: null };
  }
  return { cancelled: false, path: picked };
}

// ─── Electron 自执行入口检测 ─────────────────
export const IS_ELECTRON_ENTRY =
  typeof process !== 'undefined' &&
  typeof process.versions === 'object' &&
  Boolean(process.versions['electron']);

/**
 * v1.83+ 阶段 D — 解析 BrowserWindow 图标路径。
 *
 *   从 import.meta.url（main.ts 编译产物的物理位置）出发：
 *     - dev:   packages/desktop/dist/main/main.js  → ../../../resources/icons
 *     - prod:  app.asar/dist/main/main.js         → ../../../resources/icons（同样成立）
 *
 *   候选顺序：先 png 后 ico；命中任一即返回，未命中则返回 undefined（BrowserWindow 走默认 Electron 图标）。
 *   抛错路径（权限拒绝 / asar 损坏）一律吞掉，与 desktop 启动期不强依赖资源的契约一致。
 */
async function resolveWindowIcon(metaUrl: string): Promise<string | undefined> {
  const hereDir = dirname(fileURLToPath(metaUrl));
  // 优先 ICO：Windows 会自己按任务栏尺寸挑分辨率，PNG 只会被强缩 → 糊
  // 打包后图标在 process.resourcesPath/icons（electron-builder extraResources 拷过去的）
  const packaged = process.resourcesPath ? join(process.resourcesPath, 'icons') : null;
  const candidates = [
    packaged ? join(packaged, 'icon.ico') : null,
    join(hereDir, '..', '..', 'resources', 'icons', 'icon.ico'),
    join(hereDir, '..', 'resources', 'icons', 'icon.ico'),
    join(hereDir, '..', '..', 'resources', 'icons', 'icon.png'),
    join(hereDir, '..', 'resources', 'icons', 'icon.png'),
  ].filter((x): x is string => x !== null);
  const fs = await import('node:fs');
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* swallow */
    }
  }
  return undefined;
}

/**
 * 托盘图标：直接用 32px 的 PNG 位图。
 *
 * 托盘格子只有 16~24px，挂 ICO 路径没意义（Electron 只会取最大一档再缩），
 * 直接给一张为托盘尺寸专门排版的位图才清晰（同 shanhai-bestiary 的做法）。
 * 候选顺序：32px → 16px → 通用 icon.png。
 */
async function resolveTrayIcon(metaUrl: string): Promise<string | undefined> {
  const hereDir = dirname(fileURLToPath(metaUrl));
  const packaged = process.resourcesPath ? join(process.resourcesPath, 'icons') : null;
  const candidates = [
    packaged ? join(packaged, 'icon-32.png') : null,
    join(hereDir, '..', '..', 'resources', 'icons', 'icon-32.png'),
    join(hereDir, '..', 'resources', 'icons', 'icon-32.png'),
    packaged ? join(packaged, 'icon-16.png') : null,
    join(hereDir, '..', '..', 'resources', 'icons', 'icon-16.png'),
    join(hereDir, '..', 'resources', 'icons', 'icon-16.png'),
    packaged ? join(packaged, 'icon.png') : null,
    join(hereDir, '..', '..', 'resources', 'icons', 'icon.png'),
  ].filter((x): x is string => x !== null);
  const fs = await import('node:fs');
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* swallow */
    }
  }
  return undefined;
}

/** 托盘菜单项不宜过长：Windows 菜单会截断，超长原因只保留开头。 */
function clipTrayLabel(text: string): string {
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

/**
 * v1.90+ — 随包 ripgrep 对接。
 *
 *   grep 工具依赖 rg 可执行文件；发布流水线把二进制放到 resources/bin/ 后
 *   （electron-builder 已声明 asarUnpack: resources/bin/**），这里在启动期把它
 *   映射为 SHANHAI_RG_PATH，供 @shanhai/retrieval 的 locateRipgrep 三层定位复用。
 *
 *   用户显式设置的 SHANHAI_RG_PATH 优先级更高，不覆盖。
 *   asar 内 spawn 无法直接执行，故优先 app.asar.unpacked 路径。
 */
async function ensureBundledRipgrepEnv(metaUrl: string): Promise<void> {
  const existing = process.env['SHANHAI_RG_PATH'];
  if (existing !== undefined && existing !== '') return;
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  const hereDir = dirname(fileURLToPath(metaUrl));
  // 两种随包布局都支持：resources/bin/rg.exe（单文件）与 resources/bin/rg/rg.exe（目录）
  const baseDirs = [
    ...(resourcesPath
      ? [
          join(resourcesPath, 'app.asar.unpacked', 'resources', 'bin'),
          join(resourcesPath, 'resources', 'bin'),
        ]
      : []),
    join(hereDir, '..', '..', 'resources', 'bin'),
    join(hereDir, '..', 'resources', 'bin'),
  ];
  const candidates = baseDirs.flatMap((dir) => [join(dir, exe), join(dir, 'rg', exe)]);
  const fs = await import('node:fs');
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        process.env['SHANHAI_RG_PATH'] = candidate;
        return;
      }
    } catch {
      /* swallow */
    }
  }
  // 随包与系统都没有 rg：grep 会退化为内置异步扫描（能跑但慢），这里只提示一次
  try {
    if (!locateRipgrep().ok) {
      process.stderr.write(
        '[shanhai:grep] 未找到 ripgrep：grep 将退化到内置扫描（大仓库明显变慢）。可安装 rg 或设置 SHANHAI_RG_PATH；随包构建可把 rg 放到 resources/bin/rg/\n',
      );
    }
  } catch {
    /* swallow */
  }
}

/**
 * 随包 git 对接（与随包 ripgrep 同构）。
 *
 *   「一键回退到某次输入之前」依赖 git（影子仓库）。用户机器没装 git 时，
 *   发布流水线把 MinGit 放到 resources/bin/git/ 后（electron-builder 已声明
 *   asarUnpack: resources/bin/**），这里在启动期把它映射为 SHANHAI_GIT_PATH，
 *   供 @shanhai/guard 的 locateGit 复用。
 *
 *   关键：只有系统里「真找不到 git」时才启用随包版本 ——
 *   已经装了 git 的用户继续用自己那份（版本/凭据/配置都熟悉），行为不变。
 *   用户显式设置的 SHANHAI_GIT_PATH 优先级更高，不覆盖。
 */
async function ensureBundledGitEnv(metaUrl: string): Promise<void> {
  const existing = process.env['SHANHAI_GIT_PATH'];
  if (existing !== undefined && existing !== '') return;
  // 系统 git 已可用（PATH / well-known）→ 不覆盖
  if (locateGit().ok) return;
  const exe = process.platform === 'win32' ? 'git.exe' : 'git';
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  const hereDir = dirname(fileURLToPath(metaUrl));
  const baseDirs = [
    ...(resourcesPath
      ? [
          join(resourcesPath, 'app.asar.unpacked', 'resources', 'bin', 'git'),
          join(resourcesPath, 'resources', 'bin', 'git'),
        ]
      : []),
    join(hereDir, '..', '..', 'resources', 'bin', 'git'),
    join(hereDir, '..', 'resources', 'bin', 'git'),
  ];
  // MinGit 解压后 git.exe 在 cmd/ 下（与 Git for Windows 安装目录一致），两种布局都试
  const candidates = baseDirs.flatMap((dir) => [join(dir, exe), join(dir, 'cmd', exe)]);
  const fs = await import('node:fs');
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        process.env['SHANHAI_GIT_PATH'] = candidate;
        return;
      }
    } catch {
      /* swallow */
    }
  }
}

export async function bootstrapElectronEntry(): Promise<void> {
  if (!IS_ELECTRON_ENTRY) return;
  // 已确认运行在 Electron 主进程内，此时动态 import 才能取到真实 app 绑定
  const { app } = await import('electron');
  // 随包 rg（若存在）→ SHANHAI_RG_PATH，必须先于 startDesktop（runtime 装配 grep 服务）
  await ensureBundledRipgrepEnv(import.meta.url);
  // 随包 git（若存在）→ SHANHAI_GIT_PATH；同样必须先于 startDesktop（回退点服务读取它）
  await ensureBundledGitEnv(import.meta.url);
  // 通过环境变量 / argv 拿到 renderer 与 preload 路径
  // 与 apps/renderer/vite.config.ts 的 server.host 保持一致（127.0.0.1）；
  //   部分 Windows 上 localhost 解析为 ::1 时连不上 127.0.0.1 的 vite，会 ERR_CONNECTION_REFUSED。
  // 端口（v1.83+ 端口冲突支持）：
  //   · SHANHAI_RENDERER_URL（最高优，含 scheme）→ SHANHAI_RENDERER_PORT → 默认 5173
  const explicitUrl = process.env['SHANHAI_RENDERER_URL'];
  const explicitPort = Number.parseInt(process.env['SHANHAI_RENDERER_PORT'] ?? '', 10);
  const port = Number.isFinite(explicitPort) && explicitPort > 0 ? explicitPort : 5173;
  // 打包态：renderer 产物由 prebuild 拷进 resources/renderer（见 scripts/prebuild.mjs）。
  //   优先级刻意保持 explicitUrl 最高——start.ps1 的 file:// 模式依赖这个覆盖点；
  //   是否走内置产物只在「没有显式覆盖」时才决定，因此 dev 链路行为与改造前一致。
  //
  //   注意：这里不能用 app.isPackaged —— 它由 process.defaultApp 推导，而 dev 的
  //   `electron .`（dev.mjs 就是以 ['.'] 启动）同样会返回 true，会把 dev 误判成安装包。
  //   安装包内 getAppPath() 是 .../resources/app.asar，dev 下是源码包目录。
  const appPath = app.getAppPath();
  const isPackagedApp = appPath.includes('app.asar');

  // §数据目录隔离：dev 与安装包各用各的 dataDir / userData。
  //
  //   背景：此前两者都落在 app.getPath('userData')（由 app.name=@shanhai/desktop 推导，
  //   dev 与 asar 内 package.json 同名 → 路径完全相同），带来三个问题：
  //     1) 单实例锁互斥 —— 锁名按 userData 派生，打包版开着时 dev 直接起不来；
  //     2) 数据污染 —— runMigrations 含 DROP TABLE 重建（003），dev 加迁移会改用户正式库；
  //     3) 密钥同源 —— models.json 明文存 apiKey，dev 的实验配置会流进正式用户目录。
  //
  //   做法：dev 指向 <repo>/.shanhai-dev，并通过 app.setPath('userData') 真正改掉
  //     Electron 侧的 userData —— 因为单实例锁与 Chromium 缓存（Cache/GPUCache/
  //     Local Storage 等，实测可达数 GB）都挂在 userData 上，只改传给 runtime 的
  //     dataDir 并不能让它们分流。
  //
  //   顺序约束：setPath 必须在 startDesktop 内的 requestSingleInstanceLock() 之前，
  //     本函数满足这一点（setPath 在此，锁在 startDesktop 里）。
  //
  //   SHANHAI_DATA_DIR 仍是最高优先级（start.ps1 / CI 可显式指定），且保持向后兼容。
  if (!isPackagedApp) {
    const devUserData = join(appPath, '..', '..', '.shanhai-dev');
    app.setPath('userData', devUserData);
    console.warn(`[shanhai] dev mode: userData -> ${devUserData}`);
  }

  const packagedRendererEntry = pathToFileURL(
    join(appPath, 'resources', 'renderer', 'index.html'),
  ).href;
  const rendererEntry =
    explicitUrl ?? (isPackagedApp ? packagedRendererEntry : `http://127.0.0.1:${port}`);
  // preload 同理：dev 沿用 process.cwd()（dev.mjs 以 desktop 包为 cwd），
  //   打包态必须走 app.getAppPath()——安装后 cwd 是快捷方式的「起始位置」，不可依赖。
  const preloadEntry =
    process.env['SHANHAI_PRELOAD_ENTRY'] ??
    (isPackagedApp ? join(appPath, 'preload.js') : join(process.cwd(), 'preload.js'));

  try {
    await startDesktop({
      rendererEntry,
      preloadEntry,
      // dev 已把 userData 改到 .shanhai-dev，故 getPath 在两种形态下都返回正确目录
      dataDir: process.env['SHANHAI_DATA_DIR'] ?? app.getPath('userData'),
      devTools: process.env['SHANHAI_DEVTOOLS'] === '1',
    });
  } catch (e) {
    console.error('[shanhai] desktop failed to start:', e);
    app.quit();
  }
}
