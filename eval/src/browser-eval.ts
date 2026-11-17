import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BrowserHost,
  createLogger,
  defaultConfig,
  findChromeExecutable,
  MemoryStore,
  type Program,
  ProgramCacheStore,
  Redactor,
} from '@shanhai/browser-agent';
import { type FixtureSite, startFixtureSite } from './browser-fixtures.ts';

/**
 * 浏览器闭环 eval（ADR-0090 后续增量 6 / M4-13-f）：
 * 在真实 Chrome + 本地 fixture 站点上端到端验证「首跑快照驱动合成 → 执行时被动学习
 * → 二次任务零 LLM 回放 → 缓存随记忆失效自动重建 → 断言报告 → PROGRAM_STUCK 有界回退」。
 *
 * 与 runner.ts 的剧本式 eval 不同：Host / ProgramCache / MemoryStore / Chrome 全真，
 * 只有「上层 LLM 合成」被替换为计数探针（CountingSynthesizer）——
 * 因此 synthesisCalls 才能诚实度量「第二次任务是否零 LLM」。
 */

export interface BrowserEvalReport {
  scenarioId: string;
  name: string;
  passed: boolean;
  description: string;
  /** 本场景执行期间的指标增量。 */
  metrics: { synthesisCalls: number; learnCalls: number; taskCalls: number };
  errors: string[];
}

export class BrowserEvalConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserEvalConfigError';
  }
}

/** 「上层 LLM」的计数探针：模拟快照驱动 / 记忆锚点两种合成策略，每次调用回写 metrics。 */
export class CountingSynthesizer {
  private count = 0;

  constructor(private readonly onCall?: (total: number) => void) {}

  calls(): number {
    return this.count;
  }

  private record(): void {
    this.count += 1;
    this.onCall?.(this.count);
  }

  /** 首跑路径：只看当前快照（role+name），不知道任何记忆锚点。 */
  synthesizeFromSnapshot(input: {
    task: string;
    origin: string;
    snapshotText: string;
    programId: string;
  }): Program {
    this.record();
    if (!input.snapshotText.includes('button "Go"')) {
      throw new BrowserEvalConfigError(`快照中未发现 button "Go"，场景站点异常`);
    }
    return {
      programId: input.programId,
      origin: input.origin,
      steps: [
        { op: 'invoke', role: 'button', name: 'Go' },
        { op: 'assertUrl', includes: '/result' },
      ],
    };
  }

  /** 补图路径：从记忆文本里取 opId 锚点（模拟 LLM 读 browser_memory inspect）。 */
  synthesizeFromAnchors(input: {
    task: string;
    origin: string;
    memoryText: string;
    programId: string;
  }): Program {
    this.record();
    const match = /button\.go\b/u.exec(input.memoryText);
    if (match === null) {
      throw new BrowserEvalConfigError(`记忆文本中未发现 button.go 锚点`);
    }
    return {
      programId: input.programId,
      origin: input.origin,
      steps: [{ op: 'invoke', opId: match[0] }],
    };
  }
}

interface ScenarioMetrics {
  synthesisCalls: number;
  learnCalls: number;
  taskCalls: number;
}

interface ScenarioContext {
  host: BrowserHost;
  site: FixtureSite;
  origin: string;
  memoryStore: MemoryStore;
  metrics: ScenarioMetrics;
  synthesizer: CountingSynthesizer;
}

interface ClosureScenario {
  id: string;
  name: string;
  description: string;
  run: (ctx: ScenarioContext) => Promise<BrowserEvalReport>;
}

const CLOSURE_TASK = '从首页点击 Go 到达结果页';

function metricsDelta(
  before: ScenarioMetrics,
  after: ScenarioMetrics,
): { synthesisCalls: number; learnCalls: number; taskCalls: number } {
  return {
    synthesisCalls: after.synthesisCalls - before.synthesisCalls,
    learnCalls: after.learnCalls - before.learnCalls,
    taskCalls: after.taskCalls - before.taskCalls,
  };
}

/**
 * 场景 001：快照驱动首跑 + 二次任务零合成（零 LLM）。
 * 验收 ADR-0090 增量 1 的核心承诺，同时断言首跑全程 0 次 browser_learn（被动学习）。
 */
