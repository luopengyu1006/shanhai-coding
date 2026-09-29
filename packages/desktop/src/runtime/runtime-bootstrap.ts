// M1-21：Runtime bootstrap —— 在 utilityProcess 中组装内核。
// boot/heartbeat/shutdown 状态机。
//
// M5-03.1：接入 SnapshotSelector（§11.5 / §19 M5-03）：
//   1) 把 ToolPipeline / Orchestrator 的 noop snapshot 替换为 SnapshotSelector.select().port
//   2) 默认配置走 FileBackup（ShadowGit 未启用，避免 L3 stub 在生产触发）
//   3) 提供 adapterToKernelSnapshotPort 把 contracts.SnapshotPort（带 list/diff/meta）桥接为
//      kernel 内嵌的 SnapshotPort（仅 capture/isReady/restore 三方法）
//   4) SnapshotSelector 抛错时回落 makeNoopSnapshot() —— 不阻塞内核启动（§11.5 规则 4）
//
// M5-19.1：接入 GlobalCostCap + UsageRepository（§16.2 / §19 M5-19）：
//   Orchestrator.start 在 run 启动前先 check cap；超限拒收并发 cost.cap.exceeded 事件。
//
// M3-12.2：完整装配 MemoryService（§7.1-7.8 / §19 M3-06 / M3-12）：
//   MemoryStore(repo, writer, {root}) + WorkingMemoryService(workingRepo) + createMemoryService({...})。
//   OrchestratorDeps.memory 仅需 {reflect, list}，从 MemoryService 取对应方法。
//
// M5-02.1：接入 SnapshotTimingScheduler（§11.5 / §19 M5-02）：
//   接管 run_start / periodic / before_dangerous / manual 四时机；fire-and-forget。
//   Orchestrator.runLoop 已调 onRunStart / onTurnComplete / onDangerousTool；本卡确保 deps 注入链路通。
//
// M5-05.1：接入 RecoveryService（§10.4 / §19 M5-05）：
//   bootstrap 启动时调 selfHealOnBoot() 扫描 running/awaiting_permission 会话并合成 danglingToolCall。
//   异常不阻塞内核启动。

import type {
  SnapshotPort as ContractsSnapshotPort,
  SessionId,
  SnapshotConfig,
} from '@shanhai/contracts';
import { createSnapshotSelector, Guard, type SnapshotSelector } from '@shanhai/guard';
import type { SnapshotPort as KernelSnapshotPort } from '@shanhai/kernel';
import {
  createDefaultMemoryPolicy,
  createMemoryService,
  DefaultMarkdownWriter,
  GlobalCostCap,
  type MemoryService,
  MemoryStore,
  makeNoopSnapshot,
  NodeFileSystem,
  Orchestrator,
  RecoveryService,
  SnapshotTimingScheduler,
  ToolPipeline,
  ToolRegistry,
  WorkingMemoryService,
} from '@shanhai/kernel';
import {
  closeDb,
  EventStore,
  MemoryRepository,
  openDb,
  runMigrations,
  SessionRepository,
  UsageRepository,
  WorkingMemoryRepository,
} from '@shanhai/storage';
import { ALL_M1_TOOLS, createRipgrepSearchService } from '@shanhai/tools-builtin';

export type RuntimeState = 'init' | 'boot' | 'ready' | 'shutdown' | 'exited';

export interface RuntimeHandle {
  state: () => RuntimeState;
  sessionRepo: SessionRepository;
  eventStore: EventStore;
  toolRegistry: ToolRegistry;
  pipeline: ToolPipeline;
  orchestrator: Orchestrator;
  snapshotSelector: SnapshotSelector;
  // M5-02.1：快照时机调度器（构造完成待 orchestrator 接入）
  snapshotTiming: SnapshotTimingScheduler;
  // M5-19.1：费用熔断 + UsageRepository
  costCap: GlobalCostCap;
  usageRepo: UsageRepository;
  // M3-12.2：完整 MemoryService
  memoryService: MemoryService;
  // M5-05.1：RecoveryService（已在 boot 阶段自愈）
  recoveryService: RecoveryService;
  // M5-15.1：Guard（权限决策 + YOLO 三要素 + 不可豁免项）
  guard: Guard;
  shutdown: () => Promise<void>;
}

export interface RuntimeBootstrapOptions {
  dataDir: string;
  // M5-03.1：当前工作区根（影响 SnapshotSelector 的 isReady/capture/restore）
  // 缺省 = process.cwd()
  workspaceRoot?: string;
  // M5-03.1：快照配置；缺省仅启用 fileBackup
  snapshotConfig?: SnapshotConfig;
  // M5-19.1：全局日 / 月费用上限（Usd；null = 不限制）
  dailyCostUsdCap?: number | null;
  monthlyCostUsdCap?: number | null;
  providers?: {
    chat(req: {
      role: string;
      messages: unknown[];
      tools?: unknown[];
      meta: { sessionId: string; runId: string; purpose: string; attempt: number };
    }): AsyncIterable<unknown>;
  };
}

