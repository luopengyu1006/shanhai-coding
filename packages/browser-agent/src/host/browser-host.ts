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
import { BrowserAgentError, errorMessage } from '../util/errors.ts';
import { urlPatternOf } from '../util/hash.ts';
import { createLogger, type Logger } from '../util/logger.ts';
import { Redactor } from '../util/redact.ts';
import { Vault, type VaultListEntry } from '../vault/vault.ts';

interface OriginMemory {
  memory: StateMachineMemory;
  learner: MemoryLearner;
  /** 载入时记忆文件的 mtime；文件被外部删除/回滚时用于丢弃缓存。 */
  loadedMtimeMs: number;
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
export class BrowserHost {
  readonly config: BrowserAgentConfig;
  readonly logger: Logger;
  readonly redactor: Redactor;
  private readonly memoryStore: MemoryStore;
  private readonly programCache: ProgramCacheStore;
  private readonly uploadPolicy: UploadPolicy;
  private readonly urlPolicy: UrlPolicy;
  private readonly originMemory = new Map<string, OriginMemory>();
  private readonly frames = new Map<string, FrameInfo>();
  private readonly framePages = new Map<string, BrowserPage>();
  /** OOPIF frame 上一次已知状态（按 targetId），用于在同一 frame 内记录转移。 */
  private readonly frameStateIds = new Map<string, string | null>();
  private readonly unsubscribers: Array<() => void> = [];
  private client: CdpClient | null = null;
  private endpoint: ChromeEndpoint | null = null;
  private page: BrowserPage | null = null;
  private vaultInstance: Vault | null = null;
  private starting: Promise<void> | null = null;
  private lastStateId: string | null = null;
  private lastProbe: ProbeResult | null = null;
  /** ADR-0091：每任务键的失败自截图计数（成本闸门，配置上限后不再附图）。 */
  private readonly failureShotCounts = new Map<string, number>();
  /** ADR-0092：投屏帧监听器（MCP server 挂接 → 自定义 notification 推给 desktop）。 */
  private previewListener: ((frame: ScreencastFrame) => void) | null = null;
  /** ADR-0092：下载事件监听器（同上转发）。 */
  private downloadListener: ((ev: DownloadEventPayload) => void) | null = null;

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

  async ensureStarted(): Promise<void> {
    if (this.page !== null && this.client?.connected === true) return;
    if (this.starting !== null) {
      await this.starting;
      return;
    }
    this.starting = this.startBrowser();
    try {
      await this.starting;
    } finally {
      this.starting = null;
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
      client.onClose(() => {
        this.logger.warn('browser host connection closed');
        this.page = null;
      }),
    );

    await client.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });

