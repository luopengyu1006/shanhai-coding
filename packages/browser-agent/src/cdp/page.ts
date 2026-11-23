import type { BrowserAgentConfig, ClickStrategy } from '../config.ts';
import { fingerprintOf, semanticSignature } from '../perception/fingerprint.ts';
import {
  type DiffResult,
  type FormattedSnapshot,
  formatDiff,
  formatSnapshot,
} from '../perception/format.ts';
import { PROBE_RUNTIME_SOURCE, PROBE_RUNTIME_VERSION } from '../perception/runtime-source.ts';
import type { ProbeNode, ProbeResult, SettleResult } from '../perception/types.ts';
import type { UrlPolicy } from '../security/url-policy.ts';
import { BrowserAgentError, errorMessage, isBrowserAgentError } from '../util/errors.ts';
import { normalizeWhitespace, urlPatternOf } from '../util/hash.ts';
import type { Logger } from '../util/logger.ts';
import type { CdpClient, CdpEvent } from './client.ts';

interface RuntimeEvaluateResult {
  result?: {
    value?: unknown;
    objectId?: string;
    subtype?: string;
    description?: string;
  };
  exceptionDetails?: {
    text?: string;
    exception?: { description?: string };
  };
}

interface NavigationResult {
  frameId?: string;
  loaderId?: string;
  errorText?: string;
}

export interface TargetSpec {
  ref?: string | undefined;
  role?: string | undefined;
  name?: string | undefined;
  selector?: string | undefined;
}

export type ClickAttempt = 'coordinate' | 'dom' | 'keyboard';

/** 点击 fallback 链顺序（ADR-0090 后续增量 3）：主策略失败后依次降级。 */
export function clickFallbackOrder(strategy: ClickStrategy): ClickAttempt[] {
  return strategy === 'dom-first'
    ? ['dom', 'coordinate', 'keyboard']
    : ['coordinate', 'dom', 'keyboard'];
}

/** 键盘 fallback 的按键：复选框/开关类用空格，其余用 Enter。 */
export function keyboardFallbackKey(role: string): string {
  const normalized = role.toLowerCase();
  return normalized === 'checkbox' || normalized === 'switch' || normalized === 'radio'
    ? 'Space'
    : 'Enter';
}

/** DOM click 失败的固定文案（用于区分「策略失败」与「目标不可操作」）。 */
const DOM_CLICK_FAILED = 'DOM click 失败';

/**
 * 2026-11-21（outside-viewport 高频报错复盘）：这些 reason 不应该直接判死。
 *   - covered：命中栈顶是遮罩/浮层，但 DOM click / 键盘事件仍能命中真实目标；
 *   - pointer-events-none：鼠标点不到，但程序化事件照样派发；
 *   - outside-viewport：滚动进视口后可点。
 *   disabled / not-rendered 则是真的点了没用，仍硬失败。
 */
export function isDomFallbackReason(reason: string | null): boolean {
  return reason === 'covered' || reason === 'pointer-events-none' || reason === 'outside-viewport';
}

/**
 * 2026-11-21：不可操作错误信息里带上「下一步怎么做」，
 *   避免模型拿到一个纯否定结论后反复用同样的参数重试。
 */
export function notActionableMessage(node: ProbeNode, verb: string): string {
  const base = `${node.role} "${node.name}" 不可${verb}：${node.reason ?? 'unknown'}${
    node.coveredBy === null ? '' : `（被 ${node.coveredBy} 覆盖）`
  }`;
  switch (node.reason) {
    case 'outside-viewport':
      return `${base}；目标在视口外，已尝试自动滚动仍不可见，请改用 browser_scroll 或 browser_navigate 直接进入对应页面`;
    case 'covered':
      return `${base}；请先关闭遮挡它的浮层/弹窗，或改点它内部可见的子元素`;
    case 'pointer-events-none':
      return `${base}；该元素被设置为不接收指针事件，请改点其内部可交互子元素`;
    case 'disabled':
      return `${base}；该控件当前禁用，需先完成前置操作`;
    case 'not-rendered':
      return `${base}；该元素当前未渲染（可能已隐藏），请重新 browser_snapshot 确认`;
    default:
      return base;
  }
}

export interface BrowserPageOptions {
  client: CdpClient;
  sessionId: string;
  targetId: string;
  config: BrowserAgentConfig;
  logger: Logger;
  urlPolicy: UrlPolicy;
}

/** ADR-0092：投屏帧（base64 jpeg，不落盘）。 */
export interface ScreencastFrame {
  data: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  timestamp: number;
}

/** 目标解析类错误（可以尝试 selector 兜底）：ref 失效 / role+name 没匹配。 */
function isTargetResolveError(error: unknown): boolean {
  return isBrowserAgentError(error) && error.code === 'TARGET_NOT_FOUND';
}

/**
 * 2026-11-18（bilibili 实测）：导航提交后等 readyState 的上限。
 *   坏标签会出现「URL 已提交、readyState 永远 loading、文档零元素」的状态，
 *   此时等满 navigationTimeoutMs（30s）只是白白拖死一次工具调用；
 *   真正判定卡死看的是探针节点数，不是这里等多久。
 */
const READY_WAIT_CEILING_MS = 12_000;

/** 页面文档级诊断（导航卡死时用来区分「还在加载」和「已渲染但无元素」）。 */
export interface PageDiagnostics {
  readyState: string;
  elementCount: number;
  viewport: { width: number; height: number };
  title: string;
}

/** ADR-0092：下载事件（Page.downloadWillBegin / downloadProgress 归并）。 */
export interface DownloadEventPayload {
  state: 'begin' | 'completed' | 'canceled' | 'interrupted';
  guid?: string;
  filename?: string;
  url?: string;
  totalBytes?: number;
}

const KEY_MAP: Record<string, { key: string; code: number; codeName: string }> = {
  Enter: { key: 'Enter', code: 13, codeName: 'Enter' },
  Tab: { key: 'Tab', code: 9, codeName: 'Tab' },
  Escape: { key: 'Escape', code: 27, codeName: 'Escape' },
  Backspace: { key: 'Backspace', code: 8, codeName: 'Backspace' },
  Delete: { key: 'Delete', code: 46, codeName: 'Delete' },
  Space: { key: ' ', code: 32, codeName: 'Space' },
  ArrowUp: { key: 'ArrowUp', code: 38, codeName: 'ArrowUp' },
  ArrowDown: { key: 'ArrowDown', code: 40, codeName: 'ArrowDown' },
  ArrowLeft: { key: 'ArrowLeft', code: 37, codeName: 'ArrowLeft' },
  ArrowRight: { key: 'ArrowRight', code: 39, codeName: 'ArrowRight' },
  Home: { key: 'Home', code: 36, codeName: 'Home' },
  End: { key: 'End', code: 35, codeName: 'End' },
  PageUp: { key: 'PageUp', code: 33, codeName: 'PageUp' },
  PageDown: { key: 'PageDown', code: 34, codeName: 'PageDown' },
};