export async function bootstrapRuntime(opts: RuntimeBootstrapOptions): Promise<RuntimeHandle> {
  let state: RuntimeState = 'init';
  const dbPath = `${opts.dataDir}/shanhai.db`;
  const db = openDb({ readonly: false, filePath: dbPath });
  runMigrations(db);

  const sessionRepo = new SessionRepository(db);
  const eventStore = new EventStore(db);

  const toolRegistry = new ToolRegistry();
  for (const tool of ALL_M1_TOOLS) {
    toolRegistry.register(tool);
  }

  // M5-03.1：解析 workspaceRoot + snapshotConfig 缺省值
  const workspaceRoot = opts.workspaceRoot ?? process.cwd();
  const snapshotConfig: SnapshotConfig =
    opts.snapshotConfig ??
    ({
      fileBackup: {
        dataDir: opts.dataDir,
        projectKey: 'default',
      },
    } satisfies SnapshotConfig);

  // M5-03.1：构造 selector + 选择（失败回落 makeNoopSnapshot，不阻塞内核启动）
  let kernelSnapshotPort: KernelSnapshotPort = makeNoopSnapshot();
  const snapshotSelector = createSnapshotSelector({ workspaceRoot, config: snapshotConfig });
  try {
    const selected = await snapshotSelector.select();
    kernelSnapshotPort = adapterToKernelSnapshotPort(selected.port);
  } catch {
    // §11.5 规则 4：启动失败不阻塞内核；保持 noop 让 §11.5 拒绝裸写继续在 ToolPipeline 触发
  }

  // M5-19.1：UsageRepository（聚合查询）+ GlobalCostCap（决策）
  const usageRepo = new UsageRepository(db);
  const costCap = new GlobalCostCap({
    dailyCapUsd: (opts.dailyCostUsdCap ?? null) as never,
    monthlyCapUsd: (opts.monthlyCostUsdCap ?? null) as never,
  });

  // M3-12.2：完整装配 MemoryService（MemoryStore + MarkdownWriter + WorkingMemoryService）
  const memoryRepo = new MemoryRepository(db);
  const workingRepo = new WorkingMemoryRepository(db);
  const memoryFs = new NodeFileSystem();
  const memoryRoot = `${opts.dataDir}/memory`;
  const memoryWriter = new DefaultMarkdownWriter(memoryFs);
  const memoryStore = new MemoryStore(memoryRepo, memoryWriter, { root: memoryRoot });
  const workingMemory = new WorkingMemoryService(workingRepo);
  const memoryService: MemoryService = createMemoryService({
    store: memoryStore,
    repo: memoryRepo,
    working: workingMemory,
    policy: createDefaultMemoryPolicy(),
  });

  // M5-15.1：构造 Guard（§11.2 权限决策 + YOLO 完整流程 + 不可豁免项）
  //   YOLO 三要素：风险清单（understoodRisks[]）+ 路径（workspaceRoot）+ TTL（expiresAt）
  //   不可豁免项：destructive 类工具永远 ask，即使 YOLO（§11.2 规则 4）
  //   工作区外：永远 ask（§11.2 规则 3）
  //   集成：runtime-bootstrap 暴露 guard 字段给上层调用 setYolo / revoke / 添加规则
  const guard = new Guard({ workspaceRoot });

  // A-1 / ADR-0022：把 RipgrepAdapter 包成 RetrievalServiceHandle，挂到 ctx.services.retrieval
  //   让 grepTool（fs-tools.ts:399-466）真正接入 lexical 检索能力。
  //   装配失败时（rg 缺失/版本不兼容）—— RipgrepSearchAdapter 默认吞错返回空数组，
  //   等价于"rg 不可用时 grep 返回无命中"，与 §11.4 / M0-14 注释一致（缺 rg 时给下载指引，
  //   不让工具直接挂掉）。
  const retrievalService = createRipgrepSearchService({
    defaultCwd: workspaceRoot,
  });

  // M5-02.1：SnapshotTimingScheduler（接管 run_start / periodic / before_dangerous / manual）
  //  duck-type：kernelSnapshotPort 暴露 capture(reason, targets) 接口，结构上兼容 SnapshotPortLike。
  const snapshotTiming = new SnapshotTimingScheduler(kernelSnapshotPort as never);

  // M5-03.1：构造 pipeline / orchestrator，注入 5 个内核能力 + 完整 memory + Guard
  //   ToolPipeline.authorize 调 Guard.authorize — §11.2 五级决策表（read/write/destructive/network/execute）。
  //   runtime / orchestrator 默认 allow_once（无 requestPermissionDecision 注入时 YOLO/规则放行直接通过）。
  const pipeline = new ToolPipeline({
    authorize: {
      async authorize(req) {
        const outcome = await guard.authorize({ detail: req.detail });
        if (outcome.allowed === true) {
          return { allowed: true };
        }
        if (outcome.allowed === false) {
          return { allowed: false, reason: outcome.reason };
        }
        // 'ask' — 当前 runtime 未注入 requestPermissionDecision；走 confirm-yolo 等价路径
        //   让上层（IPC renderer）后续再接 confirmation UI。本卡只保证链路通，命中 ask 时返回 deny + 原因。
        return { allowed: false, reason: `permission_required: ${outcome.request.tier}` };
      },
    },
    snapshot: kernelSnapshotPort,
  });

  const orchestrator = new Orchestrator({
    eventStore,
    // OrchestratorDeps.tools 契约是 ReadonlyMap<name, Tool>；
    //   传 all() 数组会让 tool_execute 阶段 this.deps.tools.get() 抛 TypeError
    tools: new Map(toolRegistry.all().map((t) => [t.manifest.name, t] as const)),
    pipeline,
    snapshot: kernelSnapshotPort,
    // M5-02.1
    snapshotTiming,
    // M5-19.1
    costCap,
    usageRepo,
    // M3-12.2：完整 MemoryService（带 MarkdownWriter / WorkingMemoryService）
    memory: {
      reflect: (ctx) => memoryService.reflect(ctx),
      // OrchestratorDeps.memory.list 期望 {layer?, status?: string[]}；
      // MemoryFilter.status 是 MemoryStatus[] 强类型；这里 cast 兼容。
      list: (filter) => memoryService.list(filter as Parameters<MemoryService['list']>[0]),
    },
    // A-1 / ADR-0022：把 ctx.services.retrieval 注入；后续（A-2）会再扩 working / memory / guard 等面。
    services: {
      guard,
      artifacts: undefined,
      events: eventStore,
      retrieval: retrievalService,
      indexer: undefined,
      memory: memoryService,
      working: workingMemory,
      shadowGit: undefined,
      snapshot: kernelSnapshotPort,
      shell: undefined,
      browser: undefined,
      config: undefined,
      metrics: undefined,
    },
    chat: (req): AsyncIterable<never> => {
      const iter = opts.providers?.chat(req as never);
      return (iter ?? (async function* (): AsyncIterable<never> {})()) as AsyncIterable<never>;
    },
    now: () => new Date().toISOString(),
    stateOf: async () => 'await_input',
    publish: () => undefined,
  });

  // M5-05.1：RecoveryService — 启动期 selfHealOnBoot
  // §10.4 依赖 duck-type SessionRepoLike：getStatus / setStatus / listByStatus 三方法。
  //   SessionRepository 没显式提供 getStatus/listByStatus，用包一层 adapter 实现。
  const recoveryService = new RecoveryService({
    eventStore,
    sessionRepo: {
      getStatus: (sid: SessionId): 'idle' | 'running' | 'awaiting_permission' | null => {
        const s = sessionRepo.getById(sid);
        return s ? (s.status as 'idle' | 'running' | 'awaiting_permission') : null;
      },
      setStatus: (
        sid: SessionId,
        status: 'idle' | 'running' | 'awaiting_permission' | 'interrupted',
      ): void => {
        sessionRepo.setStatus(sid, status as never);
      },
      listByStatus: (status: 'running' | 'awaiting_permission'): SessionId[] => {
        const list = sessionRepo.list(100, status as never);
        return list.map((s) => s.id);
      },
    },
    ...(kernelSnapshotPort.backend !== 'disabled' ? { snapshot: kernelSnapshotPort } : {}),
    workspaceRoot,
  });
  try {
    await recoveryService.selfHealOnBoot();
  } catch {
    // §10.4 规则 5：自愈不抛出；不阻塞内核启动
  }

  state = 'ready';
  let heartbeatTimer: NodeJS.Timeout | null = null;
  heartbeatTimer = setInterval(() => {
    // 心跳占位：可写 last_heartbeat_at / 推送 Runtime 健康状态
  }, 5000);

  return {
    state: () => state,
    sessionRepo,
    eventStore,
    toolRegistry,
    pipeline,
    orchestrator,
    snapshotSelector,
    snapshotTiming,
    costCap,
    usageRepo,
    memoryService,
    recoveryService,
    guard,
    async shutdown() {
      state = 'shutdown';
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      try {
        closeDb(db);
      } catch {
        // ignore
      }
      state = 'exited';
    },
  };
}

export async function heartbeat(rt: RuntimeHandle): Promise<'ready' | 'shutdown'> {
  return rt.state() === 'ready' ? 'ready' : 'shutdown';
}

// M5-03.1 起 kernel 不再自定义 SnapshotPort，而是转发 §11.5 在 contracts 的唯一定义，
// 两份定义的分歧（kernel 缺 list/diff、capture 用 string 而非 CheckpointReason）随之消失。
// 本函数因此退化为恒等透传；保留导出以维持既有 API 与调用点不变。
export function adapterToKernelSnapshotPort(input: ContractsSnapshotPort): KernelSnapshotPort {
  return input;
}
