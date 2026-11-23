import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../config.ts';
import type { ProbeNode, ProbeResult } from '../perception/types.ts';
import { UrlPolicy } from '../security/url-policy.ts';
import { createLogger } from '../util/logger.ts';
import {
  BrowserPage,
  clickFallbackOrder,
  isDomFallbackReason,
  keyboardFallbackKey,
  notActionableMessage,
} from './page.ts';

interface FakeCdpCall {
  method: string;
  params: Record<string, unknown>;
}

function fakePage(overrides: { config?: ReturnType<typeof defaultConfig> } = {}) {
  const calls: FakeCdpCall[] = [];
  const client = {
    send: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return { data: 'c2hvdA==' };
    },
    onMethod: () => () => undefined,
  };
  const config = overrides.config ?? defaultConfig();
  const page = new BrowserPage({
    client: client as never,
    sessionId: 'sess',
    targetId: 't',
    config,
    logger: createLogger({ level: 'error', sink: () => undefined }),
    urlPolicy: new UrlPolicy(config.security),
  });
  return { page, calls };
}

describe('click fallback chain', () => {
  it('uses coordinate first by default, then DOM, then keyboard', () => {
    expect(clickFallbackOrder('coordinate-first')).toEqual(['coordinate', 'dom', 'keyboard']);
  });

  it('honours dom-first strategy', () => {
    expect(clickFallbackOrder('dom-first')).toEqual(['dom', 'coordinate', 'keyboard']);
  });

  it('uses Space for checkbox-like roles and Enter otherwise', () => {
    expect(keyboardFallbackKey('checkbox')).toBe('Space');
    expect(keyboardFallbackKey('switch')).toBe('Space');
    expect(keyboardFallbackKey('radio')).toBe('Space');
    expect(keyboardFallbackKey('button')).toBe('Enter');
    expect(keyboardFallbackKey('link')).toBe('Enter');
  });
});

describe('ADR-0091 captureScreenshot', () => {
  it('clip 超过 vision.max*/视口时被钳制（crop 不 resize），jpeg + quality 走配置', async () => {
    const { page, calls } = fakePage();
    const shot = await page.captureScreenshot({
      clip: { x: 10, y: 20, width: 5000, height: 4000 },
    });
    expect(shot.mimeType).toBe('image/jpeg');
    expect(shot.data).toBe('c2hvdA==');
    expect(shot.width).toBe(1280);
    expect(shot.height).toBe(800);
    const call = calls.find((c) => c.method === 'Page.captureScreenshot');
    expect(call).toBeDefined();
    expect(call?.params['format']).toBe('jpeg');
    expect(call?.params['quality']).toBe(80);
    expect(call?.params['clip']).toMatchObject({
      x: 10,
      y: 20,
      width: 1280,
      height: 800,
      scale: 1,
    });
  });

  it('无 clip 时取视口（同样受 max* 钳制）；quality 钳到 [1,100]', async () => {
    const config = defaultConfig();
    config.vision.jpegQuality = 120;
    config.browser.viewport = { width: 2000, height: 600 };
    const { page, calls } = fakePage({ config });
    const shot = await page.captureScreenshot({});
    expect(shot.width).toBe(1280);
    expect(shot.height).toBe(600);
    const call = calls.find((c) => c.method === 'Page.captureScreenshot');
    expect(call?.params['quality']).toBe(100);
    expect(call?.params['clip']).toMatchObject({ x: 0, y: 0, width: 1280, height: 600 });
  });

  it('CDP 无 data 时显式报错（不静默）', async () => {
    const client = {
      send: async () => ({}),
      onMethod: () => () => undefined,
    };
    const config = defaultConfig();
    const page = new BrowserPage({
      client: client as never,
      sessionId: 'sess',
      targetId: 't',
      config,
      logger: createLogger({ level: 'error', sink: () => undefined }),
      urlPolicy: new UrlPolicy(config.security),
    });
    await expect(page.captureScreenshot({})).rejects.toThrow('Page.captureScreenshot');
  });
});