async function scenarioFirstRunZeroSynthesis(ctx: ScenarioContext): Promise<BrowserEvalReport> {
  const errors: string[] = [];
  const before = { ...ctx.metrics };

  await ctx.host.navigate(`${ctx.origin}/`);
  const snapshot = await ctx.host.snapshot({ full: true });
  const program = ctx.synthesizer.synthesizeFromSnapshot({
    task: CLOSURE_TASK,
    origin: ctx.origin,
    snapshotText: snapshot.text,
    programId: 'closure-001-a',
  });
  ctx.metrics.taskCalls += 1;
  const first = await ctx.host.task({ task: CLOSURE_TASK, program });
  if (first.decision !== 'synthesized') {
    errors.push(`首跑期望 decision=synthesized，实际 ${first.decision}`);
  }
  if (first.report?.ok !== true) {
    errors.push(`首跑执行失败：${first.report?.error?.code ?? first.text}`);
  }

  await ctx.host.navigate(`${ctx.origin}/`);
  ctx.metrics.taskCalls += 1;
  const second = await ctx.host.task({ task: CLOSURE_TASK });
  if (second.decision !== 'cached') {
    errors.push(`二次任务期望 decision=cached（零 LLM 回放），实际 ${second.decision}`);
  }
  if (second.report?.ok !== true) {
    errors.push(`二次任务执行失败：${second.report?.error?.code ?? second.text}`);
  }
  const delta = metricsDelta(before, ctx.metrics);
  if (delta.synthesisCalls !== 1) {
    errors.push(
      `二次任务期间发生了 LLM 合成（synthesisCalls=${delta.synthesisCalls}，期望仅首跑 1 次）`,
    );
  }
  if (delta.learnCalls !== 0) {
    errors.push(`快照驱动首跑不应调用 browser_learn（learnCalls=${delta.learnCalls}）`);
  }

  const memory = await ctx.host.memoryAction({ action: 'inspect', origin: ctx.origin });
  if (!memory.text.includes('button.go')) {
    errors.push('执行期被动学习未记录 button.go（首跑后记忆应为空则说明被动学习断链）');
  }

  return {
    scenarioId: 'browser-closure-001',
    name: '快照驱动首跑 + 二次零合成',
    passed: errors.length === 0,
    description: '首跑按快照合成（无预学习），执行被动学习；同任务第二次直接缓存回放（零 LLM）',
    metrics: metricsDelta(before, ctx.metrics),
    errors,
  };
}

/**
 * 场景 002：断言与测试报告 —— 软断言不中断、硬断言立即失败（ASSERT_FAILED）。
 */
async function scenarioAssertionReport(ctx: ScenarioContext): Promise<BrowserEvalReport> {
  const errors: string[] = [];
  const before = { ...ctx.metrics };

  await ctx.host.navigate(`${ctx.origin}/`);
  const soft = await ctx.host.runProgram({
    programId: 'closure-002-soft',
    origin: ctx.origin,
    steps: [
      { op: 'assertNode', role: 'button', name: 'Go' },
      { op: 'assertNode', role: 'button', name: 'Ghost Button', exists: false },
      { op: 'assertNode', role: 'button', name: 'Missing Button', soft: true },
      { op: 'assertUrl', includes: '/' },
    ],
  });
  if (soft.report.ok !== true) {
    errors.push(`软断言程序应完整通过，实际失败：${soft.report.error?.message ?? ''}`);
  }
  if (!soft.report.warnings.join('\n').includes('soft-failed')) {
    errors.push('软断言失败未记入 warnings（测试报告缺失败记录）');
  }

  const hard = await ctx.host.runProgram({
    programId: 'closure-002-hard',
    origin: ctx.origin,
    steps: [{ op: 'assertUrl', includes: '/result' }],
  });
  if (hard.report.ok !== false || hard.report.error?.code !== 'ASSERT_FAILED') {
    errors.push(
      `硬断言失败应返回 ASSERT_FAILED，实际 ok=${hard.report.ok} code=${hard.report.error?.code}`,
    );
  }

  return {
    scenarioId: 'browser-closure-002',
    name: '断言与测试报告',
    passed: errors.length === 0,
    description: 'assertNode/assertUrl 软断言记录不中断；硬断言失败返回 ASSERT_FAILED',
    metrics: metricsDelta(before, ctx.metrics),
    errors,
  };
}

/**
 * 场景 003：缓存失效三条件之一 —— 记忆锚点消失后，引用锚点的缓存条目在读取校验时自动失效。
 * 注意失效只对「引用 opId/stateId 的程序」成立；快照驱动（role+name）程序不依赖记忆，
 * 记忆清除后继续可用——这本身也是被断言的行为（无锚点程序的记忆韧性）。
 */