/**
 * 一个 CDP target 上的页面会话（主 frame 或 OOPIF frame）。
 * 所有动作都走 raw CDP；执行期不调用 LLM。
 */
export class BrowserPage {
  readonly client: CdpClient;
  readonly sessionId: string;
  readonly targetId: string;
  private readonly config: BrowserAgentConfig;
  private readonly logger: Logger;
  private readonly urlPolicy: UrlPolicy;
  private refs = new Map<string, ProbeNode>();
  private lastProbe: ProbeResult | null = null;
  private initialized = false;
  private blockedUrl: string | null = null;
  private lastDialog: string | null = null;
  /**
   * 主 frame 导航计数。2026-11-18（bilibili 实测）：点击/回车触发的跳转会让
   *   settle 落在「旧文档已销毁、新文档还没解析」的窗口里，probe 返回 0 节点，
   *   模型看到的结果只有「△ -1 removed」→ 误判点击失败 → 反复重试。
   *   用计数判断「这一动作引发了导航」，然后等新文档就绪再探针。
   */
  private navigationSeq = 0;
  private readonly unsubscribers: Array<() => void> = [];
  // ADR-0092：投屏订阅退订函数（start/stopScreencast 管理）；下载事件监听器。
  private screencastUnsub: (() => void) | null = null;
  // ADR-0092：CDP 侧投屏是否在跑 + 上次 start 的钳制尺寸（幂等 start 的依据：
  //   同尺寸只换监听器；尺寸变了才 stop+start —— 重复 startScreencast 会被
  //   Chrome 以 -32000 "Screencast is already active" 拒绝）。
  private screencastActive = false;
  private screencastSize: { width: number; height: number } | null = null;
  private downloadListener: ((ev: DownloadEventPayload) => void) | null = null;
  // ADR-0092：当前视口（设备预设切换后更新；截图钳制读这里而不是 config 快照）。
  private currentViewport: { width: number; height: number };

  constructor(options: BrowserPageOptions) {
    this.client = options.client;
    this.sessionId = options.sessionId;
    this.targetId = options.targetId;
    this.config = options.config;
    this.logger = options.logger.child('page');
    this.urlPolicy = options.urlPolicy;
    this.currentViewport = {
      width: options.config.browser.viewport.width,
      height: options.config.browser.viewport.height,
    };
  }

  get currentProbe(): ProbeResult | null {
    return this.lastProbe;
  }

  get currentRefs(): Map<string, ProbeNode> {
    return this.refs;
  }

  get blocked(): string | null {
    return this.blockedUrl;
  }