    const pageTarget = await this.findOrCreatePageTarget();
    await this.ensureMainPage(pageTarget);
    this.logger.info('browser host started', {
      mode: this.config.browser.mode,
      port: this.endpoint.port,
      targetId: this.page?.targetId,
    });
  }

  private async findOrCreatePageTarget(): Promise<string> {
    const client = this.requireClient();
    const targets = await client.send<{
      targetInfos?: Array<{ targetId?: string; type?: string; url?: string }>;
    }>('Target.getTargets');
    const infos = targets.targetInfos ?? [];
    const existing = infos.find(
      (info) =>
        info.type === 'page' && info.targetId !== undefined && !info.url?.startsWith('devtools://'),
    );
    if (existing?.targetId !== undefined) return existing.targetId;
    const created = await client.send<{ targetId?: string }>('Target.createTarget', {
      url: 'about:blank',
    });
    if (created.targetId === undefined) {
      throw new BrowserAgentError('CDP_CONNECT_FAILED', '无法创建浏览器标签页');
    }
    return created.targetId;
  }

  private async ensureMainPage(targetId: string): Promise<void> {
    if (this.page !== null && this.page.targetId === targetId) return;
    const client = this.requireClient();
    const sessionId = await this.ensureSession(targetId);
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
    this.page = page;
    this.lastProbe = null;
    this.lastStateId = null;
    // ADR-0092：主 page 的下载事件转发给 host 监听器（page 换目标后重新挂接）。
    page.onDownloadEvent((ev) => {
      if (this.downloadListener !== null) this.downloadListener(ev);
    });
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

  private async ensureSession(targetId: string): Promise<string> {
    const existing = [...this.frames.values()].find((frame) => frame.targetId === targetId);
    if (existing !== undefined) return existing.sessionId;
    const main = this.page;
    if (main !== null && main.targetId === targetId) return main.sessionId;
    const client = this.requireClient();
    const attached = await client.send<{ sessionId?: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    if (attached.sessionId === undefined) {
      throw new BrowserAgentError('CDP_CONNECT_FAILED', `无法 attach 到 target ${targetId}`);
    }
    return attached.sessionId;
  }

  private handleAttached(event: CdpEvent): void {
    const sessionId =
      typeof event.params['sessionId'] === 'string' ? event.params['sessionId'] : undefined;
    const targetInfo = event.params['targetInfo'] as
      | { targetId?: string; type?: string; url?: string; title?: string }
      | undefined;
    if (sessionId === undefined || targetInfo?.targetId === undefined) return;
    if (targetInfo.type !== 'iframe') return;
    this.frames.set(targetInfo.targetId, {
      targetId: targetInfo.targetId,
      url: targetInfo.url ?? '',
      title: targetInfo.title ?? '',
      sessionId,
    });
    this.logger.debug('oopif attached', { targetId: targetInfo.targetId, url: targetInfo.url });
  }

  private handleDetached(event: CdpEvent): void {
    const targetId =
      typeof event.params['targetId'] === 'string' ? event.params['targetId'] : undefined;
    if (targetId === undefined) return;
    this.frames.delete(targetId);
    this.frameStateIds.delete(targetId);
    void this.framePages.get(targetId)?.dispose();
    this.framePages.delete(targetId);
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
    if (frameId === undefined) return this.requirePage();
    const cached = this.framePages.get(frameId);
    if (cached !== undefined) return cached;
    const info = this.frames.get(frameId);
    if (info === undefined) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', `未知 frameId：${frameId}`, {
        recoverable: true,
        details: { knownFrames: [...this.frames.keys()] },
      });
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
    this.framePages.set(frameId, page);
    return page;
  }

  listFrames(): FrameInfo[] {
    return [...this.frames.values()];
  }

  async navigate(url: string): Promise<SnapshotOutput> {
    const page = await this.getPage();
    const result = await page.navigate(url);
    const probe = await page.probe();
    const summary = await this.observe(probe, null, page);
    return this.snapshotOutput(result.url, result.snapshot.text, summary, result.settle);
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
    return this.snapshotOutput(probe.url, formatted.text, summary, null);
  }

  async click(
    target: TargetSpec & { opId?: string | undefined; frameId?: string | undefined },
  ): Promise<ActionOutput> {
    const page = await this.getPage(target.frameId);
    const resolvedTarget = await this.resolveTarget(target);
    const actionOpId = target.opId ?? this.findOpIdForTarget(resolvedTarget);
    const result = await page.click(resolvedTarget);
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
    const page = await this.getPage(target.frameId);
    const resolvedTarget = await this.resolveTarget(target);
    const actionOpId = target.opId ?? this.findOpIdForTarget(resolvedTarget);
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
    const page = await this.getPage(target.frameId);
    const resolvedTarget = await this.resolveTarget(target);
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
    if (options.ms !== undefined && options.state === undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.ms));
    } else if (options.state !== undefined) {
      const timeoutMs = options.timeoutMs ?? 5_000;
      const state = options.state;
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

  /** 投屏帧监听（MCP server 挂接后经自定义 notification 推给 desktop 面板）。 */
  onPreviewFrame(listener: (frame: ScreencastFrame) => void): void {
    this.previewListener = listener;
  }

  /** 下载事件监听（Page.downloadWillBegin / Progress 归并）。 */
  onDownloadEvent(listener: (ev: DownloadEventPayload) => void): void {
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
  }): Promise<{ text: string }> {
    if (options.action === 'stop') {
      const page = this.page;
      if (page !== null) await page.stopScreencast();
      return { text: 'preview stopped' };
    }
    const page = await this.getPage();
    let presetLine = 'device=current';
    if (options.device !== undefined) {
      const size = previewDeviceSize(options.device, this.config.browser.viewport);
      await page.applyViewport(size.width, size.height);
      presetLine = `device=${options.device} ${size.width}x${size.height}`;
    }
    await page.startScreencast(
      (frame) => {
        if (this.previewListener !== null) this.previewListener(frame);
      },
      { everyNthFrame: 1 },
    );
    return { text: `preview started (${presetLine})` };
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
    const report = await this.executeProgram(page, memory, learner, parsed.program);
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
    return lines.join('\n');
  }

  async shutdown(): Promise<void> {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers.length = 0;
    for (const page of this.framePages.values()) await page.dispose();
    this.framePages.clear();
    await this.page?.dispose();
    this.page = null;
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
    this.frames.clear();
  }

  private async createPage(targetId: string): Promise<BrowserPage> {
    const client = this.requireClient();
    const sessionId = await this.ensureSession(targetId);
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
