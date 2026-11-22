import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  attachChrome,
  type ChromeEndpoint,
  findChromeExecutable,
  launchChrome,
  terminateChrome,
} from '../cdp/chrome.ts';
import { CdpClient, type CdpEvent } from '../cdp/client.ts';
import {
  BrowserPage,
  type DownloadEventPayload,
  type ScreencastFrame,
  type TargetSpec,
} from '../cdp/page.ts';
import type { BrowserAgentConfig } from '../config.ts';
import { Crawler, type CrawlReport } from '../crawl/crawler.ts';
import { ProgramRunner, type RunReport } from '../execution/runner.ts';
import { LoopGuard } from '../loop/guard.ts';
import { findOperation, findState } from '../memory/graph.ts';
import { MemoryLearner } from '../memory/learner.ts';
import { MemoryStore } from '../memory/store.ts';
import { emptyMemory, type StateMachineMemory } from '../memory/types.ts';
import { fingerprintOf, semanticSignature } from '../perception/fingerprint.ts';
import { formatSnapshot } from '../perception/format.ts';
import type { ProbeResult, SettleResult } from '../perception/types.ts';
import { isRepairClassFailure, ProgramCacheStore, resolveTaskCacheKey } from '../planning/cache.ts';
import { type Program, parseProgram } from '../planning/program.ts';
import { UploadPolicy } from '../security/upload-policy.ts';
import { UrlPolicy } from '../security/url-policy.ts';
import { BrowserAgentError, errorMessage, isBrowserAgentError } from '../util/errors.ts';
import { urlPatternOf } from '../util/hash.ts';
import { createLogger, type Logger } from '../util/logger.ts';
import { Redactor } from '../util/redact.ts';
import { Vault, type VaultListEntry } from '../vault/vault.ts';
import { currentSessionKey } from './session-context.ts';

interface OriginMemory {
  memory: StateMachineMemory;
  learner: MemoryLearner;
  /** 载入时记忆文件的 mtime；文件被外部删除/回滚时用于丢弃缓存。 */
  loadedMtimeMs: number;
}

/**
 * §browser-session（ADR-0095）：同时存活的浏览器会话数上限。
 *
 *   超出时按 LRU 驱逐（关掉最老会话的标签页）。
 *   attach 模式下标签页开在**用户的真实浏览器**里 —— 不设上限就会在用户浏览器里
 *   无限堆标签页。默认 4 足够覆盖「同时跑几个任务」的常见场景。
 */
const MAX_LIVE_SESSIONS = 4;

/**
 * §browser-session（ADR-0095）：单个会话在浏览器里的**运行时状态**。
 *
 *   隔离的是浏览器运行时（标签页 / 探针 / 当前状态 id / 投屏开关 / OOPIF 子 frame）。
 *   状态机记忆（originMemory）与程序缓存仍按 origin **全局共享** —— 见 ADR-0095 决策 3：
 *   那是「站点知识」，跨会话复用才有价值；隔离它等于每个会话重新学一遍同一个站。
 */
interface SessionState {
  /** 会话 id（= 请求 _meta 里的 shanhai/sessionId）。 */
  key: string;
  /** 该会话独占的主标签页。 */
  page: BrowserPage | null;
  /** 最近一次探针（增量快照用）。 */
  lastProbe: ProbeResult | null;
  /** 最近一次观察到的状态 id（记忆图里的锚点）。 */
  lastStateId: string | null;
  /** 该会话主页面下的 OOPIF 子 frame。 */
  frames: Map<string, FrameInfo>;
  /** OOPIF 子 frame 的 BrowserPage 句柄。 */
  framePages: Map<string, BrowserPage>;
  /** OOPIF frame 上一次已知状态（按 targetId）。 */
  frameStateIds: Map<string, string | null>;
  /** 投屏期望状态（面板「启」= true）。 */
  screencastDesired: boolean;
  /** 最近一次工具调用时间（LRU 驱逐用）。 */
  lastUsedAt: number;
}

/** ADR-0092：设备预设视口（desktop 档跟随配置视口）。 */
export function previewDeviceSize(
  device: 'desktop' | 'tablet' | 'mobile',
  fallbackViewport: { width: number; height: number },
): { width: number; height: number } {
  switch (device) {
    case 'tablet':
      return { width: 768, height: 1024 };
    case 'mobile':
      return { width: 390, height: 844 };
    default:
      return { width: fallbackViewport.width, height: fallbackViewport.height };
  }
}

export interface StateSummary {
  stateId: string | null;
  fingerprint: string;
  urlPattern: string;
  ops: number;
  transitions: number;
}

export interface SnapshotOutput {
  text: string;
  state: StateSummary;
  url: string;
  title: string;
  settle: SettleResult | null;
}

export interface ActionOutput extends SnapshotOutput {
  diff: string;
}

export interface FrameInfo {
  targetId: string;
  url: string;
  title: string;
  sessionId: string;
}

export interface ScreenshotOutput {
  text: string;
  path: string;
  width: number;
  height: number;
  /** 落盘文件的原始字节（非 base64 长度）。 */
  bytes: number;
  /** 随结果返回的图片（base64）；超限/超数时为空数组，仅落盘。 */
  images: Array<{ mimeType: string; data: string }>;
}

export interface BrowserHostOptions {
  config: BrowserAgentConfig;
  logger?: Logger;
  redactor?: Redactor;
  memoryStore?: MemoryStore;
  vault?: Vault;
  programCache?: ProgramCacheStore;
}

/**
 * Browser Host：进程内的编排层，MCP 工具只是它的一层薄壳。
 * 浏览器生命周期、记忆、执行器、Vault 都在这里装配，便于单元测试与 CLI 复用。
 */
/**
 * 主页面 frame 别名归一：'main' / 'page' / 'top' / 空串 / 纯空白 → undefined（主页面）。
 *   模型常按 Playwright/CDP 惯例把主页面 frame 传成这些值；OOPIF targetId 是 opaque
 *   id，不会与别名冲突 —— 归一到主页面，避免“未知 frameId”错误拖进重试循环。
 */
export function normalizeMainFrameAlias(frameId: string | undefined): string | undefined {
  if (frameId === undefined) return undefined;
  const alias = frameId.trim().toLowerCase();
  if (alias === '' || alias === 'main' || alias === 'page' || alias === 'top') return undefined;
  return frameId;
}

/**
 * 2026-11-18：可选目标字段的「空串归一」—— 模型常把未用字段传成 ""（如 opId:""）。
 *   空串必须视为未提供，否则会被当成有效 opId 去记忆里查并报 TARGET_NOT_FOUND。
 */
interface TargetFieldPatch {
  opId?: string | undefined;
  ref?: string | undefined;
  role?: string | undefined;
  name?: string | undefined;
  selector?: string | undefined;
}

export function normalizeTargetFields<T extends TargetFieldPatch>(target: T): T {
  const out = { ...target } as Record<string, unknown>;
  for (const key of ['opId', 'ref', 'role', 'name', 'selector']) {
    const value = out[key];
    // 空串/纯空白 → 删除该键（等价于「未提供」；exactOptionalPropertyTypes 下不能写 undefined）
    if (typeof value === 'string' && value.trim().length === 0) delete out[key];
  }
  return out as T;
}

type NavigateResult = Awaited<ReturnType<BrowserPage['navigate']>>;

/**
 * 判定「标签已坏」：导航已提交、readyState 在期限内始终没完成，且文档一个元素都没有。
 *   - 文档有元素但没完成 → 只是慢站点，可以正常返回内容，不能重建（会丢用户会话状态）。
 *   - 文档零元素 + 未完成 → 响应体没下来/标签卡死，实测重建标签可立即恢复。
 */
export function isWedgedNavigation(result: NavigateResult): boolean {
  if (result.ready) return false;
  return (result.diagnostics?.elementCount ?? 0) === 0;
}

/**
 * 导航阶段的可重建错误：渲染进程无响应 / 执行上下文反复销毁 / 标签已不存在。
 *   URL 策略类错误（URL_BLOCKED、NAVIGATION_FAILED）绝不能重建 —— 那是策略结论。
 */
export function isRecyclableNavigationError(error: unknown): boolean {
  if (!isBrowserAgentError(error)) return false;
  return (
    error.code === 'CDP_TIMEOUT' || error.code === 'CDP_ERROR' || error.code === 'TARGET_NOT_FOUND'
  );
}

/** 卡死时给模型的可执行结论（避免它继续在同一个坏标签上重试）。 */
function describeStall(result: NavigateResult, recycled: boolean): string {
  const d = result.diagnostics;
  const state =
    d === null
      ? '文档状态读取失败（渲染进程无响应）'
      : `readyState=${d.readyState}、元素数=${d.elementCount}、视口=${d.viewport.width}x${d.viewport.height}`;
  if (recycled) {
    return `已自动重建标签页重试，页面仍然没有可解析内容（${state}）。这说明是站点侧拒绝/拦截，不是标签状态问题：请停止重试本 URL，改用其它入口（如站内搜索 URL）或告知用户需要人工登录/验证。`;
  }
  return `页面未解析到任何可操作元素（${state}）。若重试一次仍为空，请换入口 URL 或改用可见模式（CODEL_BROWSER_HEADLESS=0）排查。`;
}