// ADR-0092：投屏（Page.startScreencast 帧回调 + ack）与下载事件回流
describe('ADR-0092 screencast / download events', () => {
  interface FakeEvent {
    method: string;
    params: Record<string, unknown>;
    sessionId?: string;
  }

  /** 可控 fake CDP client：onMethod 注册的 handler 存入 registry，测试手动 emit 事件。 */
  function fakeEmittingPage(overrides: { config?: ReturnType<typeof defaultConfig> } = {}) {
    const calls: FakeCdpCall[] = [];
    const handlers = new Map<string, (event: FakeEvent) => void>();
    const client = {
      send: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        // Runtime.evaluate 就绪探测需要 result.value=true（initialize → ensureRuntime）
        return { data: 'ZnJhbWU=', result: { value: true } };
      },
      onMethod: (method: string, handler: (event: FakeEvent) => void) => {
        handlers.set(method, handler);
        return () => {
          handlers.delete(method);
        };
      },
    };
    const config = overrides.config ?? defaultConfig();
    const page = new BrowserPage({
      client: client as never,
      sessionId: 'sess',
      targetId: 't',
      config,
      logger: createLogger({ level: 'error', sink: () => undefined }),
      urlPolicy: new UrlPolicy(config.security),
    });
    const emit = (method: string, params: Record<string, unknown>): void => {
      const handler = handlers.get(method);
      if (handler === undefined) return;
      handler({ method, params, sessionId: 'sess' });
    };
    const handlerCount = (): number => handlers.size;
    return { page, calls, emit, handlerCount };
  }

  it('startScreencast 发送 CDP 参数（jpeg/quality/max 钳制）；帧回调收到帧并自动 ack', async () => {
    const { page, calls, emit } = fakeEmittingPage();
    const frames: Array<{ data: string; width: number; height: number; mimeType: string }> = [];
    await page.startScreencast((frame) => {
      frames.push(frame);
    });
    const start = calls.find((c) => c.method === 'Page.startScreencast');
    expect(start).toBeDefined();
    expect(start?.params['format']).toBe('jpeg');
    expect(start?.params['quality']).toBe(80);
    expect(start?.params['maxWidth']).toBe(1280);
    expect(start?.params['maxHeight']).toBe(800);

    emit('Page.screencastFrame', { sessionId: 7, data: 'ZnJhbWU=', timestamp: 12345 });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      data: 'ZnJhbWU=',
      mimeType: 'image/jpeg',
      width: 1280,
      height: 800,
      timestamp: 12345,
    });
    const ack = calls.find((c) => c.method === 'Page.screencastFrameAck');
    expect(ack).toMatchObject({ params: { sessionId: 7 } });
  });

  it('帧宽高在启动时按视口 / vision.max* 钳制；applyViewport 后重启投屏用新视口', async () => {
    const config = defaultConfig();
    config.browser.viewport = { width: 2000, height: 900 };
    const { page, calls, emit } = fakeEmittingPage({ config });
    const frames: Array<{ width: number; height: number }> = [];
    await page.startScreencast((frame) => {
      frames.push(frame);
    });
    emit('Page.screencastFrame', { sessionId: 1, data: 'AAA=' });
    expect(frames[0]).toMatchObject({ width: 1280, height: 900 });

    await page.applyViewport(390, 844);
    const override = calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(override?.params).toMatchObject({ width: 390, height: 844, mobile: false });
    await page.startScreencast((frame) => {
      frames.push(frame);
    });
    emit('Page.screencastFrame', { sessionId: 2, data: 'BBB=' });
    expect(frames[1]).toMatchObject({ width: 390, height: 844 });
  });

  it('stopScreencast 退订帧流；未启动时 stop 静默不抛', async () => {
    const { page, emit } = fakeEmittingPage();
    await expect(page.stopScreencast()).resolves.toBeUndefined();
    const frames: Array<{ data: string }> = [];
    await page.startScreencast((frame) => {
      frames.push(frame);
    });
    emit('Page.screencastFrame', { sessionId: 1, data: 'AAA=' });
    await page.stopScreencast();
    emit('Page.screencastFrame', { sessionId: 2, data: 'BBB=' });
    expect(frames.map((f) => f.data)).toEqual(['AAA=']);
  });

  it('重复 start 幂等：旧流退订，同一帧只投递一次；同尺寸不重发 CDP start', async () => {
    const { page, emit, calls } = fakeEmittingPage();
    const frames: Array<{ data: string }> = [];
    await page.startScreencast((frame) => {
      frames.push(frame);
    });
    await page.startScreencast((frame) => {
      frames.push(frame);
    });
    emit('Page.screencastFrame', { sessionId: 1, data: 'AAA=' });
    expect(frames).toHaveLength(1);
    // 幂等：第二次同尺寸 start 不应再发 CDP Page.startScreencast（否则 Chrome -32000 already active）
    expect(calls.filter((c) => c.method === 'Page.startScreencast')).toHaveLength(1);
  });

  it('视口变化后重复 start → 先 stop 再 start（应用新 maxWidth/maxHeight）', async () => {
    const { page, calls } = fakeEmittingPage();
    await page.startScreencast(() => undefined);
    await page.applyViewport(390, 844);
    await page.startScreencast(() => undefined);
    const starts = calls.filter((c) => c.method === 'Page.startScreencast');
    expect(starts).toHaveLength(2);
    expect(starts[1]?.params['maxWidth']).toBe(390);
    expect(starts[1]?.params['maxHeight']).toBe(844);
    expect(calls.filter((c) => c.method === 'Page.stopScreencast')).toHaveLength(1);
  });

  it('start 时 CDP 报 already active（竞态）→ 视为成功不抛', async () => {
    const client = {
      send: async (method: string) => {
        if (method === 'Page.startScreencast') {
          throw new Error('Page.startScreencast failed (-32000): Screencast is already active');
        }
        return { result: { value: true } };
      },
      onMethod: () => () => undefined,
    };
    const config = defaultConfig();
    const page = new BrowserPage({
      client: client as never,
      sessionId: 'sess',
      targetId: 't',
      config,
      logger: createLogger({ level: 'error', sink: () => undefined }),
      urlPolicy: new UrlPolicy(config.security),
    });
    await expect(page.startScreencast(() => undefined)).resolves.toBeUndefined();
  });

  it('下载事件：begin + 终态（completed/canceled/interrupted）上报，inProgress 不上报', async () => {
    const { page, emit } = fakeEmittingPage();
    const events: Array<{ state: string; guid?: string }> = [];
    page.onDownloadEvent((ev) => {
      events.push(ev);
    });
    await page.initialize();
    emit('Page.downloadWillBegin', {
      guid: 'g1',
      suggestedFilename: 'report.pdf',
      url: 'https://x/y',
    });
    emit('Page.downloadProgress', { guid: 'g1', state: 'inProgress', totalBytes: 10 });
    emit('Page.downloadProgress', { guid: 'g1', state: 'completed', totalBytes: 100 });
    emit('Page.downloadProgress', { guid: 'g2', state: 'interrupted' });
    expect(events).toEqual([
      { state: 'begin', guid: 'g1', filename: 'report.pdf', url: 'https://x/y' },
      { state: 'completed', guid: 'g1', totalBytes: 100 },
      { state: 'interrupted', guid: 'g2' },
    ]);
  });
});