  get lastDialogMessage(): string | null {
    return this.lastDialog;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    try {
      await this.send('DOM.enable');
    } catch (error) {
      this.logger.debug('DOM.enable failed', { error: errorMessage(error) });
    }
    try {
      await this.send('Emulation.setDeviceMetricsOverride', {
        width: this.currentViewport.width,
        height: this.currentViewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    } catch (error) {
      this.logger.debug('setDeviceMetricsOverride failed', { error: errorMessage(error) });
    }
    try {
      await this.send('Page.setDownloadBehavior', {
        behavior: this.config.security.allowDownloads ? 'allow' : 'deny',
        ...(this.config.security.allowDownloads ? { downloadPath: this.config.memory.dir } : {}),
      });
    } catch (error) {
      this.logger.debug('setDownloadBehavior failed', { error: errorMessage(error) });
    }

    // ADR-0092 下载回流：Page.downloadWillBegin / downloadProgress（completed/canceled/interrupted）
    //   归并上报给 host 监听器；begin/inProgress 不上报（帧率无意义）。
    this.unsubscribers.push(
      this.client.onMethod('Page.downloadWillBegin', (event) => {
        if (!this.isOurs(event)) return;
        const p = event.params as { guid?: string; suggestedFilename?: string; url?: string };
        if (this.downloadListener === null) return;
        this.downloadListener({
          state: 'begin',
          ...(typeof p.guid === 'string' ? { guid: p.guid } : {}),
          ...(typeof p.suggestedFilename === 'string' ? { filename: p.suggestedFilename } : {}),
          ...(typeof p.url === 'string' ? { url: p.url } : {}),
        });
      }),
    );
    this.unsubscribers.push(
      this.client.onMethod('Page.downloadProgress', (event) => {
        if (!this.isOurs(event)) return;
        const p = event.params as { guid?: string; state?: string; totalBytes?: number };
        if (
          this.downloadListener === null ||
          (p.state !== 'completed' && p.state !== 'canceled' && p.state !== 'interrupted')
        ) {
          return;
        }
        this.downloadListener({
          state: p.state,
          ...(typeof p.guid === 'string' ? { guid: p.guid } : {}),
          ...(typeof p.totalBytes === 'number' ? { totalBytes: p.totalBytes } : {}),
        });
      }),
    );

    this.unsubscribers.push(
      this.client.onMethod('Page.javascriptDialogOpening', (event) => {
        if (!this.isOurs(event)) return;
        void this.handleDialog(event);
      }),
    );
    this.unsubscribers.push(
      this.client.onMethod('Page.frameNavigated', (event) => {
        if (!this.isOurs(event)) return;
        const frame = event.params['frame'] as
          | { url?: unknown; parentId?: unknown; id?: unknown }
          | undefined;
        if (frame === undefined || typeof frame.url !== 'string') return;
        // about:blank / chrome-error 是浏览器内部页面（初始页、被中止的加载），不做业务 URL 校验。
        if (
          frame.url.length === 0 ||
          frame.url === 'about:blank' ||
          frame.url.startsWith('chrome-error://')
        ) {
          return;
        }
        // 主 frame 提交了真实文档 → 记一次导航，供动作后的「等新文档就绪」判断。
        if (frame.parentId === undefined) this.navigationSeq += 1;
        const check = this.urlPolicy.check(frame.url);
        if (!check.allowed) {
          const isMainFrame = frame.parentId === undefined;
          this.logger.warn('blocked frame navigation', {
            url: frame.url,
            reason: check.reason,
            mainFrame: isMainFrame,
          });
          // 只有主 frame 违规才阻断整个加载；子 frame 违规只记录——
          // Page.stopLoading 是整页级的，会把主 frame 正在进行的加载一起杀掉。
          if (isMainFrame) {
            this.blockedUrl = frame.url;
            void this.send('Page.stopLoading').catch(() => undefined);
          }
        }
      }),
    );

    await this.send('Page.addScriptToEvaluateOnNewDocument', {
      source: PROBE_RUNTIME_SOURCE,
    });
    await this.ensureRuntime();
    this.initialized = true;
  }

  async evaluate<T = unknown>(
    expression: string,
    options: { awaitPromise?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const response = await this.send<RuntimeEvaluateResult>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? false,
        userGesture: true,
      },
      options.timeoutMs,
    );
    if (response.exceptionDetails !== undefined) {
      const message =
        response.exceptionDetails.exception?.description ??
        response.exceptionDetails.text ??
        '页面脚本执行异常';
      throw new BrowserAgentError('CDP_ERROR', `页面脚本执行异常：${message}`, {
        details: { expression: expression.slice(0, 200) },
      });
    }
    return response.result?.value as T;
  }

  async ensureRuntime(): Promise<void> {
    const check = `Boolean(window.__codelRuntime && window.__codelRuntime.version === ${PROBE_RUNTIME_VERSION})`;
    const ready = await this.evaluate<boolean>(check).catch(() => false);
    if (ready) return;
    // 注入源码返回 runtime 对象；returnByValue 无法序列化函数，追加 void 0 让表达式结果为 undefined。
    await this.evaluate(`${PROBE_RUNTIME_SOURCE}\nvoid 0;`).catch((error: unknown) => {
      this.logger.debug('runtime inject failed', { error: errorMessage(error) });
    });
    const retry = await this.evaluate<boolean>(check).catch(() => false);
    if (!retry) {
      throw new BrowserAgentError(
        'TARGET_NOT_FOUND',
        '页面感知运行时不可用（可能仍在导航中，或页面禁止脚本执行）',
        { recoverable: true },
      );
    }
  }

  async navigate(
    rawUrl: string,
    timeoutMs = this.config.execution.navigationTimeoutMs,
  ): Promise<{
    url: string;
    settle: SettleResult | null;
    snapshot: FormattedSnapshot;
    /** readyState 在期限内进入 interactive/complete。false ≠ 失败，见 diagnostics。 */
    ready: boolean;
    diagnostics: PageDiagnostics | null;
  }> {
    const url = this.urlPolicy.assertNavigable(rawUrl);
    this.blockedUrl = null;
    await this.send('Page.bringToFront');
    const response = await this.send<NavigationResult>(
      'Page.navigate',
      { url: url.href },
      timeoutMs,
    );
    if (response.errorText !== undefined && response.errorText.length > 0) {
      throw new BrowserAgentError('NAVIGATION_FAILED', `导航失败：${response.errorText}`, {
        details: { url: url.href },
      });
    }

    const ceiling = Math.min(timeoutMs, READY_WAIT_CEILING_MS);
    let ready = await this.waitForReady(ceiling);
    let diagnostics: PageDiagnostics | null = null;
    if (!ready) {
      diagnostics = await this.readDiagnostics();
      const hasContent = (diagnostics?.elementCount ?? 0) > 0;
      // 有内容说明只是慢站点（大页面/慢子资源），保持原来的长等待；
      // 零元素才是「提交了但没下来 / 标签已坏」，提前收工交给上层重建。
      if (hasContent && ceiling < timeoutMs) {
        ready = await this.waitForReady(timeoutMs - ceiling);
      }
    }
    await this.ensureRuntime();
    const settle = ready ? await this.settle() : null;
    const probe = await this.probe();
    const snapshot = formatSnapshot(probe, {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    this.applyProbe(probe, snapshot.refs);
    if (this.blockedUrl !== null) {
      throw new BrowserAgentError('URL_BLOCKED', `导航被安全策略阻断：${this.blockedUrl}`);
    }
    return { url: probe.url, settle, snapshot, ready, diagnostics };
  }

  /**
   * 卡死诊断：文档是否真的还在解析（elementCount=0 → 响应体没下来/标签已坏）。
   * 只读，不抛错；读不到就返回 null。
   */
  async readDiagnostics(): Promise<PageDiagnostics | null> {
    try {
      const value = await this.evaluate<PageDiagnostics>(
        `({
          readyState: document.readyState,
          elementCount: document.querySelectorAll('*').length,
          viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 },
          title: document.title || '',
        })`,
        { timeoutMs: 5_000 },
      );
      return value ?? null;
    } catch {
      return null;
    }
  }

  /** 中止当前导航（卡死时先断开在途请求，再决定是否重建标签）。 */
  async stopLoading(): Promise<void> {
    await this.send('Page.stopLoading').catch(() => undefined);
  }

  /**
   * 动作若引发了主 frame 导航，等新文档就绪再继续 —— 否则 probe 会落进
   *   「旧文档已销毁 / 新文档未解析」的窗口，返回 0 节点，让模型误判失败。
   */
  private async settleAfterAction(navBefore: number): Promise<void> {
    if (this.navigationSeq === navBefore) return;
    const ceiling = Math.min(this.config.execution.navigationTimeoutMs, READY_WAIT_CEILING_MS);
    const ready = await this.waitForReady(ceiling);
    if (!ready) {
      const diag = await this.readDiagnostics();
      // 有内容就继续（慢站点）；零元素说明还在下载，交给上层诊断。
      this.logger.warn('action navigation not ready', {
        readyState: diag?.readyState ?? 'unknown',
        elements: diag?.elementCount ?? -1,
      });
    }
    await this.ensureRuntime().catch(() => undefined);
  }

  async probe(): Promise<ProbeResult> {
    await this.ensureRuntime();
    const probe = await this.evaluate<ProbeResult>('window.__codelRuntime.probe()', {
      timeoutMs: this.config.execution.actionTimeoutMs,
    });
    if (probe === null || typeof probe !== 'object' || !Array.isArray(probe.nodes)) {
      throw new BrowserAgentError('CDP_ERROR', '页面探针返回结构非法');
    }
    // 最新感知始终是 role+name 定位与后续动作的事实来源；refs 仍由快照/增量单独维护。
    this.lastProbe = probe;
    return probe;
  }

  async snapshot(previous: ProbeResult | null = this.lastProbe): Promise<{
    probe: ProbeResult;
    result: DiffResult | FormattedSnapshot;
  }> {
    const settle = await this.settle();
    const probe = await this.probe();
    const options = {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    };
    if (previous === null) {
      const snapshot = formatSnapshot(probe, options);
      this.applyProbe(probe, snapshot.refs);
      return { probe, result: snapshot };
    }
    const result = formatDiff(previous?.nodes ?? null, probe, settle, options);
    this.applyProbe(probe, result.refs);
    return { probe, result };
  }

  fingerprint(probe: ProbeResult): { fingerprint: string; signature: string[] } {
    const signature = semanticSignature(probe, this.config.perception.maxNameLength);
    return { fingerprint: fingerprintOf(probe, signature), signature };
  }

  urlPattern(probe: ProbeResult): string {
    return urlPatternOf(probe.url);
  }

  async settle(): Promise<SettleResult> {
    const result = await this.evaluate<SettleResult>(
      `window.__codelRuntime.waitSettled(${JSON.stringify({
        quietMs: this.config.perception.quietMs,
        maxWaitMs: this.config.perception.maxWaitMs,
        maxActiveAnimations: this.config.perception.maxActiveAnimations,
      })})`,
      {
        awaitPromise: true,
        timeoutMs: this.config.perception.maxWaitMs + 5_000,
      },
    );
    return result;
  }

  resolveNode(target: TargetSpec): ProbeNode {
    if (target.ref !== undefined) {
      const node = this.refs.get(target.ref);
      if (node === undefined) {
        throw new BrowserAgentError('TARGET_NOT_FOUND', `ref ${target.ref} 不在最近一次快照中`, {
          recoverable: true,
          details: { ref: target.ref },
        });
      }
      return node;
    }

    if (target.role === undefined || target.name === undefined) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', '必须提供 ref 或 role+name');
    }
    const role = target.role.toLowerCase();
    const name = normalizeWhitespace(target.name).toLowerCase();
    const probe = this.lastProbe;
    if (probe === null) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', '尚无页面快照，请先调用 browser_snapshot');
    }

    let matches = probe.nodes.filter(
      (node) =>
        node.kind === 'interactive' &&
        node.role.toLowerCase() === role &&
        normalizeWhitespace(node.name).toLowerCase() === name,
    );
    if (matches.length === 0) {
      matches = probe.nodes.filter(
        (node) =>
          node.kind === 'interactive' &&
          node.role.toLowerCase() === role &&
          normalizeWhitespace(node.name).toLowerCase().includes(name),
      );
    }
    if (matches.length > 1 && target.selector !== undefined) {
      const selector = target.selector;
      const narrowed = matches.filter((node) => node.path.includes(selector));
      if (narrowed.length > 0) matches = narrowed;
    }
    if (matches.length === 1) {
      const node = matches[0];
      if (node === undefined) throw new BrowserAgentError('TARGET_NOT_FOUND', '目标解析失败');
      return node;
    }
    if (matches.length === 0) {
      // 2026-11-18（bilibili 实测）：标题类节点（heading/region）不是 interactive，
      //   旧实现直接报「未找到」——模型无法得知「其实存在，只是该点旁边的链接」。
      //   这里放宽到任意 kind：命中后由 click() 抛出带 clickableVia 的 NOT_ACTIONABLE。
      const nonInteractive = probe.nodes.filter(
        (node) =>
          node.role.toLowerCase() === role && normalizeWhitespace(node.name).toLowerCase() === name,
      );
      if (nonInteractive.length === 1) {
        const only = nonInteractive[0];
        if (only !== undefined) return only;
      }
      throw new BrowserAgentError('TARGET_NOT_FOUND', `未找到 ${target.role} "${target.name}"`, {
        recoverable: true,
        details: { role: target.role, name: target.name },
      });
    }
    throw new BrowserAgentError(
      'AMBIGUOUS_TARGET',
      `找到 ${matches.length} 个 ${target.role} "${target.name}"，请提供更精确的 selector 或用 ref`,
      {
        recoverable: true,
        details: { role: target.role, name: target.name, count: matches.length },
      },
    );
  }

  /**
   * 2026-11-18（bilibili 实测）：CSS selector 兜底定位。
   *   场景：元素不在感知树里（closed shadow DOM 宿主之外、被 maxNodes 裁掉、
   *   或站点用自定义组件），模型只能给 selector。命中后构造一个合成节点并走
   *   坐标点击；命中不了返回 null，由调用方抛原始错误。
   */
  private async resolveBySelector(selector: string): Promise<ProbeNode | null> {
    const trimmed = selector.trim();
    if (trimmed.length === 0) return null;
    let info: {
      found?: boolean;
      tag?: string;
      text?: string;
      error?: string;
      bbox?: { x: number; y: number; width: number; height: number };
    };
    try {
      info = await this.evaluate(
        `(() => {
          let el = null;
          try { el = document.querySelector(${JSON.stringify(trimmed)}); } catch (e) { return { error: String(e && e.message || e) }; }
          if (!el) return { found: false };
          try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
          const r = el.getBoundingClientRect();
          const text = String(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
          return { found: true, tag: el.tagName ? el.tagName.toLowerCase() : 'element', text, bbox: { x: r.x, y: r.y, width: r.width, height: r.height } };
        })()`,
        { timeoutMs: this.config.execution.actionTimeoutMs },
      );
    } catch {
      return null;
    }
    if (info.error !== undefined || info.found !== true || info.bbox === undefined) return null;
    if (info.bbox.width <= 0 || info.bbox.height <= 0) return null;
    // 合成节点：viewport='full' 跳过 scrollIntoView（已经滚过），id 用负数避免与探针 id 冲突。
    return {
      id: -1,
      kind: 'interactive',
      role: info.tag ?? 'element',
      name: (info.text ?? '').length > 0 ? (info.text as string) : trimmed,
      tag: info.tag ?? 'element',
      path: trimmed,
      bbox: info.bbox,
      actionable: true,
      reason: null,
      coveredBy: null,
      viewport: 'full',
      attrs: { selector: trimmed },
    };
  }

  /**
   * 找一个「真正可点」的邻近节点：
   *   1) 路径前缀（快照 path 是 CSS 路径，祖先通常是前缀）—— 精确、优先；
   *   2) 几何包含 —— 标题被整张卡片的链接包住时，两者路径不是前缀关系，
   *      但可点节点的 bbox 一定包含标题中心点（取面积最小的那个）。
   */
  private findClickableNeighbor(node: ProbeNode): ProbeNode | null {
    const probe = this.lastProbe;
    if (probe === null) return null;
    const candidates = probe.nodes.filter(
      (item) => item.kind === 'interactive' && item.actionable && item.id !== node.id,
    );
    if (candidates.length === 0) return null;
    const trimShadow = (path: string): string =>
      path.startsWith('>>>') ? (path.split('>>>').pop() ?? path) : path;

    const selector = trimShadow(node.path);
    const ancestor = candidates.find((item) => {
      const own = trimShadow(item.path);
      return own.length > 0 && selector.startsWith(own);
    });
    if (ancestor !== undefined) return ancestor;
    const descendant = candidates.find((item) => {
      const own = trimShadow(item.path);
      return selector.length > 0 && own.startsWith(selector);
    });
    if (descendant !== undefined) return descendant;

    // 几何包含：点击落点必然在可点节点的盒子里，取面积最小（最贴近标题）的那个。
    const cx = node.bbox.x + node.bbox.width / 2;
    const cy = node.bbox.y + node.bbox.height / 2;
    let best: ProbeNode | null = null;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const item of candidates) {
      const { x, y, width, height } = item.bbox;
      if (width <= 0 || height <= 0) continue;
      if (cx < x || cx > x + width || cy < y || cy > y + height) continue;
      const area = width * height;
      if (area < bestArea) {
        bestArea = area;
        best = item;
      }
    }
    return best;
  }