export class BrowserHost {
  readonly config: BrowserAgentConfig;
  readonly logger: Logger;
  readonly redactor: Redactor;
  private readonly memoryStore: MemoryStore;
  private readonly programCache: ProgramCacheStore;
  private readonly uploadPolicy: UploadPolicy;
  private readonly urlPolicy: UrlPolicy;
  private readonly originMemory = new Map<string, OriginMemory>();
  /**
   * §browser-session（ADR-0095）：按会话隔离的浏览器运行时状态。
   *   键 = 会话 id。记忆与程序缓存不在此列（全局共享，见 ADR-0095 决策 3）。
   */
  private readonly sessions = new Map<string, SessionState>();
  /** CDP page session id → 会话键：把 OOPIF 事件路由回所属会话。 */
  private readonly cdpSessionToKey = new Map<string, string>();
  /** targetId → CDP session id（CDP 层事实，与会话无关）。 */
  private readonly cdpSessionByTarget = new Map<string, string>();
  private readonly unsubscribers: Array<() => void> = [];
  private client: CdpClient | null = null;
  private endpoint: ChromeEndpoint | null = null;
  private vaultInstance: Vault | null = null;
  private starting: Promise<void> | null = null;
  /**
   * §browser-session：刚创建、尚未接管到会话的 target（防竞态）。
   *   enforceSingleTab 清理孤儿标签页时必须跳过它们 —— 否则并发会话下，
   *   一个会话会把另一个会话刚建好、还没接管的标签页当成垃圾关掉。
   */
  private readonly reservedTargets = new Set<string>();
  /** ADR-0091：每任务键的失败自截图计数（成本闸门，配置上限后不再附图）。 */
  private readonly failureShotCounts = new Map<string, number>();
  /**
   * ADR-0092：投屏帧监听器（MCP server 挂接 → 自定义 notification 推给 desktop）。
   * §browser-session：附带会话 id —— 同浏览器进程会同时产出多个会话的帧。
   */
  private previewListener: ((frame: ScreencastFrame, sessionKey: string) => void) | null = null;
  /** ADR-0092：下载事件监听器（同上转发，附带会话 id）。 */
  private downloadListener: ((ev: DownloadEventPayload, sessionKey: string) => void) | null = null;
  /** 2026-11-18：空闲自动关浏览器定时器（每次工具调用重置）。 */
  private idleTimer: NodeJS.Timeout | null = null;
  /** 2026-11-18：关闭流程互斥 —— 工具调用先等 shutdown 结束再重建，避免半关闭态 attach。 */
  private stopping: Promise<void> | null = null;

  constructor(options: BrowserHostOptions) {
    this.config = options.config;
    this.redactor = options.redactor ?? new Redactor();
    this.logger = options.logger ?? createDefaultLogger(this.config, this.redactor);
    this.memoryStore =
      options.memoryStore ??
      new MemoryStore({
        dir: this.config.memory.dir,
        keepVersions: this.config.memory.keepVersions,
        logger: this.logger,
      });
    this.programCache =
      options.programCache ??
      new ProgramCacheStore({
        dir: join(this.config.memory.dir, 'programs'),
        logger: this.logger,
      });
    this.uploadPolicy = new UploadPolicy(this.config.security.allowedUploadDirs);
    this.urlPolicy = new UrlPolicy(this.config.security);
    this.vaultInstance = options.vault ?? null;
  }

  get vault(): Vault {
    if (this.vaultInstance === null) {
      // register/list/delete 不需要浏览器；只有 fillSecret 才需要 wsUrl。
      this.vaultInstance = new Vault({
        config: this.config,
        wsUrl: this.endpoint?.wsUrl ?? '',
        logger: this.logger,
        redactor: this.redactor,
      });
    }
    return this.vaultInstance;
  }

  // ─── §browser-session（ADR-0095）：会话状态存取 ────────────────────────────

  /**
   * 取（或建）指定会话的运行时状态。
   *
   *   创建即意味着「这个会话要独占一个标签页」—— 惰性创建，模型不碰浏览器时
   *   不会凭空开标签页。
   */
  private sessionState(key: string): SessionState {
    const existing = this.sessions.get(key);
    if (existing !== undefined) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const created: SessionState = {
      key,
      page: null,
      lastProbe: null,
      lastStateId: null,
      frames: new Map(),
      framePages: new Map(),
      frameStateIds: new Map(),
      screencastDesired: false,
      lastUsedAt: Date.now(),
    };
    this.sessions.set(key, created);
    this.evictSessionsIfNeeded();
    return created;
  }

  /** 当前 ALS 会话的状态（工具调用路径）。 */
  private get current(): SessionState {
    return this.sessionState(currentSessionKey());
  }

  // 以下 getter/setter 把原全局字段映射到「当前会话」——
  //   host 内部有 30+ 处 this.page / this.lastProbe 引用，用访问器收敛比逐个改签名
  //   改动面小一个数量级，且语义等价（每个调用点都在某个会话上下文里）。

  private get page(): BrowserPage | null {
    return this.current.page;
  }

  private set page(value: BrowserPage | null) {
    this.current.page = value;
  }

  private get lastProbe(): ProbeResult | null {
    return this.current.lastProbe;
  }

  private set lastProbe(value: ProbeResult | null) {
    this.current.lastProbe = value;
  }

  private get lastStateId(): string | null {
    return this.current.lastStateId;
  }

  private set lastStateId(value: string | null) {
    this.current.lastStateId = value;
  }

  private get frames(): Map<string, FrameInfo> {
    return this.current.frames;
  }

  private get framePages(): Map<string, BrowserPage> {
    return this.current.framePages;
  }

  private get frameStateIds(): Map<string, string | null> {
    return this.current.frameStateIds;
  }

  private get screencastDesired(): boolean {
    return this.current.screencastDesired;
  }

  private set screencastDesired(value: boolean) {
    this.current.screencastDesired = value;
  }

