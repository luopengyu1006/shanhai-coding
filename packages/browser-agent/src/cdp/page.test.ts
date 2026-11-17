import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../config.ts';
import { UrlPolicy } from '../security/url-policy.ts';
import { createLogger } from '../util/logger.ts';
import { BrowserPage, clickFallbackOrder, keyboardFallbackKey } from './page.ts';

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