  /**
   * 2026-11-21（outside-viewport 高频报错复盘）：点击前用实时探针刷新目标几何。
   *   快照与点击之间页面可能自滚动/重排，旧 bbox 会让目标凭空「变成视口外」。
   *   探针失败时回退到快照节点（不因为刷新失败而阻断点击）。
   */
  private async refreshNode(node: ProbeNode): Promise<ProbeNode> {
    if (node.id < 0) return node; // selector 兜底合成节点，无 probe id
    try {
      const probe = await this.probe();
      const refreshed = probe.nodes.find((item) => item.id === node.id);
      if (refreshed === undefined) return node;
      // 只更新 lastProbe（几何/角色的事实来源），不动 refs：
      //   中途重建 refs 会让模型手里的 eN 静默指向另一个元素，而失败时模型
      //   并不会收到新快照 —— ref 只能在动作完成后统一刷新。
      this.lastProbe = probe;
      return refreshed;
    } catch (error) {
      this.logger.debug('refresh node probe failed, using snapshot node', {
        error: errorMessage(error),
      });
      return node;
    }
  }

  /**
   * 把节点滚进视口并返回滚动后的最新几何。
   *   - 目标已消失 → 返回 null（调用方保留原节点）
   *   - 滚动后仍不在视口内 → 返回刷新后的节点，由后续判定决定是否失败
   */
  private async scrollNodeIntoView(node: ProbeNode): Promise<ProbeNode | null> {
    if (node.id < 0) return node;
    try {
      await this.evaluate<unknown>(`window.__codelRuntime.scrollIntoView(${node.id})`, {
        timeoutMs: this.config.execution.actionTimeoutMs,
      });
    } catch (error) {
      this.logger.debug('scrollIntoView failed', { error: errorMessage(error) });
      return null;
    }
    await this.settleSafe();
    const probe = await this.probe();
    const refreshed = probe.nodes.find((item) => item.id === node.id);
    // 同 refreshNode：滚动期间不改 refs，避免中途失败时模型 ref 静默漂移。
    this.lastProbe = probe;
    return refreshed ?? null;
  }