  /**
   * 会话数超上限时按 LRU 驱逐最老的会话（关掉它的标签页）。
   *
   *   上限存在的原因：attach 模式下标签页开在**用户的真实浏览器**里，
   *   不驱逐就会在用户浏览器里无限堆标签页。
   */
  private evictSessionsIfNeeded(): void {
    while (this.sessions.size > MAX_LIVE_SESSIONS) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, state] of this.sessions) {
        if (state.lastUsedAt < oldestAt) {
          oldestAt = state.lastUsedAt;
          oldestKey = key;
        }
      }
      if (oldestKey === null) return;
      const victim = this.sessions.get(oldestKey);
      this.sessions.delete(oldestKey);
      if (victim === undefined) return;
      this.logger.info('evicting least-recently-used browser session', { sessionKey: oldestKey });
      if (victim.page !== null) {
        const targetId = victim.page.targetId;
        void victim.page.dispose();
        void this.client?.send('Target.closeTarget', { targetId }).catch(() => undefined);
      }
      for (const page of victim.framePages.values()) void page.dispose();
    }
  }

  async ensureStarted(): Promise<void> {
    await this.ensureStartedFor(this.current);
  }

  /**
   * §browser-session（ADR-0095）：确保**指定会话**有可用的主标签页。
   *
   *   浏览器进程是**全局共享**的（一个 Chrome），但标签页是**每会话一个**。
   */
  private async ensureStartedFor(state: SessionState): Promise<void> {
    this.touchActivity();
    // 若上一次（空闲/退出）关闭尚在进行，先等它尘埃落定，再决定重建。
    if (this.stopping !== null) await this.stopping;
    const connected = this.client?.connected === true;
    if (!connected) {
      // 浏览器未启动 → 串行启动（全局一次，多会话共享同一浏览器进程）。
      if (this.starting === null) {
        this.starting = this.startBrowser();
      }
      try {
        await this.starting;
      } finally {
        this.starting = null;
      }
    }
    const page = state.page;
    if (page !== null && (await this.isPageAlive(page))) {
      // 2026-11-18：每次调用顺手清理多余 tab（站点弹窗/脚本残留）。
      await this.enforceSingleTab(state);
      return;
    }
    if (page !== null) {
      this.logger.warn('session page target lost; re-attaching', {
        targetId: page.targetId,
        sessionKey: state.key,
      });
    }
    state.page = null;
    state.lastProbe = null;
    state.lastStateId = null;
    await this.attachSessionPage(state);
  }

  /**
   * §browser-session（ADR-0095）：为会话**新建**一个标签页并接管。
   *
   *   与旧实现的关键差别：旧 `findOrCreatePageTarget` 会**复用**任意已存在的
   *   page target —— 那是「全局单页」的根因（两个会话抢同一个标签页）。
   *   现在每个会话都新开一个 target，互不干扰。
   */
  private async attachSessionPage(state: SessionState): Promise<void> {
    const client = this.requireClient();
    const created = await client.send<{ targetId?: string }>('Target.createTarget', {
      url: 'about:blank',
    });
    if (created.targetId === undefined) {
      throw new BrowserAgentError('CDP_CONNECT_FAILED', '无法创建浏览器标签页');
    }
    // 预留：防并发下被别的会话的孤儿清理误关（接管完成后自动释放）。
    this.reservedTargets.add(created.targetId);
    try {
      await this.ensureSessionPage(state, created.targetId);
    } finally {
      this.reservedTargets.delete(created.targetId);
    }
  }

  /**
   * 2026-11-18：只保留各会话自己的主页面 —— 关闭**无主**的 page target
   *   （站点弹窗 / 脚本残留）。
   *   §browser-session：其他会话的标签页**必须保留**（那是它们的运行时），
   *   否则两个会话并行时会被互相清场。
   */
  private async enforceSingleTab(state: SessionState): Promise<void> {
    if (this.config.browser.singleTab === false) return;
    try {
      const client = this.requireClient();
      const targets = await this.pageTargetIdSet(client);
      const owned = this.ownedTargetIds();
      for (const targetId of targets) {
        if (owned.has(targetId)) continue;
        if (this.reservedTargets.has(targetId)) continue;
        this.logger.debug('closing orphan tab', { targetId });
        void client.send('Target.closeTarget', { targetId }).catch(() => undefined);
      }
    } catch {
      // 清理失败不影响本次调用
    }
    void state;
  }

  /** 所有会话占用的 targetId 集合（供 enforceSingleTab 保留）。 */
  private ownedTargetIds(): Set<string> {
    const out = new Set<string>();
    for (const state of this.sessions.values()) {
      if (state.page !== null) out.add(state.page.targetId);
    }
    return out;
  }

  /** 当前所有 page target id（adopt/enforce 共用）。 */
  private async pageTargetIdSet(client = this.client): Promise<Set<string>> {
    if (client === null || !client.connected) return new Set();
    try {
      const { targetInfos } = await client.send<{
        targetInfos?: Array<{ targetId?: string; type?: string }>;
      }>('Target.getTargets');
      return new Set(
        (targetInfos ?? [])
          .filter((t) => t.type === 'page' && t.targetId !== undefined)
          .map((t) => t.targetId as string),
      );
    } catch {
      return new Set();
    }
  }

  /**
   * 2026-11-18：点击/程序可能打开新标签页（target=_blank）—— 把新页接管为主 page。
   *   旧行为：新 tab 被 singleTab 当多余页关掉，视频永远打不开（实测 B 站视频卡）。
   *   2026-11-18 修订：点联想词时站点会先开一个 about:blank 空窗口 —— 必须等新页
   *   真正加载出 URL 再接管；一直空白则不接管（原页往往已完成跳转）。
   */
  private async adoptNewPage(state: SessionState, known: Set<string>): Promise<BrowserPage | null> {
    try {
      const client = this.requireClient();
      let fresh: Array<{ targetId: string; url: string }> = [];
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const { targetInfos } = await client.send<{
          targetInfos?: Array<{ targetId?: string; type?: string; url?: string }>;
        }>('Target.getTargets');
        fresh = (targetInfos ?? [])
          .filter((t) => t.type === 'page' && t.targetId !== undefined && !known.has(t.targetId))
          .map((t) => ({ targetId: t.targetId as string, url: t.url ?? '' }));
        if (fresh.length === 0) return null;
        const useful = fresh.filter(
          (t) => t.url.length > 0 && !/^(about:blank|chrome:|edge:|devtools:)/u.test(t.url),
        );
        if (useful.length > 0) {
          const adopted = useful[useful.length - 1]!.targetId;
          this.logger.info('new tab opened by action; adopting as session page', {
            targetId: adopted,
            sessionKey: state.key,
          });
          await this.ensureSessionPage(state, adopted);
          return state.page;
        }
        // 全是无 URL 的新页（about:blank）：等它完成首个导航再判断
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      this.logger.info('fresh tab stayed blank; keeping current page', {
        blankTabs: fresh.length,
      });
      return null;
    } catch {
      return null;
    }
  }

  /** 每次工具调用重置空闲计时（0 = 策略关闭）。 */
  private touchActivity(): void {
    const ms = this.config.browser.idleShutdownMs;
    if (!(ms > 0)) return;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.idleShutdown();
    }, ms);
    this.idleTimer.unref?.();
  }

  /** 空闲超时：关闭受管浏览器释放内存（MCP 进程保留，下次调用自动重建）。 */
  private async idleShutdown(): Promise<void> {
    if (this.page === null && this.client === null) return;
    this.logger.info('browser idle; shutting down managed browser', {
      idleShutdownMs: this.config.browser.idleShutdownMs,
    });
    this.stopping = this.shutdown();
    try {
      await this.stopping;
    } finally {
      this.stopping = null;
    }
  }

  /** page 指向的 target 是否仍存在（Target.getTargetInfo 报错 = 已消失）。 */
  private async isPageAlive(page: BrowserPage): Promise<boolean> {
    try {
      await this.requireClient().send('Target.getTargetInfo', {
        targetId: page.targetId,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 会话主页面 target 已消失：清空该会话的 page 与探针缓存
   *   （下次 ensureStarted 自动重建）。
   *   §browser-session：只清**本会话**的 —— 别的会话的标签页不受影响。
   */
  private resetSessionPage(state: SessionState): void {
    const page = state.page;
    state.page = null;
    state.lastProbe = null;
    state.lastStateId = null;
    if (page !== null) {
      this.cdpSessionToKey.delete(page.sessionId);
      this.cdpSessionByTarget.delete(page.targetId);
    }
    void page?.dispose();
  }

  /**
   * 2026-11-18（bilibili 实测）：重建主标签页 —— 坏标签的唯一可靠解法。
   *   现象：Page.navigate 返回成功、URL 已提交，但 readyState 永远 loading、
   *   文档零元素、Page.captureScreenshot 永不返回；此时在同一条 CDP 连接上
   *   换 URL 也没用（example.com 反而正常），只能换 target。
   *   流程：stopLoading → 关闭旧 target → 等它真的消失 → 新建 about:blank 并接管。
   *   浏览器进程与登录态都复用（不重新 launch），所以不会丢 cookie。
   *   任何一步失败都返回 null，调用方按原结果继续，不额外抛错。
   *
   *   §browser-session：重建只影响**本会话**的标签页（不复用其他会话的 target）。
   */
  private async recycleSessionPage(state: SessionState): Promise<BrowserPage | null> {
    const stale = state.page;
    const client = this.client;
    if (stale === null || client === null || !client.connected) return null;
    const oldTarget = stale.targetId;
    this.logger.warn('session page wedged; recycling tab', {
      targetId: oldTarget,
      sessionKey: state.key,
    });
    try {
      await stale.stopLoading();
    } catch {
      // 标签已无响应也继续：关掉重建才是目的。
    }
    // 先主动清空，避免 closeTarget 的 detached 事件重复 reset 一次。
    this.resetSessionPage(state);
    await client.send('Target.closeTarget', { targetId: oldTarget }).catch(() => undefined);
    // 等旧 target 真正从列表消失，否则新建时可能撞上同一个 target。
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        await client.send('Target.getTargetInfo', { targetId: oldTarget });
      } catch {
        break;
      }
    }
    try {
      await this.attachSessionPage(state);
      await this.enforceSingleTab(state);
      this.logger.info('session page recycled', { sessionKey: state.key });
      return state.page;
    } catch (error) {
      this.logger.warn('recycle session page failed', { error: errorMessage(error) });
      return null;
    }
  }

  private async startBrowser(): Promise<void> {
    this.endpoint =
      this.config.browser.mode === 'attach' && this.config.browser.cdpEndpoint !== null
        ? await attachChrome(this.config.browser.cdpEndpoint)
        : await launchChrome({
            executablePath:
              this.config.browser.browserPath ??
              findChromeExecutable(this.config.browser.browserPath),
            userDataDir: this.config.browser.profileDir,
            headless: this.config.browser.headless,
            viewport: this.config.browser.viewport,
            extraArgs: this.config.browser.extraArgs,
            launchTimeoutMs: this.config.browser.launchTimeoutMs,
            logger: this.logger,
          });

    const client = new CdpClient(this.logger);
    await client.connect(this.endpoint.wsUrl);
    this.vaultInstance?.setEndpoint(this.endpoint.wsUrl);
    this.client = client;
    this.unsubscribers.push(
      client.onMethod('Target.attachedToTarget', (event) => this.handleAttached(event)),
      client.onMethod('Target.detachedFromTarget', (event) => this.handleDetached(event)),
      // renderer 崩溃同样会让 session 失效 → 同一失效路径（主页面时重置 page）。
      client.onMethod('Target.targetCrashed', (event) => this.handleDetached(event)),
      client.onClose(() => {
        this.logger.warn('browser host connection closed');
        // §browser-session：连接断了，所有会话的页面句柄一并失效
        //   （否则各会话会拿着死 session 反复报 -32001）。
        for (const state of this.sessions.values()) {
          state.page = null;
          state.lastProbe = null;
          state.lastStateId = null;
        }
        this.cdpSessionToKey.clear();
        this.cdpSessionByTarget.clear();
      }),
    );

    await client.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });

    // §browser-session：**不**在这里建标签页 —— 标签页按会话惰性创建
    //   （每个会话独占一个；见 attachSessionPage）。
    this.logger.info('browser host started', {
      mode: this.config.browser.mode,
      port: this.endpoint.port,
    });
  }

  /**
   * §browser-session（ADR-0095）：把某个 target 接管为**指定会话**的主页面。
   */
  private async ensureSessionPage(state: SessionState, targetId: string): Promise<void> {
    if (state.page !== null && state.page.targetId === targetId) return;
    const client = this.requireClient();
    const sessionId = await this.ensureSession(state, targetId);
    const page = new BrowserPage({
      client,
      sessionId,
      targetId,
      config: this.config,
      logger: this.logger,
      urlPolicy: this.urlPolicy,
    });
    await page.initialize();
    await this.enableChildAutoAttach(page.sessionId);
    const previous = state.page;
    state.page = page;
    state.lastProbe = null;
    state.lastStateId = null;
    // CDP session → 会话键映射：OOPIF 事件据此路由回所属会话。
    this.cdpSessionToKey.set(page.sessionId, state.key);
    this.cdpSessionByTarget.set(targetId, page.sessionId);
    // 2026-11-18：换页（含新 tab 接管）时释放旧 page，避免监听器/memory 泄漏。
    if (previous !== null && previous !== page) {
      this.cdpSessionToKey.delete(previous.sessionId);
      this.cdpSessionByTarget.delete(previous.targetId);
      void previous.dispose();
    }
    // ADR-0092：主 page 的下载事件转发给 host 监听器（page 换目标后重新挂接）。
    //   §browser-session：带上会话 id —— 同浏览器进程会同时有多个会话在下载。
    const sessionKey = state.key;
    page.onDownloadEvent((ev) => {
      if (this.downloadListener !== null) this.downloadListener(ev, sessionKey);
    });
    // 2026-11-18：投屏期望仍在（用户开着预览）→ 页面重建后自动重新挂接，
    //   避免预览停在下线前的最后一帧（面板显示运行中但画面不再更新）。
    if (state.screencastDesired) {
      await this.attachScreencast(state, page);
    }
  }

  /**
   * OOPIF 是 page target 的子 target，必须在 page session 上开启 autoAttach；
   * 只在 browser session 上开启只能拿到新页面，拿不到跨域 iframe。
   */
  private async enableChildAutoAttach(sessionId: string): Promise<void> {
    await this.requireClient()
      .send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        { sessionId },
      )
      .catch((error: unknown) => {
        this.logger.debug('child autoAttach failed', { error: errorMessage(error) });
      });
  }

  /**
   * 取得 target 的 CDP session id（已 attach 过就复用，不重复 attach）。
   *
   *   §browser-session：映射是**全局**的（CDP 层事实），但记录了归属会话，
   *   以便把 OOPIF 事件路由回去。
   */
  private async ensureSession(state: SessionState, targetId: string): Promise<string> {
    const existing = [...state.frames.values()].find((frame) => frame.targetId === targetId);
    if (existing !== undefined) return existing.sessionId;
    const main = state.page;
    if (main !== null && main.targetId === targetId) return main.sessionId;
    const known = this.cdpSessionByTarget.get(targetId);
    if (known !== undefined) return known;
    const client = this.requireClient();
    const attached = await client.send<{ sessionId?: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    if (attached.sessionId === undefined) {
      throw new BrowserAgentError('CDP_CONNECT_FAILED', `无法 attach 到 target ${targetId}`);
    }
    this.cdpSessionByTarget.set(targetId, attached.sessionId);
    this.cdpSessionToKey.set(attached.sessionId, state.key);
    return attached.sessionId;
  }

  /**
   * OOPIF 子 target attach 事件。
   *
   *   §browser-session（ADR-0095）：flatten 模式下 `Target.attachedToTarget` 事件
   *   走在**父 target 的 session 通道**上 —— event.sessionId 即父 session id，
   *   据此反查归属会话，把子 frame 记到**那个会话**名下。
   *   （不这样做的话，A 会话里的跨域 iframe 会跑到 B 会话的 frame 列表里。）
   */
  private handleAttached(event: CdpEvent): void {
    const sessionId =
      typeof event.params['sessionId'] === 'string' ? event.params['sessionId'] : undefined;
    const targetInfo = event.params['targetInfo'] as
      | { targetId?: string; type?: string; url?: string; title?: string }
      | undefined;
    if (sessionId === undefined || targetInfo?.targetId === undefined) return;
    if (targetInfo.type !== 'iframe') return;
    // flatten 模式下事件走**父 session 通道** → event.sessionId 即父 session id。
    const parentCdpSessionId = event.sessionId;
    if (parentCdpSessionId === undefined) return;
    const ownerKey = this.cdpSessionToKey.get(parentCdpSessionId);
    if (ownerKey === undefined) {
      this.logger.debug('oopif attached to unknown session; ignored', {
        targetId: targetInfo.targetId,
        cdpSessionId: event.sessionId,
      });
      return;
    }
    const owner = this.sessions.get(ownerKey);
    if (owner === undefined) return;
    owner.frames.set(targetInfo.targetId, {
      targetId: targetInfo.targetId,
      url: targetInfo.url ?? '',
      title: targetInfo.title ?? '',
      sessionId,
    });
    this.cdpSessionToKey.set(sessionId, ownerKey);
    this.logger.debug('oopif attached', {
      targetId: targetInfo.targetId,
      url: targetInfo.url,
      sessionKey: ownerKey,
    });
  }

  /**
   * target detach / crash 事件。
   *
   *   §browser-session：只失效**归属该 target 的那个会话**的 page ——
   *   别的会话的标签页不受影响。
   */
  private handleDetached(event: CdpEvent): void {
    const targetId =
      typeof event.params['targetId'] === 'string' ? event.params['targetId'] : undefined;
    if (targetId === undefined) return;
    // 主页面 target 被关闭/崩溃：必须立即失效 page 对象，否则指向的
    //   session 已不存在，后续所有命令都会 -32001（预览也就一直空白）。
    for (const state of this.sessions.values()) {
      if (state.page !== null && state.page.targetId === targetId) {
        this.resetSessionPage(state);
      }
      // OOPIF 子 frame：同样只清归属会话的那份。
      if (state.frames.has(targetId)) {
        state.frames.delete(targetId);
        state.frameStateIds.delete(targetId);
        void state.framePages.get(targetId)?.dispose();
        state.framePages.delete(targetId);
      }
    }
    this.cdpSessionByTarget.delete(targetId);
  }

  private requireClient(): CdpClient {
    if (this.client === null || !this.client.connected) {
      throw new BrowserAgentError('CDP_DISCONNECTED', '浏览器未连接', { recoverable: true });
    }
    return this.client;
  }

  private requirePage(): BrowserPage {
    if (this.page === null) {
      throw new BrowserAgentError('CDP_DISCONNECTED', '页面未初始化', { recoverable: true });
    }
    return this.page;
  }

  async getPage(frameId?: string): Promise<BrowserPage> {
    await this.ensureStarted();
    const normalized = normalizeMainFrameAlias(frameId);
    if (normalized === undefined) return this.requirePage();
    const cached = this.framePages.get(normalized);
    if (cached !== undefined) return cached;
    const info = this.frames.get(normalized);
    if (info === undefined) {
      throw new BrowserAgentError(
        'TARGET_NOT_FOUND',
        `未知 frameId：${normalized}（主页面请省略 frameId；OOPIF 子 frame 用 browser_frames 列出）`,
        {
          recoverable: true,
          details: { knownFrames: [...this.frames.keys()] },
        },
      );
    }
    const page = new BrowserPage({
      client: this.requireClient(),
      sessionId: info.sessionId,
      targetId: info.targetId,
      config: this.config,
      logger: this.logger,
      urlPolicy: this.urlPolicy,
    });
    await page.initialize();
    this.framePages.set(normalized, page);
    return page;
  }

  listFrames(): FrameInfo[] {
    return [...this.frames.values()];
  }

  async navigate(url: string): Promise<SnapshotOutput> {
    const page = await this.getPage();
    let target = page;
    let recycled = false;
    let result: NavigateResult;
    try {
      result = await page.navigate(url);
    } catch (error) {
      // 渲染进程无响应/上下文反复销毁时 Page.navigate 或探针会直接抛错 ——
      //   和「提交了但零元素」是同一类坏标签，同样重建后重试一次。
      if (!isRecyclableNavigationError(error)) throw error;
      const fresh = await this.recycleSessionPage(this.current);
      if (fresh === null) throw error;
      recycled = true;
      target = fresh;
      result = await fresh.navigate(url);
    }

    // 2026-11-18（bilibili 实测）：坏标签的典型症状是「导航已提交、readyState 永远
    //   loading、文档零元素」。此时模型无法自行判断，只能原地 wait/snapshot/
    //   screenshot 反复重试（实测 13 分钟、0 op 有效产出）。同一浏览器内新建标签
    //   可立即恢复（失败实例里实测 1.1s 出 3682 个节点），所以直接重建标签重试一次。
    if (!recycled && isWedgedNavigation(result)) {
      const fresh = await this.recycleSessionPage(this.current);
      if (fresh !== null) {
        recycled = true;
        target = fresh;
        result = await fresh.navigate(url);
      }
    }

    const probe = await target.probe();
    const summary = await this.observe(probe, null, target);
    const out = this.snapshotOutput(result.url, result.snapshot.text, summary, result.settle);

    if (probe.nodes.length === 0) {
      // 2026-11-18（bilibili 实测）：页面已提交但无可解析元素 → 多半是反爬/未渲染。
      //   明确诊断，避免模型反复「wait + snapshot + screenshot」空转（实测 245s）。
      const note = describeStall(result, recycled);
      return { ...out, text: `${out.text}\nNOTE: ${note}` };
    }
    if (!result.ready) {
      // 文档仍在加载但已经有内容（慢站点）：提示一次，不阻断。
      return {
        ...out,
        text: `${out.text}\nNOTE: 页面仍在加载（readyState=${result.diagnostics?.readyState ?? 'unknown'}），内容可能不完整；如需最新状态请再调用一次 browser_snapshot。`,
      };
    }
    return out;
  }

  async snapshot(
    options: {
      full?: boolean | undefined;
      frameId?: string | undefined;
      maxNodes?: number | undefined;
    } = {},
  ): Promise<SnapshotOutput> {
    const page = await this.getPage(options.frameId);
    if (options.full === false && this.lastProbe !== null && options.frameId === undefined) {
      const result = await page.snapshot(this.lastProbe);
      const summary = await this.observe(result.probe, null, page);
      return this.snapshotOutput(result.probe.url, result.result.text, summary, null);
    }
    const probe = await page.probe();
    const formatted = formatSnapshot(probe, {
      maxNodes: options.maxNodes ?? this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    const summary = await this.observe(probe, null, page);
    const out = this.snapshotOutput(probe.url, formatted.text, summary, null);
    if (probe.nodes.length === 0) {
      // 同一类坏标签：快照为空时给出可执行结论，别让模型继续「快照 → 等待 → 快照」空转。
      const diag = await page.readDiagnostics().catch(() => null);
      const state =
        diag === null
          ? '文档状态读取失败（渲染进程无响应）'
          : `readyState=${diag.readyState}、元素数=${diag.elementCount}`;
      return {
        ...out,
        text: `${out.text}\nNOTE: 当前页没有可解析元素（${state}）。如果是刚导航过来，直接重试一次 browser_navigate（会自动重建标签页）；仍为空则说明站点拦截，请换入口或告知用户。`,
      };
    }
    return out;
  }

  async click(
    target: TargetSpec & { opId?: string | undefined; frameId?: string | undefined },
  ): Promise<ActionOutput> {
    // 2026-11-18：模型常把可选字段传成空串（opId:""）—— 空串必须视为未提供，
    //   否则 resolveTarget 会拿 "" 去记忆里查并招 TARGET_NOT_FOUND（实测 click 全失败）。
    const spec = normalizeTargetFields(target);
    const page = await this.getPage(spec.frameId);
    const resolvedTarget = await this.resolveTarget(spec);
    const actionOpId = spec.opId ?? this.findOpIdForTarget(resolvedTarget);
    // 2026-11-18：点击可能开新标签页（target=_blank，B 站视频卡就是）——
    //   先记下当前 page targets，点击后把新页接管为主 page。
    const known = await this.pageTargetIdSet();
    const result = await page.click(resolvedTarget);
    const adopted = await this.adoptNewPage(this.current, known);
    if (adopted !== null) {
      const probe = await adopted.probe();
      const formatted = formatSnapshot(probe, {
        maxNodes: this.config.perception.maxNodes,
        maxNameLength: this.config.perception.maxNameLength,
      });
      const summary = await this.observe(probe, null, adopted);
      return {
        ...this.snapshotOutput(probe.url, formatted.text, summary, null),
        diff: result.diff.text,
      };
    }
    const summary = await this.observe(result.probe, actionOpId, page);
    return {
      ...this.snapshotOutput(result.probe.url, result.diff.text, summary, result.settle),
      diff: result.diff.text,
    };
  }

  async type(
    target: TargetSpec & {
      opId?: string | undefined;
      frameId?: string | undefined;
      text: string;
      submitKey?: string | undefined;
      clear?: boolean | undefined;
    },
  ): Promise<ActionOutput> {
    const spec = normalizeTargetFields(target);
    const page = await this.getPage(spec.frameId);
    const resolvedTarget = await this.resolveTarget(spec);
    const actionOpId = spec.opId ?? this.findOpIdForTarget(resolvedTarget);
    const result = await page.type(resolvedTarget, target.text, {
      ...(target.submitKey === undefined ? {} : { submitKey: target.submitKey }),
      ...(target.clear === undefined ? {} : { clear: target.clear }),
    });
    const summary = await this.observe(result.probe, actionOpId, page);
    return {
      ...this.snapshotOutput(result.probe.url, result.diff.text, summary, result.settle),
      diff: result.diff.text,
    };
  }

  /** 上传文件到 input[type=file]；白名单校验先于任何页面动作。 */
  async upload(
    target: TargetSpec & {
      opId?: string | undefined;
      frameId?: string | undefined;
      files: string[];
    },
  ): Promise<ActionOutput> {
    this.uploadPolicy.assertAllowed(target.files);
    const spec = normalizeTargetFields(target);
    const page = await this.getPage(spec.frameId);
    const resolvedTarget = await this.resolveTarget(spec);
    const result = await page.uploadFiles(resolvedTarget, target.files);
    const summary = await this.observe(result.probe, null, page);
    return {
      ...this.snapshotOutput(result.probe.url, result.diff.text, summary, result.settle),
      diff: result.diff.text,
    };
  }

  async press(key: string): Promise<ActionOutput> {
    const page = await this.getPage();
    const result = await page.press(key);
    const summary = await this.observe(result.probe, null, page);
    return {
      ...this.snapshotOutput(result.probe.url, result.diff.text, summary, result.settle),
      diff: result.diff.text,
    };
  }

  async scroll(deltaX: number, deltaY: number): Promise<ActionOutput> {
    const page = await this.getPage();
    const result = await page.scroll(deltaX, deltaY);
    const summary = await this.observe(result.probe, null, page);
    return {
      ...this.snapshotOutput(result.probe.url, result.diff.text, summary, result.settle),
      diff: result.diff.text,
    };
  }

  async wait(options: {
    ms?: number | undefined;
    state?: string | undefined;
    timeoutMs?: number | undefined;
  }): Promise<SnapshotOutput> {
    const page = await this.getPage();
    // 空串 state 视为未提供（模型常传 state:'' 又带 ms；旧逻辑会去等一个不存在的
    //   空名状态直到超时）。
    const state =
      typeof options.state === 'string' && options.state.trim().length > 0
        ? options.state.trim()
        : undefined;
    if (options.ms !== undefined && state === undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.ms));
    } else if (state !== undefined) {
      const timeoutMs = options.timeoutMs ?? 5_000;
      // 2026-11-18：未知 stateId 直接失败 —— 旧行为会空等到 timeout（实测一次白等 15s）。
      //   记忆里没有该 id 时永远等不到，早失败并给出可执行的下一步。
      const origin = this.currentOrigin();
      if (origin !== null) {
        const mem = await this.memoryFor(origin);
        if (mem.memory.states[state] === undefined) {
          throw new BrowserAgentError(
            'PROGRAM_INVALID',
            `未知状态：${state}（该 origin 已学 ${Object.keys(mem.memory.states).length} 个状态）。先用 browser_snapshot 查看当前 state，或改用 ms 延时`,
          );
        }
      }
      const result = await page.waitForState((probe) => this.matchesState(probe, state), timeoutMs);
      if (!result.matched) {
        throw new BrowserAgentError('ACTION_TIMEOUT', `等待状态 ${state} 超时（${timeoutMs}ms）`, {
          recoverable: true,
        });
      }
    } else {
      throw new BrowserAgentError('PROGRAM_INVALID', 'browser_wait 需要 ms 或 state');
    }
    return this.snapshot({ full: true });
  }

  /**
   * ADR-0091：页面截图（browser_screenshot 工具入口）。
   *   - clip 经 vision.maxWidth/maxHeight 钳制（crop 不 resize，零依赖纪律）；
   *   - 落盘 artifacts 目录；base64 超过 maxImageBytes 时仅返回路径 + hint（显式降级）。
   */
  async screenshot(
    options: { clip?: { x: number; y: number; width: number; height: number } | undefined } = {},
  ): Promise<ScreenshotOutput> {
    const page = await this.getPage();
    const shot = await page.captureScreenshot({
      ...(options.clip === undefined ? {} : { clip: options.clip }),
    });
    const saved = this.saveScreenshot(shot.data);
    const overBytes = shot.data.length > this.config.vision.maxImageBytes;
    const images = overBytes ? [] : [{ mimeType: shot.mimeType, data: shot.data }];
    const text =
      `[screenshot ${saved.path}] ${shot.width}x${shot.height} jpeg ${saved.bytes}B` +
      (overBytes
        ? ` — base64 超过 maxImageBytes(${this.config.vision.maxImageBytes})，未随结果携带图片，请按路径查看`
        : '');
    return {
      text,
      path: saved.path,
      width: shot.width,
      height: shot.height,
      bytes: saved.bytes,
      images,
    };
  }

  /**
   * ADR-0091：可恢复失败后的自截图（MCP server 错误路径调用，修复链路输入）。
   *   - 每任务键受 maxFailureShotsPerTask 闸门（成本控制）；
   *   - 浏览器未启动 / 已断开时静默跳过：截图是增强信号，不能成为新的失败源；
   *   - 不走 getPage()（会自动拉起浏览器）。
   */
  async failureScreenshot(taskKey: string): Promise<{
    mimeType: string;
    data: string;
    path: string;
  } | null> {
    if (!this.config.vision.onFailure) return null;
    const used = this.failureShotCounts.get(taskKey) ?? 0;
    if (used >= this.config.vision.maxFailureShotsPerTask) return null;
    this.failureShotCounts.set(taskKey, used + 1);
    if (this.failureShotCounts.size > 256) {
      const first = this.failureShotCounts.keys().next();
      if (!first.done) this.failureShotCounts.delete(first.value);
    }
    const page = this.page;
    if (page === null) return null;
    try {
      const shot = await page.captureScreenshot({});
      const saved = this.saveScreenshot(shot.data);
      return { mimeType: shot.mimeType, data: shot.data, path: saved.path };
    } catch (error) {
      this.logger.warn('失败自截图未产出（忽略，不影响原错误）', {
        error: errorMessage(error),
      });
      return null;
    }
  }

  /** 落盘截图到 vision.artifactsDir；返回 {path, bytes}。 */
  private saveScreenshot(base64: string): { path: string; bytes: number } {
    const dir = this.config.vision.artifactsDir;
    mkdirSync(dir, { recursive: true });
    const name = `screenshot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpeg`;
    const path = join(dir, name);
    const buffer = Buffer.from(base64, 'base64');
    writeFileSync(path, buffer);
    return { path, bytes: buffer.byteLength };
  }

  // ─── ADR-0092：预览投屏（只读镜像，帧不落盘） ──────────────────────

  /**
   * 投屏帧监听（MCP server 挂接后经自定义 notification 推给 desktop 面板）。
   *
   *   §browser-session（ADR-0095）：回调带**会话 id** —— 同一浏览器进程会同时
   *   产出多个会话的帧，desktop 侧靠它把帧路由到对应会话的面板。
   */
  onPreviewFrame(listener: (frame: ScreencastFrame, sessionKey: string) => void): void {
    this.previewListener = listener;
  }

  /** 下载事件监听（Page.downloadWillBegin / Progress 归并）；§browser-session 带会话 id。 */
  onDownloadEvent(listener: (ev: DownloadEventPayload, sessionKey: string) => void): void {
    this.downloadListener = listener;
  }

  /**
   * ADR-0092：预览控制（browser_preview 工具入口）。
   *   - start：设备预设会**真实改浏览器视口**（测响应式是特性）；正在执行任务时
   *     切换会扰动程序坐标，工具描述已明示；帧不落盘。
   *   - stop：停投屏并清监听流。
   */
  async previewControl(options: {
    action: 'start' | 'stop';
    device?: 'desktop' | 'tablet' | 'mobile' | undefined;
    /** §browser-session：显式指定会话（缺省 = 当前 ALS 会话）。 */
    sessionKey?: string | undefined;
  }): Promise<{ text: string }> {
    const state = this.sessionState(options.sessionKey ?? currentSessionKey());
    if (options.action === 'stop') {
      state.screencastDesired = false;
      const page = state.page;
      if (page !== null) await page.stopScreencast();
      return { text: 'preview stopped' };
    }
    // §browser-session：投屏针对**指定会话**的标签页（可能需要先建）。
    if (state.page === null) {
      await this.ensureStartedFor(state);
    }
    const page = state.page;
    if (page === null) {
      throw new BrowserAgentError('CDP_DISCONNECTED', '预览启动失败：浏览器页面未就绪', {
        recoverable: true,
      });
    }
    let presetLine = 'device=current';
    if (options.device !== undefined) {
      const size = previewDeviceSize(options.device, this.config.browser.viewport);
      await page.applyViewport(size.width, size.height);
      presetLine = `device=${options.device} ${size.width}x${size.height}`;
    }
    // 后台标签页不产帧（Page.startScreencast 只对前台可见页生效）——浏览器里可能
    //   同时开着多个 tab（模型导航会留下数个），先把目标页激活，否则预览永久空白。
    await this.requireClient()
      .send('Target.activateTarget', { targetId: page.targetId })
      .catch(() => undefined);
    state.screencastDesired = true;
    await this.attachScreencast(state, page);
    return { text: `preview started (${presetLine})` };
  }

  /**
   * ADR-0092：在指定页上挂接投屏（previewControl start 与页面重建共用）。
   *
   *   §browser-session：帧回调带上**会话 id** —— desktop 侧据此把帧投到
   *   对应会话的面板（否则切会话会看到别的会话的画面）。
   */
  private async attachScreencast(state: SessionState, page: BrowserPage): Promise<void> {
    const sessionKey = state.key;
    await page.startScreencast(
      (frame) => {
        if (this.previewListener !== null) this.previewListener(frame, sessionKey);
      },
      // 2026-11-18：保持逐帧（everyNthFrame=1）——降帧会让静态页首帧长期不到。
      { everyNthFrame: 1 },
    );
  }

  async learn(options: {
    url?: string | undefined;
    dryRun?: boolean | undefined;
    maxDepth?: number | undefined;
    maxStates?: number | undefined;
    maxActions?: number | undefined;
  }): Promise<CrawlReport & { origin: string }> {
    await this.ensureStarted();
    const client = this.requireClient();
    const created = await client.send<{ targetId?: string }>('Target.createTarget', {
      url: 'about:blank',
    });
    if (created.targetId === undefined) {
      throw new BrowserAgentError('CDP_CONNECT_FAILED', '无法创建探索标签页');
    }
    const crawlPage = await this.createPage(created.targetId);
    try {
      const entryUrl = options.url ?? this.page?.currentProbe?.url ?? '';
      if (entryUrl.length === 0) {
        throw new BrowserAgentError('INVALID_URL', 'browser_learn 需要 url 或先导航到目标页');
      }
      const origin = safeOrigin(entryUrl);
      if (origin === null) {
        throw new BrowserAgentError('INVALID_URL', `入口 URL 无有效 origin：${entryUrl}`);
      }
      const { learner } = await this.memoryFor(origin);
      const crawler = new Crawler({
        page: crawlPage,
        learner,
        memory: learner.getMemory(),
        config: this.config,
        logger: this.logger,
        entryUrl,
        ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
        ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
        ...(options.maxStates === undefined ? {} : { maxStates: options.maxStates }),
        ...(options.maxActions === undefined ? {} : { maxActions: options.maxActions }),
      });
      const report = await crawler.crawl();
      // 探索是否完整必须落盘：后续 Execution 会据此提示“记忆不完整，需要局部补图”。
      const memory = learner.getMemory();
      if (memory.partial !== report.partial) {
        memory.partial = report.partial;
        await this.memoryStore.save(memory);
      }
      return { ...report, origin };
    } finally {
      await crawlPage.dispose();
      await client
        .send('Target.closeTarget', { targetId: created.targetId })
        .catch(() => undefined);
    }
  }

  async runProgram(raw: unknown): Promise<{ report: RunReport; text: string }> {
    const page = await this.getPage();
    const probe = await page.probe();
    const origin = safeOrigin(probe.url);
    if (origin === null) {
      throw new BrowserAgentError('INVALID_URL', `当前页面无有效 origin：${probe.url}`);
    }
    const { memory, learner } = await this.memoryFor(origin);
    const parsed = parseProgram(raw, { memory, maxSteps: this.config.execution.maxProgramSteps });
    // 2026-11-18：程序里的 invoke 也可能开新标签页（target=_blank）—— 执行后接管新页。
    const known = await this.pageTargetIdSet();
    const report = await this.executeProgram(page, memory, learner, parsed.program);
    await this.adoptNewPage(this.current, known);
    this.lastProbe = page.currentProbe;
    this.lastStateId = report.finalState?.stateId ?? this.lastStateId;
    return { report, text: formatRunReport(report, parsed.warnings) };
  }

  private async executeProgram(
    page: BrowserPage,
    memory: StateMachineMemory,
    learner: MemoryLearner,
    program: Program,
  ): Promise<RunReport> {
    const runner = new ProgramRunner({
      page,
      memory,
      learner,
      loopGuard: new LoopGuard(this.config.loopGuard),
      config: this.config,
      logger: this.logger,
      vault: this.vault,
    });
    const report = await runner.run(program);
    this.lastProbe = page.currentProbe;
    this.lastStateId = report.finalState?.stateId ?? this.lastStateId;
    return report;
  }

  /**
   * 任务级入口（ADR-0090 后续增量 1）：`(origin, taskKey/taskSignature) → Program`。
   * - 命中有效缓存 → 直接确定性执行（零 LLM）；
   * - 提供 program → 校验后执行，成功即缓存（第二次同任务零 LLM）；
   * - 未命中且无 program → 返回合成指引，让上层 LLM 只合成一次。
   */
  async task(options: {
    task: string;
    taskKey?: string | undefined;
    program?: unknown;
    mode?: 'auto' | 'synthesize' | undefined;
    origin?: string | undefined;
  }): Promise<{
    decision: 'cached' | 'synthesized' | 'cache-miss';
    text: string;
    report?: RunReport;
  }> {
    const key = resolveTaskCacheKey({ taskKey: options.taskKey, task: options.task });
    if (key === null) {
      throw new BrowserAgentError('PROGRAM_INVALID', 'browser_task 需要非空 task 描述');
    }

    const page = await this.getPage();
    const probe = await page.probe();
    const origin = options.origin ?? safeOrigin(probe.url);
    if (origin === null) {
      throw new BrowserAgentError('INVALID_URL', `当前页面无有效 origin：${probe.url}`);
    }
    const { memory, learner } = await this.memoryFor(origin);

    if (options.mode !== 'synthesize') {
      const entry = await this.programCache.get(origin, key);
      if (entry !== null) {
        const problems = this.programCache.validateEntry(entry, memory);
        if (problems.length === 0) {
          const report = await this.executeProgram(page, memory, learner, entry.program);
          const outcome = await this.programCache.recordResult(origin, key, {
            ok: report.ok,
            repair: isRepairClassFailure(report.error?.code),
          });
          const cacheLine =
            outcome === 'invalidated'
              ? 'cache=invalidated（连续修复失败，下次需重新合成）'
              : `cache=kept runs=${entry.runCount + (report.ok ? 1 : 0)}`;
          return {
            decision: 'cached',
            report,
            text: `decision=cached key=${key} ${cacheLine}\n${formatRunReport(report, [])}`,
          };
        }
        await this.programCache.invalidate(origin, key, problems.join('; '));
        this.logger.info('缓存程序与当前记忆不一致，转到重新合成', {
          origin,
          key,
          problems,
        });
      }
    }

    if (options.program !== undefined) {
      const parsed = parseProgram(options.program, {
        memory,
        maxSteps: this.config.execution.maxProgramSteps,
      });
      const report = await this.executeProgram(page, memory, learner, parsed.program);
      let cacheLine = 'cache=stored';
      if (report.ok) {
        // ref 是会话级锚点：含 ref 的程序跨会话回放会失效，不进缓存。
        const usesSessionRef = parsed.program.steps.some(
          (step) => 'ref' in step && step.ref !== undefined,
        );
        if (usesSessionRef) {
          cacheLine =
            'cache=not-stored（程序包含会话级 ref，无法跨会话回放；建议用 role+name 重新表达该步骤）';
        } else {
          await this.programCache.put(origin, {
            key,
            description: options.task,
            program: parsed.program,
          });
        }
      } else if (isRepairClassFailure(report.error?.code)) {
        const outcome = await this.programCache.recordResult(origin, key, {
          ok: false,
          repair: true,
        });
        cacheLine =
          outcome === 'invalidated'
            ? 'cache=invalidated（连续修复失败）'
            : 'cache=not-stored（本次失败，未新增缓存）';
      } else {
        cacheLine = 'cache=not-stored（本次失败，未新增缓存）';
      }
      return {
        decision: 'synthesized',
        report,
        text: `decision=synthesized key=${key} ${cacheLine}\n${formatRunReport(report, parsed.warnings)}`,
      };
    }

    const programs = await this.programCache.count(origin);
    const states = Object.keys(memory.states).length;
    const lines = [
      `decision=cache-miss key=${key} origin=${origin}`,
      `memory states=${states} partial=${memory.partial} programs=${programs}`,
      '缓存未命中。首次任务无需预学习，直接按当前快照合成（成功后自动缓存，同任务第二次零 LLM）：',
      '1) browser_snapshot 查看当前页面元素（role/name/ref），直接用 role+name 写步骤；执行时会被动记录状态与转移',
      '2) 需要跨页导航（ensureState）或状态断言（assertState）时：browser_memory {action:"inspect"} 查 stateId/opId 锚点；缺边时对缺失区域局部 browser_learn',
      '3) 按 browser_guide {topic:"program-schema"} 合成 Program IR，browser_plan {program} 校验警告',
      '4) 再调用 browser_task {task, taskKey?, program}',
    ];
    if (memory.partial) {
      lines.push(
        '注意：当前记忆 partial=true，部分边可能缺失；ensureState 可能返回 NO_KNOWN_PATH，需要局部补图。',
      );
    }
    return { decision: 'cache-miss', text: lines.join('\n') };
  }

  async plan(
    raw: unknown,
    options: { origin?: string | undefined } = {},
  ): Promise<{ program: Program; warnings: string[]; text: string }> {
    // 规划只做结构/记忆校验，不启动浏览器。
    const page = this.page;
    const probe = page === null ? null : await page.probe().catch(() => null);
    const origin = options.origin ?? (probe === null ? null : safeOrigin(probe.url));
    const memory = origin === null ? null : (await this.memoryFor(origin)).memory;
    const parsed = parseProgram(raw, {
      memory,
      maxSteps: this.config.execution.maxProgramSteps,
    });
    const lines = [
      `program=${parsed.program.programId} steps=${parsed.program.steps.length} origin=${parsed.program.origin}`,
      ...parsed.warnings.map((warning) => `warning: ${warning}`),
      '程序结构校验通过；执行前请确认 origin 与当前页面一致。',
    ];
    return { program: parsed.program, warnings: parsed.warnings, text: lines.join('\n') };
  }

  async memoryAction(options: {
    action: 'inspect' | 'list' | 'clear';
    origin?: string | undefined;
  }): Promise<{ text: string }> {
    if (options.action === 'list') {
      const entries = await this.memoryStore.listOrigins();
      if (entries.length === 0) return { text: 'memory: empty' };
      return {
        text: entries
          .map(
            (entry) =>
              `${entry.origin} v${entry.version} states=${entry.states} updated=${entry.updatedAt}`,
          )
          .join('\n'),
      };
    }

    const origin = options.origin ?? this.currentOrigin();
    if (origin === null) {
      throw new BrowserAgentError('INVALID_URL', '无法确定 origin，请显式传 origin');
    }
    if (options.action === 'clear') {
      const removed = await this.memoryStore.clear(origin);
      this.originMemory.delete(origin);
      this.frameStateIds.clear();
      const removedPrograms = await this.programCache.clear(origin);
      return {
        text: `cleared ${removed} memory file(s) and ${removedPrograms} cached program(s) for ${origin}`,
      };
    }

    const { memory } = await this.memoryFor(origin);
    const states = Object.values(memory.states);
    const programs = await this.programCache.count(origin);
    const lines = [
      `origin=${memory.origin} version=${memory.version} partial=${memory.partial} programs=${programs}`,
      `states=${states.length} transitions=${memory.transitions.length} updatedAt=${memory.updatedAt}`,
    ];
    for (const state of states.slice(0, 50)) {
      lines.push(`- state ${state.id} url=${state.urlPattern} ops=${state.operations.length}`);
      for (const operation of state.operations.slice(0, 30)) {
        const risk =
          operation.destructive === true
            ? ' destructive'
            : operation.sensitive === true
              ? ' sensitive'
              : '';
        lines.push(
          `    ${operation.opId} [${operation.action}] ${operation.target.role} "${operation.target.name}"${risk}`,
        );
      }
    }
    if (states.length > 50) lines.push(`... ${states.length - 50} more states`);
    return { text: lines.join('\n') };
  }

  async vaultAction(options: {
    action: 'register' | 'list' | 'delete';
    origin?: string | undefined;
    name?: string | undefined;
    envVar?: string | undefined;
  }): Promise<{ text: string; entries?: VaultListEntry[] }> {
    const vault = this.vault;
    if (options.action === 'list') {
      const entries = await vault.list();
      return {
        entries,
        text:
          entries.length === 0
            ? `vault: empty (backend=${vault.backendKind})`
            : entries
                .map((entry) => `${entry.origin} ${entry.name} (backend=${vault.backendKind})`)
                .join('\n'),
      };
    }
    if (options.origin === undefined || options.name === undefined) {
      throw new BrowserAgentError('VAULT_FAILED', 'vault 操作需要 origin 与 name');
    }
    if (options.action === 'delete') {
      await vault.delete(options.origin, options.name);
      return { text: `deleted ${options.origin} ${options.name}` };
    }
    if (options.envVar === undefined) {
      throw new BrowserAgentError(
        'VAULT_FAILED',
        'register 只接受环境变量名（envVar），不接受明文凭证参数',
      );
    }
    const entry = await vault.registerFromEnv({
      origin: options.origin,
      name: options.name,
      envVar: options.envVar,
    });
    return { text: `registered ${entry.origin} ${entry.name} (backend=${vault.backendKind})` };
  }

  async status(): Promise<string> {
    const lines = [
      `mode=${this.config.browser.mode} connected=${this.client?.connected === true} headless=${this.config.browser.headless}`,
      `endpoint=${this.endpoint?.wsUrl ?? 'none'}`,
      `frames=${this.frames.size} memoryOrigins=${(await this.memoryStore.listOrigins()).length}`,
    ];
    if (this.page !== null) {
      const origin = this.currentOrigin();
      const programs = origin === null ? 0 : await this.programCache.count(origin);
      lines.push(
        `targetId=${this.page.targetId} lastState=${this.lastStateId ?? 'unknown'} programs=${programs}`,
      );
    }
    const current = this.page?.currentProbe;
    if (current !== null && current !== undefined) {
      lines.push(`url=${current.url} title=${current.title}`);
    }
    for (const frame of this.frames.values()) {
      lines.push(`frame ${frame.targetId} ${frame.url}`);
    }
    // 2026-11-18：tabs=N —— 观测后台 tab 占用（singleTab 清理后的实际值）
    if (this.client?.connected === true) {
      try {
        const targets = await this.client.send<{ targetInfos?: Array<{ type?: string }> }>(
          'Target.getTargets',
        );
        const tabs = (targets.targetInfos ?? []).filter((t) => t.type === 'page').length;
        lines.push(`tabs=${tabs}`);
      } catch {
        // 读取失败不阻断状态输出
      }
    }
    return lines.join('\n');
  }

  async shutdown(): Promise<void> {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers.length = 0;
    // §browser-session（ADR-0095）：释放**所有**会话的页面句柄 ——
    //   只清当前会话会让其它会话拿着死句柄（后续命令 -32001）。
    for (const state of this.sessions.values()) {
      for (const page of state.framePages.values()) await page.dispose();
      state.framePages.clear();
      state.frames.clear();
      state.frameStateIds.clear();
      await state.page?.dispose();
      state.page = null;
      state.lastProbe = null;
      state.lastStateId = null;
    }
    this.sessions.clear();
    this.cdpSessionToKey.clear();
    this.cdpSessionByTarget.clear();
    this.reservedTargets.clear();
    if (this.client !== null) {
      // Attach 模式绝不能关闭用户的浏览器，只断开自己的 WebSocket。
      if (this.endpoint?.launched === true) {
        await this.client.send('Browser.close').catch(() => undefined);
      }
      await this.client.close();
      this.client = null;
    }
    if (this.endpoint !== null) {
      await terminateChrome(this.endpoint);
      this.endpoint = null;
    }
  }

  private async createPage(targetId: string): Promise<BrowserPage> {
    const client = this.requireClient();
    const sessionId = await this.ensureSession(this.current, targetId);
    const page = new BrowserPage({
      client,
      sessionId,
      targetId,
      config: this.config,
      logger: this.logger,
      urlPolicy: this.urlPolicy,
    });
    await page.initialize();
    await this.enableChildAutoAttach(sessionId);
    return page;
  }

  private async resolveTarget(
    target: TargetSpec & { opId?: string | undefined },
  ): Promise<TargetSpec> {
    if (target.opId === undefined) return target;
    const origin = this.currentOrigin();
    if (origin === null) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', '无法确定当前 origin，opId 不可解析');
    }
    const { memory } = await this.memoryFor(origin);
    const state = this.lastStateId === null ? undefined : memory.states[this.lastStateId];
    const operation =
      state?.operations.find((item) => item.opId === target.opId) ??
      Object.values(memory.states)
        .flatMap((item) => item.operations)
        .find((item) => item.opId === target.opId);
    if (operation === undefined) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', `记忆中不存在 opId ${target.opId}`, {
        recoverable: true,
      });
    }
    return {
      role: operation.target.role,
      name: operation.target.name,
      ...(operation.target.fallbackSelectors[0] === undefined
        ? {}
        : { selector: operation.target.fallbackSelectors[0] }),
    };
  }

  private async memoryFor(origin: string): Promise<OriginMemory> {
    const cached = this.originMemory.get(origin);
    if (
      cached !== undefined &&
      !isMemoryFileStale(this.memoryStore.pathFor(origin), cached.loadedMtimeMs)
    ) {
      return cached;
    }
    if (cached !== undefined) {
      // 磁盘记忆被外部移除/替换（如直接调 MemoryStore.clear）：内存缓存与磁盘不一致，
      // 必须丢弃重载，否则程序缓存校验会拿陈旧记忆误判「锚点仍在」。
      this.logger.info('memory file changed on disk outside host, reloading', { origin });
      this.originMemory.delete(origin);
    }
    const loaded = await this.memoryStore.load(origin);
    for (const warning of loaded.warnings) this.logger.warn(warning, { origin });
    const memory = loaded.memory ?? emptyMemory(origin);
    const learner = new MemoryLearner({
      memory,
      store: this.memoryStore,
      maxStates: this.config.memory.maxStates,
      logger: this.logger,
    });
    const entry: OriginMemory = {
      memory,
      learner,
      loadedMtimeMs: memoryFileMtimeMs(this.memoryStore.pathFor(origin)),
    };
    this.originMemory.set(origin, entry);
    return entry;
  }

  private async observe(
    current: ProbeResult,
    actionOpId: string | null,
    page: BrowserPage,
  ): Promise<StateSummary> {
    const urlPattern = urlPatternOf(current.url);
    const signature = semanticSignature(current, this.config.perception.maxNameLength);
    const fingerprint = fingerprintOf(current, signature);
    const origin = safeOrigin(current.url);

    // OOPIF frame 的感知写入「frame 自己 origin」的记忆（跨域 iframe 有独立站点身份），
    // 但不覆盖主页面的 lastProbe/lastStateId。
    if (page !== this.page) {
      let stateId: string | null = null;
      let ops = 0;
      let transitions = 0;
      if (origin !== null) {
        const { memory, learner } = await this.memoryFor(origin);
        const previousStateId = this.frameStateIds.get(page.targetId) ?? null;
        const validPrevious =
          previousStateId !== null && memory.states[previousStateId] !== undefined
            ? previousStateId
            : null;
        // 跨 origin 的 opId 不能在本 origin 记转移（点击属于父页面记忆），只在同 origin 命中时才记。
        const frameActionOpId =
          actionOpId !== null && findOperation(memory, actionOpId) !== null ? actionOpId : null;
        try {
          const result = await learner.observe({
            probe: current,
            urlPattern,
            fingerprint,
            signature,
            previousStateId: validPrevious,
            actionOpId: frameActionOpId,
          });
          stateId = result.state.id;
          this.frameStateIds.set(page.targetId, stateId);
        } catch (error) {
          this.logger.warn('frame observe failed', { error: errorMessage(error) });
          stateId = findState(memory, { urlPattern, fingerprint, signature })?.id ?? null;
        }
        ops = stateId === null ? 0 : (memory.states[stateId]?.operations.length ?? 0);
        transitions = memory.transitions.length;
      }
      return { stateId, fingerprint, urlPattern, ops, transitions };
    }

    let stateId: string | null = null;
    if (origin !== null) {
      const { memory, learner } = await this.memoryFor(origin);
      const previousStateId =
        this.lastStateId !== null && memory.states[this.lastStateId] !== undefined
          ? this.lastStateId
          : null;
      try {
        const result = await learner.observe({
          probe: current,
          urlPattern,
          fingerprint,
          signature,
          previousStateId,
          actionOpId,
        });
        stateId = result.state.id;
      } catch (error) {
        this.logger.warn('observe failed', { error: errorMessage(error) });
        const matched = findState(memory, { urlPattern, fingerprint, signature });
        stateId = matched?.id ?? null;
      }
    }
    this.lastProbe = current;
    this.lastStateId = stateId;
    const memory = origin === null ? null : (this.originMemory.get(origin)?.memory ?? null);
    return {
      stateId,
      fingerprint,
      urlPattern,
      ops:
        stateId === null || memory === null ? 0 : (memory.states[stateId]?.operations.length ?? 0),
      transitions: memory?.transitions.length ?? 0,
    };
  }

  /** 把本次点击/输入的目标映射回记忆里的 opId，让被动学习能记录状态转移。 */
  private findOpIdForTarget(target: TargetSpec): string | null {
    if (this.lastStateId === null) return null;
    const origin = this.currentOrigin();
    if (origin === null) return null;
    const state = this.originMemory.get(origin)?.memory.states[this.lastStateId];
    if (state === undefined) return null;
    const role = target.role?.toLowerCase();
    const name = target.name;
    const match = state.operations.find(
      (operation) =>
        (role === undefined || operation.target.role.toLowerCase() === role) &&
        (name === undefined || operation.target.name === name),
    );
    return match?.opId ?? null;
  }

  private matchesState(probe: ProbeResult, targetState: string): boolean {
    const origin = safeOrigin(probe.url);
    if (origin === null) return false;
    const memory = this.originMemory.get(origin)?.memory;
    if (memory === undefined) return false;
    const urlPattern = urlPatternOf(probe.url);
    const signature = semanticSignature(probe, this.config.perception.maxNameLength);
    const fingerprint = fingerprintOf(probe, signature);
    return findState(memory, { urlPattern, fingerprint, signature })?.id === targetState;
  }

  private currentOrigin(): string | null {
    const probe = this.page?.currentProbe;
    if (probe === null || probe === undefined) return null;
    return safeOrigin(probe.url);
  }

  private snapshotOutput(
    url: string,
    text: string,
    state: StateSummary,
    settle: SettleResult | null,
  ): SnapshotOutput {
    const header = [
      `URL ${url}`,
      `STATE ${state.stateId ?? 'unlearned'} fp=${state.fingerprint} pattern=${state.urlPattern} ops=${state.ops} transitions=${state.transitions}`,
      ...(settle === null
        ? []
        : [`SETTLE settled=${settle.settled ? 'yes' : 'max-wait'} elapsed=${settle.elapsed}ms`]),
    ].join('\n');
    return {
      text: `${header}\n${text}`,
      state,
      url,
      title: this.page?.currentProbe?.title ?? '',
      settle,
    };
  }
}