async function scenarioCacheInvalidation(ctx: ScenarioContext): Promise<BrowserEvalReport> {
  const errors: string[] = [];
  const before = { ...ctx.metrics };
  const ANCHOR_TASK = '从首页到结果页（锚点版）';

  // a. 造一个引用 opId 锚点的缓存条目（锚点来自场景 001 的被动学习）。
  await ctx.host.navigate(`${ctx.origin}/`);
  const memoryBefore = await ctx.host.memoryAction({ action: 'inspect', origin: ctx.origin });
  if (!memoryBefore.text.includes('button.go')) {
    errors.push('前置失败：记忆中缺少 button.go 锚点');
  }
  const anchorProgram = ctx.synthesizer.synthesizeFromAnchors({
    task: ANCHOR_TASK,
    origin: ctx.origin,
    memoryText: memoryBefore.text,
    programId: 'closure-003-anchor',
  });
  ctx.metrics.taskCalls += 1;
  const anchored = await ctx.host.task({ task: ANCHOR_TASK, program: anchorProgram });
  if (anchored.decision !== 'synthesized' || anchored.report?.ok !== true) {
    errors.push(`锚点版任务首跑失败：${anchored.decision} / ${anchored.report?.error?.code ?? ''}`);
  }

  // b. 只清记忆、不动缓存：锚点条目应在读取校验时自动失效。
  await ctx.memoryStore.clear(ctx.origin);
  ctx.metrics.taskCalls += 1;
  const stale = await ctx.host.task({ task: ANCHOR_TASK });
  if (stale.decision !== 'cache-miss') {
    errors.push(`记忆清除后引用锚点的缓存应自动失效回到 cache-miss，实际 ${stale.decision}`);
  }

  // c. 快照驱动（无锚点）程序不受记忆清除影响，继续缓存回放，并顺带被动学习重建记忆。
  await ctx.host.navigate(`${ctx.origin}/`);
  ctx.metrics.taskCalls += 1;
  const resilient = await ctx.host.task({ task: CLOSURE_TASK });
  if (resilient.decision !== 'cached' || resilient.report?.ok !== true) {
    errors.push(
      `无锚点程序应在记忆清除后继续缓存回放，实际 ${resilient.decision} / ${resilient.report?.error?.code ?? ''}`,
    );
  }
  const memoryAfter = await ctx.host.memoryAction({ action: 'inspect', origin: ctx.origin });
  if (!memoryAfter.text.includes('button.go')) {
    errors.push('回放执行后被动学习未重建 button.go（场景 004 将失去锚点）');
  }
  const delta = metricsDelta(before, ctx.metrics);
  if (delta.synthesisCalls !== 1) {
    errors.push(`场景应只触发 1 次锚点合成，实际 ${delta.synthesisCalls}`);
  }

  return {
    scenarioId: 'browser-closure-003',
    name: '缓存随记忆失效自动重建',
    passed: errors.length === 0,
    description:
      '引用 opId 的缓存条目在记忆清除后自动失效（cache-miss）；无锚点程序不受影响并被动学习重建记忆',
    metrics: delta,
    errors,
  };
}

/**
 * 场景 004：PROGRAM_STUCK 有界回退 —— 记忆锚点点击在「损坏页面」上连续无进展，
 * 触发有界重试并以 PROGRAM_STUCK 中止，details 携带 attempts 与 lastVerifiedStateId。
 */
async function scenarioProgramStuck(ctx: ScenarioContext): Promise<BrowserEvalReport> {
  const errors: string[] = [];
  const before = { ...ctx.metrics };

  ctx.site.setBroken(true);
  try {
    await ctx.host.navigate(`${ctx.origin}/`);
    const stuck = await ctx.host.runProgram({
      programId: 'closure-004-stuck',
      origin: ctx.origin,
      steps: [{ op: 'invoke', opId: 'button.go' }],
    });
    if (stuck.report.ok !== false || stuck.report.error?.code !== 'PROGRAM_STUCK') {
      errors.push(
        `损坏页面上锚点点击应触发 PROGRAM_STUCK，实际 ok=${stuck.report.ok} code=${stuck.report.error?.code}`,
      );
    }
    const details = stuck.report.error?.details as Record<string, unknown> | undefined;
    if (details?.['attempts'] !== 3) {
      errors.push(`期望有界重试 3 次后中止，实际 attempts=${String(details?.['attempts'])}`);
    }
    if (typeof details?.['lastVerifiedStateId'] !== 'string') {
      errors.push('PROGRAM_STUCK 未携带 lastVerifiedStateId（上层无法回退）');
    }
  } finally {
    ctx.site.setBroken(false);
  }

  return {
    scenarioId: 'browser-closure-004',
    name: 'PROGRAM_STUCK 有界回退',
    passed: errors.length === 0,
    description:
      '锚点点击连续无进展 → 有界重试 → PROGRAM_STUCK（attempts=3 + lastVerifiedStateId）',
    metrics: metricsDelta(before, ctx.metrics),
    errors,
  };
}