  /** 节点 → 可直接回传模型的三元组（ref/role/name）。 */
  private describeRef(node: ProbeNode): { ref: string; role: string; name: string } | null {
    for (const [ref, candidate] of this.refs) {
      if (candidate.id === node.id) return { ref, role: node.role, name: node.name };
    }
    return null;
  }

  async click(target: TargetSpec): Promise<{
    diff: DiffResult;
    node: ProbeNode;
    probe: ProbeResult;
    settle: SettleResult | null;
  }> {
    let resolved: ProbeNode;
    try {
      resolved = this.resolveNode(target);
    } catch (error) {
      // 2026-11-18（bilibili 实测）：模型拿不到 ref 时会退化成传 CSS selector
      //   （播放器控件等）。旧实现只在「多匹配」时才看 selector，其余情况直接
      //   TARGET_NOT_FOUND —— 模型连续 3 次换 selector 全部失败。
      //   这里把 selector 升级为兜底定位器：只有 ref/role+name 都失败才用，
      //   命中后走坐标点击（不依赖探针 refs）。
      const viaSelector =
        target.selector !== undefined && isTargetResolveError(error)
          ? await this.resolveBySelector(target.selector)
          : null;
      if (viaSelector === null) throw error;
      resolved = viaSelector;
    }
    if (resolved.kind !== 'interactive') {
      // 2026-11-18（bilibili 实测）：搜索结果里的标题是 heading，真正能点的是包着
      //   它的 link。旧实现只说「不是可交互节点」，模型只能自己猜 DOM 结构
      //   （实测点了 heading 失败，再猜第 3 个 link 才对）。这里直接把可点的
      //   邻居（祖先优先）告诉它。
      const neighbor = this.findClickableNeighbor(resolved);
      const via = neighbor === null ? null : this.describeRef(neighbor);
      throw new BrowserAgentError(
        'NOT_ACTIONABLE',
        `${resolved.role} "${resolved.name}" 不是可交互节点${
          via === null
            ? ''
            : `；可点击的是它的邻近节点 ${via.role} "${via.name}"，请改用 ref="${via.ref}"`
        }`,
        {
          recoverable: true,
          details: {
            role: resolved.role,
            name: resolved.name,
            ...(via === null ? {} : { clickableVia: via }),
          },
        },
      );
    }
    // 2026-11-21（outside-viewport 高频报错复盘）：点击判定必须基于「点击瞬间」的
    //   实时几何，而不是快照时的旧 bbox —— 页面自滚动、懒加载重排、sticky 头部收起
    //   都会让元素在快照后瞬间变成 outside-viewport，用旧数据判定必然误杀。
    //   注意：差分基线必须在刷新之前抓取，否则滚动/刷新后的探针会顶掉
    //   「模型看到的那个快照」，增量里就看不到本次动作造成的变化了。
    const previousProbe = this.lastProbe;
    let node = await this.refreshNode(resolved);

    // 视口外 / 半可见 → 自动滚动到目标再判定。
    //   旧实现只覆盖 partial（半可见），outside（完全不可见）在上面的判定阶段
    //   就被直接抛错 —— 而工具本来就有 scrollIntoView 能力，白白浪费。
    if (node.viewport !== 'full') {
      const scrolled = await this.scrollNodeIntoView(node);
      if (scrolled !== null) node = scrolled;
    }

    // covered / pointer-events:none → 鼠标坐标点击不可靠（会点到遮罩层），
    //   但 DOM click / 键盘事件仍可能命中真实目标 → 交给 fallback 链尝试，
    //   而不是直接失败。disabled / not-rendered 仍硬失败（点了也没用）。
    const useDomFallback = !node.actionable && isDomFallbackReason(node.reason);
    if (!node.actionable && !useDomFallback) {
      throw new BrowserAgentError('NOT_ACTIONABLE', notActionableMessage(node, '点击'), {
        recoverable: true,
        details: { ref: target.ref ?? null, node },
      });
    }

    await this.send('Page.bringToFront');
    await this.evaluate<number>('window.__codelRuntime.markAction()');
    const navBefore = this.navigationSeq;

    await this.clickWithFallback(node, useDomFallback ? ['dom', 'keyboard'] : undefined);

    if (this.config.execution.postActionDelayMs > 0) {
      await delay(this.config.execution.postActionDelayMs);
    }
    const settle = await this.settleSafe();
    // 点击引发了跳转 → 等新文档就绪，否则 probe 返回 0 节点，模型会误判「点击失败」。
    await this.settleAfterAction(navBefore);
    const probe = await this.probe();
    const diff = formatDiff(previousProbe?.nodes ?? null, probe, settle, {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    this.applyProbe(probe, diff.refs);
    // 点击触发的主动导航同样受 URL 策略约束：主 frame 被阻断时硬失败，
    // 而不是把被拦页面当成正常结果继续跑程序。
    if (this.blockedUrl !== null) {
      throw new BrowserAgentError(
        'URL_BLOCKED',
        `点击触发了被安全策略阻断的导航：${this.blockedUrl}`,
        { details: { url: this.blockedUrl } },
      );
    }
    return { diff, node, probe, settle };
  }

  private async clickWithFallback(
    node: ProbeNode,
    allowed?: readonly ClickAttempt[],
  ): Promise<void> {
    const order = clickFallbackOrder(this.config.execution.clickStrategy).filter(
      (strategy) => allowed === undefined || allowed.includes(strategy),
    );
    if (order.length === 0) {
      throw new BrowserAgentError('NOT_ACTIONABLE', '当前节点没有可用的点击策略', {
        recoverable: true,
        details: { node },
      });
    }
    let lastError: unknown = null;
    for (const strategy of order) {
      try {
        await this.dispatchClick(strategy, node);
        return;
      } catch (error) {
        // 2026-11-18（bilibili 实测）：DOM 点击常触发导航 —— awaitPromise 的
        //   Runtime.callFunctionOn 会因执行上下文销毁而超时，但点击其实已生效。
        //   视为「已派发」直接返回，交给随后的 settle/probe 验证真实页面；
        //   旧行为会继续串行试键盘策略（各 5s），一次点击白等 25s 并报失败。
        if (isBrowserAgentError(error) && error.code === 'CDP_TIMEOUT') {
          this.logger.warn('click dispatched but evaluation timed out (likely navigation)', {
            strategy,
          });
          return;
        }
        lastError = error;
        // 目标消失/不可操作不是点击方式的问题，换策略也无效。
        //   但「DOM click 失败」是策略自身的问题（元素上 click() 不可用），
        //   仍应继续尝试键盘策略，故不纳入直接 rethrow 的集合。
        if (
          isBrowserAgentError(error) &&
          (error.code === 'TARGET_NOT_FOUND' ||
            (error.code === 'NOT_ACTIONABLE' && error.message !== DOM_CLICK_FAILED))
        ) {
          throw error;
        }
        this.logger.debug('click strategy failed, trying fallback', {
          strategy,
          error: errorMessage(error),
        });
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new BrowserAgentError('CDP_ERROR', '所有点击策略均失败');
  }

  private async dispatchClick(strategy: ClickAttempt, node: ProbeNode): Promise<void> {
    if (strategy === 'coordinate') {
      const x = node.bbox.x + node.bbox.width / 2;
      const y = node.bbox.y + node.bbox.height / 2;
      await this.mouseClick(x, y);
      return;
    }
    if (strategy === 'dom') {
      await this.domClick(node);
      return;
    }
    // keyboard fallback：先聚焦，再按 Enter/Space；适用于响应键盘事件的按钮/链接。
    const objectId = await this.elementObjectId(node.id);
    if (objectId === null) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', '点击目标已从页面移除', {
        recoverable: true,
      });
    }
    await this.callOn(
      objectId,
      'function(){ if (typeof this.focus === "function") this.focus(); }',
    );
    await this.pressKey(keyboardFallbackKey(node.role));
  }

  async type(
    target: TargetSpec,
    text: string,
    options: { clear?: boolean; submitKey?: string } = {},
  ): Promise<{
    diff: DiffResult;
    node: ProbeNode;
    probe: ProbeResult;
    settle: SettleResult | null;
  }> {
    const resolved = this.resolveNode(target);
    if (resolved.kind !== 'interactive') {
      throw new BrowserAgentError('NOT_ACTIONABLE', `${resolved.role} 不是可输入节点`);
    }
    const inputRoles = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
    if (!inputRoles.has(resolved.role.toLowerCase())) {
      throw new BrowserAgentError(
        'NOT_ACTIONABLE',
        `${resolved.role} "${resolved.name}" 不是文本输入控件`,
        { details: { role: resolved.role } },
      );
    }
    // 2026-11-21（outside-viewport 高频报错复盘）：输入框同样可能因为页面自滚动
    //   而落到视口外。先用实时探针刷新，必要时滚进视口，再做可操作性判定。
    //   差分基线必须在刷新之前抓取（与 click 路径一致），否则增量会丢掉
    //   「模型看到的那个快照」，输入后的变化就体现不出来。
    const previousProbe = this.lastProbe;
    let node = await this.refreshNode(resolved);
    if (node.viewport !== 'full') {
      const scrolled = await this.scrollNodeIntoView(node);
      if (scrolled !== null) node = scrolled;
    }
    if (!node.actionable) {
      throw new BrowserAgentError('NOT_ACTIONABLE', notActionableMessage(node, '输入'), {
        recoverable: true,
        details: { node },
      });
    }

    const objectId = await this.elementObjectId(node.id);
    if (objectId === null) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', '输入目标已从页面移除', {
        recoverable: true,
      });
    }
    await this.send('Page.bringToFront');
    await this.callOn(objectId, 'function(){ this.focus(); }');
    if (options.clear !== false) await this.clearFocused();
    await this.evaluate<number>('window.__codelRuntime.markAction()');
    const navBefore = this.navigationSeq;

    for (const char of Array.from(text)) {
      await this.typeChar(char);
    }
    if (options.submitKey !== undefined) {
      await this.pressKey(options.submitKey);
    }

    const settle = await this.settleSafe();
    // submitKey 可能直接提交表单/跳转：等新文档就绪，避免返回 0 节点。
    await this.settleAfterAction(navBefore);
    const probe = await this.probe();
    const diff = formatDiff(previousProbe?.nodes ?? null, probe, settle, {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    this.applyProbe(probe, diff.refs);
    return { diff, node, probe, settle };
  }

  async press(
    key: string,
  ): Promise<{ diff: DiffResult; probe: ProbeResult; settle: SettleResult | null }> {
    await this.send('Page.bringToFront');
    await this.evaluate<number>('window.__codelRuntime.markAction()');
    const previousProbe = this.lastProbe;
    const navBefore = this.navigationSeq;
    await this.pressKey(key);
    const settle = await this.settleSafe();
    // Enter 常常就是「提交」：等新文档就绪再探针，避免 0 节点被当成失败。
    await this.settleAfterAction(navBefore);
    const probe = await this.probe();
    const diff = formatDiff(previousProbe?.nodes ?? null, probe, settle, {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    this.applyProbe(probe, diff.refs);
    return { diff, probe, settle };
  }

  async scroll(
    deltaX: number,
    deltaY: number,
  ): Promise<{
    diff: DiffResult;
    probe: ProbeResult;
    settle: SettleResult | null;
  }> {
    await this.send('Page.bringToFront');
    await this.evaluate<number>('window.__codelRuntime.markAction()');
    const previousProbe = this.lastProbe;
    const x = Math.round(this.currentViewport.width / 2);
    const y = Math.round(this.currentViewport.height / 2);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    });
    const settle = await this.settleSafe();
    const probe = await this.probe();
    const diff = formatDiff(previousProbe?.nodes ?? null, probe, settle, {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    this.applyProbe(probe, diff.refs);
    return { diff, probe, settle };
  }

  async select(
    target: TargetSpec,
    value: string,
  ): Promise<{ diff: DiffResult; probe: ProbeResult; settle: SettleResult | null }> {
    const node = this.resolveNode(target);
    const objectId = await this.elementObjectId(node.id);
    if (objectId === null) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', 'select 目标已从页面移除', {
        recoverable: true,
      });
    }
    await this.evaluate<number>('window.__codelRuntime.markAction()');
    const previousProbe = this.lastProbe;
    const result = await this.callOn(
      objectId,
      `function(value){
        if (!(this instanceof HTMLSelectElement)) return false;
        const option = Array.from(this.options).find((item) => item.value === value || item.text.trim() === value);
        if (!option) return false;
        this.value = option.value;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }`,
      [{ value }],
    );
    if (result !== true) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', `select 中不存在选项 ${value}`, {
        recoverable: true,
      });
    }
    const settle = await this.settleSafe();
    const probe = await this.probe();
    const diff = formatDiff(previousProbe?.nodes ?? null, probe, settle, {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    this.applyProbe(probe, diff.refs);
    return { diff, probe, settle };
  }

  /**
   * 向 input[type=file] 设置本地文件（DOM.setFileInputFiles）。
   * 白名单校验在 BrowserHost.upload() 里完成；这里只负责机制与页面契约。
   */
  async uploadFiles(
    target: TargetSpec,
    files: readonly string[],
  ): Promise<{
    diff: DiffResult;
    node: ProbeNode;
    probe: ProbeResult;
    settle: SettleResult | null;
  }> {
    const node = this.resolveNode(target);
    const inputType = typeof node.attrs['inputType'] === 'string' ? node.attrs['inputType'] : '';
    if (node.tag.toLowerCase() !== 'input' || inputType.toLowerCase() !== 'file') {
      throw new BrowserAgentError(
        'NOT_ACTIONABLE',
        `${node.role} "${node.name}" 不是文件输入控件（input[type=file]）`,
        { details: { tag: node.tag, inputType } },
      );
    }
    const objectId = await this.elementObjectId(node.id);
    if (objectId === null) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', '上传目标已从页面移除', {
        recoverable: true,
      });
    }
    await this.evaluate<number>('window.__codelRuntime.markAction()');
    const previousProbe = this.lastProbe;
    await this.send('DOM.setFileInputFiles', { files: [...files], objectId });
    const settle = await this.settleSafe();
    const probe = await this.probe();
    const diff = formatDiff(previousProbe?.nodes ?? null, probe, settle, {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    this.applyProbe(probe, diff.refs);
    return { diff, node, probe, settle };
  }

  async waitForState(
    matches: (probe: ProbeResult) => boolean,
    timeoutMs: number,
  ): Promise<{ matched: boolean; probe: ProbeResult }> {
    const deadline = Date.now() + timeoutMs;
    let last = await this.probe();
    while (Date.now() < deadline) {
      if (matches(last)) return { matched: true, probe: last };
      await delay(100);
      last = await this.probe();
    }
    return { matched: matches(last), probe: last };
  }

  async elementObjectId(id: number): Promise<string | null> {
    const response = await this.send<RuntimeEvaluateResult>(
      'Runtime.evaluate',
      {
        expression: `window.__codelRuntime.getElement(${id})`,
        returnByValue: false,
        awaitPromise: false,
      },
      this.config.execution.actionTimeoutMs,
    );
    return response.result?.objectId ?? null;
  }

  async callOn(
    objectId: string,
    functionDeclaration: string,
    args: Array<{ value?: unknown; objectId?: string }> = [],
  ): Promise<unknown> {
    const response = await this.send<RuntimeEvaluateResult>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration,
        returnByValue: true,
        awaitPromise: true,
        arguments: args.map((arg) =>
          arg.objectId !== undefined ? { objectId: arg.objectId } : { value: arg.value },
        ),
      },
      this.config.execution.actionTimeoutMs,
    );
    if (response.exceptionDetails !== undefined) {
      throw new BrowserAgentError(
        'CDP_ERROR',
        `页面函数执行异常：${response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? ''}`,
      );
    }
    return response.result?.value;
  }

  async goBack(): Promise<boolean> {
    const canGoBack = await this.evaluate<boolean>('window.history.length > 1').catch(() => false);
    if (!canGoBack) return false;
    await this.evaluate<unknown>('window.history.back()');
    await this.waitForReady(this.config.execution.navigationTimeoutMs);
    await this.ensureRuntime();
    await this.settleSafe();
    const probe = await this.probe();
    this.applyProbe(probe, this.refsFor(probe));
    return true;
  }

  async closeTarget(): Promise<void> {
    await this.client
      .send('Target.closeTarget', { targetId: this.targetId })
      .catch(() => undefined);
  }

  async dispose(): Promise<void> {
    this.screencastUnsub?.();
    this.screencastUnsub = null;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers.length = 0;
  }

  private refsFor(probe: ProbeResult): Map<string, ProbeNode> {
    const snapshot = formatSnapshot(probe, {
      maxNodes: this.config.perception.maxNodes,
      maxNameLength: this.config.perception.maxNameLength,
    });
    return snapshot.refs;
  }

  private applyProbe(probe: ProbeResult, refs: Map<string, ProbeNode>): void {
    this.lastProbe = probe;
    this.refs = refs;
  }

  async waitForReady(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate<string>('document.readyState');
        if (state === 'complete' || state === 'interactive') return true;
      } catch {
        // 导航中 Execution context 可能被销毁，继续重试。
      }
      await delay(50);
    }
    return false;
  }

  private async settleSafe(): Promise<SettleResult | null> {
    try {
      return await this.settle();
    } catch (error) {
      this.logger.debug('settle failed', { error: errorMessage(error) });
      return null;
    }
  }

  private async handleDialog(event: CdpEvent): Promise<void> {
    const type = String(event.params['type'] ?? 'alert');
    const message = String(event.params['message'] ?? '');
    this.lastDialog = `${type}: ${message}`;
    this.logger.warn('javascript dialog opened', { type, message });
    const accept = this.config.security.dialogPolicy === 'accept';
    try {
      await this.send('Page.handleJavaScriptDialog', {
        accept,
        ...(accept ? { promptText: '' } : {}),
      });
    } catch (error) {
      this.logger.warn('handle dialog failed', { error: errorMessage(error) });
    }
  }

  private isOurs(event: CdpEvent): boolean {
    return event.sessionId === undefined || event.sessionId === this.sessionId;
  }

  private async mouseClick(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  private async domClick(node: ProbeNode): Promise<void> {
    const objectId = await this.elementObjectId(node.id);
    if (objectId === null) {
      throw new BrowserAgentError('TARGET_NOT_FOUND', '点击目标已从页面移除', {
        recoverable: true,
      });
    }
    const clicked = await this.callOn(
      objectId,
      `function(){
        if (typeof this.click === 'function') { this.click(); return true; }
        this.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      }`,
    );
    if (clicked !== true) {
      throw new BrowserAgentError('NOT_ACTIONABLE', DOM_CLICK_FAILED);
    }
  }

  private async clearFocused(): Promise<void> {
    const modifier = process.platform === 'darwin' ? 4 : 2;
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: modifier,
      commands: ['selectAll'],
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: modifier,
    });
    await this.pressKey('Backspace');
  }

  private async typeChar(char: string): Promise<void> {
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: char,
      text: char,
      unmodifiedText: char,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: char,
    });
  }

  async pressKey(key: string): Promise<void> {
    const mapped = KEY_MAP[key];
    if (mapped === undefined) {
      // 单字符按键：直接按文本输入处理。
      if (Array.from(key).length === 1) {
        await this.typeChar(key);
        return;
      }
      throw new BrowserAgentError('PROGRAM_INVALID', `不支持的按键：${key}`);
    }
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: mapped.key,
      code: mapped.codeName,
      windowsVirtualKeyCode: mapped.code,
      nativeVirtualKeyCode: mapped.code,
      ...(mapped.key === ' ' ? { text: ' ' } : {}),
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: mapped.key,
      code: mapped.codeName,
      windowsVirtualKeyCode: mapped.code,
      nativeVirtualKeyCode: mapped.code,
    });
  }

  /**
   * ADR-0092：投屏 —— CDP Page.startScreencast，帧回调 + 每帧 ack（不 ack Chrome 发 2 帧即停）。
   *   - 帧不落盘（与截图不同）；宽高钳到 vision.max*；
   *   - 幂等：重复 start 先退订旧流；CDP 侧仍活跃且尺寸未变时只换监听器（直接
   *     再发 startScreencast 会被 Chrome 拒绝：Screencast is already active）；
   *     视口变化（设备预设切换）时 stop+start 以应用新的 maxWidth/maxHeight。
   */
  async startScreencast(
    handler: (frame: ScreencastFrame) => void,
    opts: { everyNthFrame?: number } = {},
  ): Promise<void> {
    this.screencastUnsub?.();
    this.screencastUnsub = null;
    const limits = this.config.vision;
    const width = Math.max(1, Math.min(this.currentViewport.width, limits.maxWidth));
    const height = Math.max(1, Math.min(this.currentViewport.height, limits.maxHeight));
    this.screencastUnsub = this.client.onMethod('Page.screencastFrame', (event) => {
      if (!this.isOurs(event)) return;
      const params = event.params as { sessionId?: number; data?: string; timestamp?: number };
      // ack 与帧消费解耦：ack 失败不能中断帧流
      if (typeof params.sessionId === 'number') {
        void this.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(
          () => undefined,
        );
      }
      if (typeof params.data !== 'string' || params.data.length === 0) return;
      handler({
        data: params.data,
        mimeType: 'image/jpeg',
        width,
        height,
        timestamp: typeof params.timestamp === 'number' ? params.timestamp : Date.now(),
      });
    });
    if (
      this.screencastActive &&
      this.screencastSize?.width === width &&
      this.screencastSize?.height === height
    ) {
      return;
    }
    if (this.screencastActive) {
      await this.send('Page.stopScreencast').catch(() => undefined);
      this.screencastActive = false;
    }
    try {
      await this.send('Page.startScreencast', {
        format: 'jpeg',
        quality: Math.max(1, Math.min(100, limits.jpegQuality)),
        maxWidth: width,
        maxHeight: height,
        ...(opts.everyNthFrame !== undefined ? { everyNthFrame: opts.everyNthFrame } : {}),
      });
      this.screencastActive = true;
      this.screencastSize = { width, height };
    } catch (error) {
      // 竞态：另一路已 start → 视为活跃（监听器已挂好），不报错。
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('already active')) {
        this.screencastActive = true;
        this.screencastSize = { width, height };
        return;
      }
      throw error;
    }
  }

  /** ADR-0092：停投屏（未启动时静默）。 */
  async stopScreencast(): Promise<void> {
    this.screencastUnsub?.();
    this.screencastUnsub = null;
    this.screencastActive = false;
    this.screencastSize = null;
    await this.send('Page.stopScreencast').catch(() => undefined);
  }

  /** ADR-0092：设备预设 —— 真实改浏览器视口（这是特性：测响应式布局）。 */
  async applyViewport(width: number, height: number): Promise<void> {
    this.currentViewport = {
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    };
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: this.currentViewport.width,
      height: this.currentViewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  /** ADR-0092：下载事件监听器（host 挂接转发给 MCP 通知）。 */
  onDownloadEvent(listener: (ev: DownloadEventPayload) => void): void {
    this.downloadListener = listener;
  }

  /**
   * ADR-0091：页面截图（jpeg + clip 钳制，crop 不 resize —— 零依赖纪律）。
   *   - 调用方 clip 先钳制到 vision.maxWidth/maxHeight；
   *   - 未给 clip 时截取视口（同样受 max* 钳制）；
   *   - 返回 base64（无 data: 前缀）与实际截取尺寸。
   */
  async captureScreenshot(opts: {
    clip?: { x: number; y: number; width: number; height: number };
  }): Promise<{ data: string; mimeType: 'image/jpeg'; width: number; height: number }> {
    const limits = this.config.vision;
    const viewport = this.currentViewport;
    const clip =
      opts.clip !== undefined
        ? {
            x: Math.max(0, Math.round(opts.clip.x)),
            y: Math.max(0, Math.round(opts.clip.y)),
            // 显式 clip：同时受 vision.max* 与视口约束（超出视口的区域不可见，无意义）
            width: Math.max(
              1,
              Math.min(Math.round(opts.clip.width), limits.maxWidth, viewport.width),
            ),
            height: Math.max(
              1,
              Math.min(Math.round(opts.clip.height), limits.maxHeight, viewport.height),
            ),
          }
        : {
            x: 0,
            y: 0,
            width: Math.max(1, Math.min(viewport.width, limits.maxWidth)),
            height: Math.max(1, Math.min(viewport.height, limits.maxHeight)),
          };
    const result = await this.send<{ data?: string }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality: Math.max(1, Math.min(100, limits.jpegQuality)),
      clip: { ...clip, scale: 1 },
    });
    if (typeof result?.data !== 'string' || result.data.length === 0) {
      throw new Error('Page.captureScreenshot returned no data');
    }
    return {
      data: result.data,
      mimeType: 'image/jpeg',
      width: clip.width,
      height: clip.height,
    };
  }

  private send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    return this.client.send<T>(
      method,
      params,
      timeoutMs === undefined
        ? { sessionId: this.sessionId }
        : { sessionId: this.sessionId, timeoutMs },
    );
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