// 2026-11-21（outside-viewport 高频报错复盘）：视口外/被遮挡的目标不应该直接判死，
//   应该先自动滚动 + 刷新几何，仍不可用才报错，且错误信息要带「下一步怎么做」。
describe('2026-11-21 outside-viewport 点击恢复', () => {
  function makeProbe(nodes: ProbeNode[]): ProbeResult {
    return {
      version: 3,
      url: 'https://docs.example.com/api',
      origin: 'https://docs.example.com',
      title: 'API 文档',
      viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
      nodes,
      frames: [],
      ts: 1,
    };
  }

  function link(overrides: Partial<ProbeNode> = {}): ProbeNode {
    return {
      id: 23,
      kind: 'interactive',
      role: 'link',
      name: 'GET 实时天气',
      tag: 'a',
      path: 'ul > li > a',
      bbox: { x: 36, y: -142.3, width: 143, height: 26 },
      actionable: false,
      reason: 'outside-viewport',
      coveredBy: null,
      viewport: 'outside',
      attrs: {},
      ...overrides,
    };
  }

  /** fake CDP client：按 expression 分发，probe 响应可按顺序排队。 */
  function fakeClickPage(probes: ProbeResult[]) {
    const calls: FakeCdpCall[] = [];
    const queue = [...probes];
    const client = {
      send: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === 'Runtime.evaluate') {
          const expr = String(params['expression'] ?? '');
          if (expr.includes('__codelRuntime.probe()')) {
            const next = queue.length > 1 ? queue.shift()! : queue[0]!;
            return { result: { value: next } };
          }
          if (expr.includes('version ===')) return { result: { value: true } };
          if (expr.includes('waitSettled')) {
            return {
              result: { value: { settled: true, elapsed: 1, hitMaxWait: false, mutations: 0 } },
            };
          }
          if (expr.includes('markAction')) return { result: { value: 1 } };
          if (expr.includes('scrollIntoView')) return { result: { value: null } };
          if (expr.includes('getElement')) return { result: { objectId: 'obj-1' } };
          return { result: { value: null } };
        }
        if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
        return { result: { value: true } };
      },
      onMethod: () => () => undefined,
    };
    const config = defaultConfig();
    const page = new BrowserPage({
      client: client as never,
      sessionId: 'sess',
      targetId: 't',
      config,
      logger: createLogger({ level: 'error', sink: () => undefined }),
      urlPolicy: new UrlPolicy(config.security),
    });
    return { page, calls };
  }

  it('目标在视口外 → 自动 scrollIntoView 后点击成功（不再抛 outside-viewport）', async () => {
    const outside = link();
    const visible = link({
      bbox: { x: 36, y: 400, width: 143, height: 26 },
      actionable: true,
      reason: null,
      viewport: 'full',
    });
    // probe 调用序：snapshot → refreshNode → scroll 后 → 点击后
    const { page, calls } = fakeClickPage([
      makeProbe([outside]),
      makeProbe([outside]),
      makeProbe([visible]),
      makeProbe([visible]),
    ]);
    await page.snapshot();
    await expect(page.click({ ref: 'e1' })).resolves.toBeDefined();

    const scrolled = calls.some(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params['expression'] ?? '').includes('scrollIntoView'),
    );
    expect(scrolled).toBe(true);
    // 点击真的派发了坐标事件
    expect(calls.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(true);
  });

  it('目标被遮挡（covered）→ 走 DOM fallback，不再直接失败', async () => {
    const covered = link({
      bbox: { x: 36, y: 400, width: 143, height: 26 },
      actionable: false,
      reason: 'covered',
      coveredBy: 'div.modal-overlay',
      viewport: 'full',
    });
    const { page, calls } = fakeClickPage([makeProbe([covered]), makeProbe([covered])]);
    await page.snapshot();
    await expect(page.click({ ref: 'e1' })).resolves.toBeDefined();

    // covered → 只走 dom/keyboard，不做坐标点击（坐标会点到遮罩层）
    expect(calls.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
    expect(calls.some((c) => c.method === 'Runtime.callFunctionOn')).toBe(true);
  });

  it('disabled 仍然硬失败，且错误信息带可操作建议', async () => {
    const disabled = link({
      bbox: { x: 36, y: 400, width: 143, height: 26 },
      actionable: false,
      reason: 'disabled',
      viewport: 'full',
    });
    const { page } = fakeClickPage([makeProbe([disabled]), makeProbe([disabled])]);
    await page.snapshot();
    await expect(page.click({ ref: 'e1' })).rejects.toThrow(/不可点击：disabled/);
  });

  it('滚动后仍不可见 → 降级为 DOM click 成功（而不是直接报错）', async () => {
    const stillOutside = link();
    const { page, calls } = fakeClickPage([
      makeProbe([stillOutside]),
      makeProbe([stillOutside]),
      makeProbe([stillOutside]),
      makeProbe([stillOutside]),
    ]);
    await page.snapshot();
    await expect(page.click({ ref: 'e1' })).resolves.toBeDefined();

    const scrolled = calls.some(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params['expression'] ?? '').includes('scrollIntoView'),
    );
    expect(scrolled).toBe(true);
    // 视口外不能靠坐标点击（会点到别处），但 DOM click 与视口无关，可以生效。
    expect(calls.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
    expect(calls.some((c) => c.method === 'Runtime.callFunctionOn')).toBe(true);
  });

  it('输入框在视口外且无法滚动 → 报错信息提示改用 browser_scroll / browser_navigate', async () => {
    const outsideBox = link({
      role: 'textbox',
      tag: 'input',
      name: '搜索框',
    });
    const { page } = fakeClickPage([
      makeProbe([outsideBox]),
      makeProbe([outsideBox]),
      makeProbe([outsideBox]),
    ]);
    await page.snapshot();
    await expect(page.type({ ref: 'e1' }, 'hello')).rejects.toThrow(
      /browser_scroll|browser_navigate/,
    );
  });

  it('isDomFallbackReason 只放行可救回的三种原因', () => {
    expect(isDomFallbackReason('covered')).toBe(true);
    expect(isDomFallbackReason('pointer-events-none')).toBe(true);
    expect(isDomFallbackReason('outside-viewport')).toBe(true);
    expect(isDomFallbackReason('disabled')).toBe(false);
    expect(isDomFallbackReason('not-rendered')).toBe(false);
    expect(isDomFallbackReason(null)).toBe(false);
  });

  it('notActionableMessage 对每种 reason 都给出下一步动作', () => {
    expect(notActionableMessage(link({ reason: 'outside-viewport' }), '点击')).toContain(
      'browser_navigate',
    );
    expect(notActionableMessage(link({ reason: 'covered' }), '点击')).toContain('浮层');
    expect(notActionableMessage(link({ reason: 'pointer-events-none' }), '点击')).toContain(
      '子元素',
    );
    expect(notActionableMessage(link({ reason: 'disabled' }), '点击')).toContain('前置操作');
    expect(notActionableMessage(link({ reason: 'not-rendered' }), '点击')).toContain(
      'browser_snapshot',
    );
  });
});