const BROWSER_CLOSURE_SCENARIOS: readonly ClosureScenario[] = [
  {
    id: 'browser-closure-001',
    name: '快照驱动首跑 + 二次零合成',
    description: '',
    run: scenarioFirstRunZeroSynthesis,
  },
  {
    id: 'browser-closure-002',
    name: '断言与测试报告',
    description: '',
    run: scenarioAssertionReport,
  },
  {
    id: 'browser-closure-003',
    name: '缓存随记忆失效自动重建',
    description: '',
    run: scenarioCacheInvalidation,
  },
  {
    id: 'browser-closure-004',
    name: 'PROGRAM_STUCK 有界回退',
    description: '',
    run: scenarioProgramStuck,
  },
];

export interface BrowserEvalOptions {
  /** 临时根目录（profile / memory / vault 均落在此处），由调用方负责清理。 */
  dataDir: string;
  /** 缺省探测本机 Chrome；不可用抛 BrowserEvalConfigError（不静默降级）。 */
  chromePath?: string;
}

export async function runBrowserClosureEval(
  opts: BrowserEvalOptions,
): Promise<BrowserEvalReport[]> {
  const chromePath =
    opts.chromePath ??
    (() => {
      try {
        return findChromeExecutable(null);
      } catch {
        return null;
      }
    })();
  if (chromePath === null) {
    throw new BrowserEvalConfigError('未找到本机 Chrome 可执行文件（headless eval 无法运行）');
  }

  const site = await startFixtureSite();
  const config = defaultConfig(opts.dataDir);
  config.browser.browserPath = chromePath;
  config.browser.headless = true;
  config.browser.profileDir = join(opts.dataDir, 'profile');
  config.browser.crawlProfileDir = join(opts.dataDir, 'profile-crawl');
  config.browser.launchTimeoutMs = 30_000;
  config.memory.dir = join(opts.dataDir, 'memory');
  config.vault.dir = join(opts.dataDir, 'vault');
  config.perception.quietMs = 60;
  config.perception.maxWaitMs = 800;
  config.execution.navigationTimeoutMs = 20_000;

  const redactor = new Redactor();
  const logger = createLogger({ level: 'error', redactor, sink: () => undefined });
  const memoryStore = new MemoryStore({
    dir: config.memory.dir,
    keepVersions: 1,
    logger,
  });
  const programCache = new ProgramCacheStore({
    dir: join(config.memory.dir, 'programs'),
    logger,
  });
  const host = new BrowserHost({ config, logger, redactor, memoryStore, programCache });

  const metrics: ScenarioMetrics = { synthesisCalls: 0, learnCalls: 0, taskCalls: 0 };
  const synthesizer = new CountingSynthesizer(() => {
    metrics.synthesisCalls += 1;
  });
  const ctx: ScenarioContext = {
    host,
    site,
    origin: site.origin,
    memoryStore,
    metrics,
    synthesizer,
  };

  const reports: BrowserEvalReport[] = [];
  try {
    await host.ensureStarted();
    for (const scenario of BROWSER_CLOSURE_SCENARIOS) {
      try {
        reports.push(await scenario.run(ctx));
      } catch (error) {
        reports.push({
          scenarioId: scenario.id,
          name: scenario.name,
          passed: false,
          description: '场景执行抛出异常',
          metrics: metricsDelta(metrics, metrics),
          errors: [error instanceof Error ? error.message : String(error)],
        });
      }
    }
  } finally {
    await host.shutdown().catch(() => undefined);
    await new Promise((resolve) => site.server.close(resolve));
  }
  return reports;
}

/** 一次性创建 eval 数据目录并执行（CLI 用）；返回报告与清理函数。 */
export async function runBrowserClosureEvalWithTempDir(): Promise<{
  reports: BrowserEvalReport[];
  cleanup: () => Promise<void>;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), 'shanhai-browser-eval-'));
  const reports = await runBrowserClosureEval({ dataDir });
  return {
    reports,
    cleanup: async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await rm(dataDir, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    },
  };
}