function safeOrigin(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

function memoryFileMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 记忆文件是否被 host 之外移除/回滚（如直接调 MemoryStore.clear）。
 * mtime 前进不视为外部改动——learner 每次 observe 都会保存，正常写入必然前进。
 */
function isMemoryFileStale(path: string, loadedMtimeMs: number): boolean {
  try {
    if (!existsSync(path)) return true;
    return statSync(path).mtimeMs < loadedMtimeMs;
  } catch {
    return true;
  }
}

function formatRunReport(report: RunReport, warnings: string[]): string {
  const lines = [
    `program=${report.programId} ok=${report.ok} steps=${report.steps.length}`,
    ...report.steps.map(
      (step) =>
        `- step ${step.index} ${step.op} ${step.ok ? 'ok' : 'FAILED'} state=${step.stateId ?? 'unknown'}${step.summary === undefined ? '' : ` ${step.summary}`}${step.error === undefined ? '' : ` ${step.error.code}: ${step.error.message}`}`,
    ),
  ];
  if (report.error !== undefined) {
    lines.push(`ERROR ${report.error.code}: ${report.error.message}`);
    if (report.error.suggestion !== undefined) lines.push(`SUGGESTION ${report.error.suggestion}`);
  }
  for (const warning of [...warnings, ...report.warnings]) lines.push(`warning: ${warning}`);
  return lines.join('\n');
}

function createDefaultLogger(config: BrowserAgentConfig, redactor: Redactor): Logger {
  return createLogger({ level: config.logging.level, redactor });
}
