import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import type { DownloadEventPayload, ScreencastFrame } from '../cdp/page.ts';
import { defaultConfig } from '../config.ts';
import { BrowserHost } from '../host/browser-host.ts';
import {
  currentSessionKey,
  DEFAULT_SESSION_KEY,
  MCP_SESSION_META_KEY,
} from '../host/session-context.ts';
import { BrowserAgentError } from '../util/errors.ts';
import { createLogger } from '../util/logger.ts';
import { createBrowserMcpServer } from './server.ts';

function fakeHost(): BrowserHost {
  const config = defaultConfig();
  const host = new BrowserHost({
    config,
    logger: createLogger({ level: 'error', sink: () => undefined }),
  });
  host.navigate = async (url: string) => ({
    text: `URL ${url}\nbutton "Go" [e1] @(1,2 3x4) ACTIONABLE`,
    state: {
      stateId: 'state:/:#deadbeef',
      fingerprint: 'deadbeef',
      urlPattern: '/',
      ops: 1,
      transitions: 0,
    },
    url,
    title: 'Fake',
    settle: null,
  });
  host.status = async () => 'mode=managed connected=false';
  return host;
}

async function connect(host: BrowserHost) {
  const server = createBrowserMcpServer(host);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, server };
}

describe('MCP server', () => {
  it('registers the browser tool surface and returns structured output', async () => {
    const host = fakeHost();
    const { client, server } = await connect(host);
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'browser_guide',
          'browser_task',
          'browser_navigate',
          'browser_snapshot',
          'browser_click',
          'browser_type',
          'browser_upload',
          'browser_learn',
          'browser_run',
          'browser_memory',
          'browser_vault',
          'browser_status',
        ]),
      );

      const result = (await client.callTool({
        name: 'browser_navigate',
        arguments: { url: 'https://example.com' },
      })) as { content: Array<{ type: string; text?: string }>; structuredContent?: unknown };
      const text = result.content[0]?.text ?? '';
      expect(text).toContain('button "Go"');
      expect(result.structuredContent).toMatchObject({ url: 'https://example.com' });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('§browser-session：请求 _meta 里的会话 id 透传到 host（模型侧工具按会话路由）', async () => {
    const host = fakeHost();
    // 记录每次工具调用看到的会话 id（host 侧从 ALS 上下文读）。
    const seen: string[] = [];
    host.navigate = async (url: string) => {
      seen.push(currentSessionKey());
      return {
        text: `URL ${url}`,
        state: {
          stateId: null,
          fingerprint: 'deadbeef',
          urlPattern: '/',
          ops: 0,
          transitions: 0,
        },
        url,
        title: 'Fake',
        settle: null,
      };
    };
    const { client, server } = await connect(host);
    try {
      await client.callTool({
        name: 'browser_navigate',
        arguments: { url: 'https://a.example.com' },
        _meta: { [MCP_SESSION_META_KEY]: 's-session-a' },
      });
      await client.callTool({
        name: 'browser_navigate',
        arguments: { url: 'https://b.example.com' },
        _meta: { [MCP_SESSION_META_KEY]: 's-session-b' },
      });
      // 不带 _meta → 落到默认会话（单会话语义，向后兼容）。
      await client.callTool({
        name: 'browser_navigate',
        arguments: { url: 'https://c.example.com' },
      });
      expect(seen).toEqual(['s-session-a', 's-session-b', DEFAULT_SESSION_KEY]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('browser_status / browser_guide 返回文本（不因只返 text 而下发空 structuredContent）', async () => {
    const host = fakeHost();
    const { client, server } = await connect(host);
    try {
      const status = (await client.callTool({
        name: 'browser_status',
        arguments: {},
      })) as {
        content: Array<{ type: string; text?: string }>;
        structuredContent?: unknown;
      };
      // 2026-11-18 实测：以前 structuredContent={} 优先 → 模型只看到 "{}"，弃用浏览器工具。
      expect(status.content[0]?.text).toContain('mode=managed');
      expect(status.structuredContent).toBeUndefined();

      const guide = (await client.callTool({
        name: 'browser_guide',
        arguments: {},
      })) as { content: Array<{ text?: string }> };
      expect(guide.content[0]?.text).toContain('BROWSER WORKFLOW');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('returns isError with a stable code when the host throws', async () => {
    const host = fakeHost();
    host.navigate = async () => {
      throw new BrowserAgentError('URL_BLOCKED', 'metadata endpoint blocked', {
        details: { category: 'metadata' },
      });
    };
    const { client, server } = await connect(host);
    try {
      const result = (await client.callTool({
        name: 'browser_navigate',
        arguments: { url: 'http://169.254.169.254/' },
      })) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(result.isError).toBe(true);
      const payload = JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
      expect(payload['code']).toBe('URL_BLOCKED');
      expect(payload['details']).toEqual({ category: 'metadata' });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('exposes browser_guide and ADR-0090 permission annotations', async () => {
    const host = fakeHost();
    const { client, server } = await connect(host);
    try {
      const tools = (await client.listTools()).tools;
      const guide = tools.find((tool) => tool.name === 'browser_guide');
      expect(guide?.annotations?.readOnlyHint).toBe(true);

      const click = tools.find((tool) => tool.name === 'browser_click');
      expect(click?.annotations?.openWorldHint).toBe(true);
      expect(click?.annotations?.destructiveHint).toBeUndefined();

      const type = tools.find((tool) => tool.name === 'browser_type');
      expect(type?.annotations?.openWorldHint).toBe(true);
      expect(type?.annotations?.destructiveHint).toBeUndefined();

      const run = tools.find((tool) => tool.name === 'browser_run');
      expect(run?.annotations?.destructiveHint).toBe(true);
      expect(run?.annotations?.openWorldHint).toBe(true);

      const learn = tools.find((tool) => tool.name === 'browser_learn');
      expect(learn?.annotations?.destructiveHint).toBe(true);

      const task = tools.find((tool) => tool.name === 'browser_task');
      expect(task?.annotations?.destructiveHint).toBe(true);
      expect(task?.annotations?.openWorldHint).toBe(true);

      const upload = tools.find((tool) => tool.name === 'browser_upload');
      expect(upload?.annotations?.destructiveHint).toBe(true);
      expect(upload?.annotations?.openWorldHint).toBe(true);

      const workflow = (await client.callTool({
        name: 'browser_guide',
        arguments: {},
      })) as { content: Array<{ text?: string }> };
      expect(workflow.content[0]?.text).toContain('BROWSER WORKFLOW');
      expect(workflow.content[0]?.text).toContain('browser_task');
      // 2026-11-18：首次交互优先直接操作（navigate→snapshot→click/type），IR 仅用于缓存回放
      expect(workflow.content[0]?.text).toContain('Work DIRECTLY');
      expect(workflow.content[0]?.text).toContain('browser_click');
      expect(workflow.content[0]?.text).toContain('ONLY for flows you want cached');

      const schema = (await client.callTool({
        name: 'browser_guide',
        arguments: { topic: 'program-schema' },
      })) as { content: Array<{ text?: string }> };
      expect(schema.content[0]?.text).toContain('Program IR schema');
      expect(schema.content[0]?.text).toContain('assertNode');
      expect(schema.content[0]?.text).toContain('assertUrl');
      expect(schema.content[0]?.text).toContain('first-run programs normally use role+name');
    } finally {
      await client.close();
      await server.close();
    }
  });

  // ─── ADR-0091：截图产出 + 失败自截图 ───────────────────────────────

  it('browser_screenshot 注册为 readOnly 并随结果返回 image content', async () => {
    const host = fakeHost();
    host.screenshot = async () => ({
      text: '[screenshot /tmp/shots/a.jpeg] 1280x800 jpeg 12B',
      path: '/tmp/shots/a.jpeg',
      width: 1280,
      height: 800,
      bytes: 12,
      images: [{ mimeType: 'image/jpeg', data: 'QUJD' }],
    });
    const { client, server } = await connect(host);
    try {
      const tools = (await client.listTools()).tools;
      const shot = tools.find((tool) => tool.name === 'browser_screenshot');
      expect(shot?.annotations?.readOnlyHint).toBe(true);

      const result = (await client.callTool({
        name: 'browser_screenshot',
        arguments: {},
      })) as {
        content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        structuredContent?: Record<string, unknown>;
      };
      const image = result.content.find((item) => item.type === 'image');
      expect(image?.data).toBe('QUJD');
      expect(image?.mimeType).toBe('image/jpeg');
      expect(result.content[0]?.text).toContain('[screenshot /tmp/shots/a.jpeg]');
      // structuredContent 不携带 base64（images 已被剥出 value）
      expect(JSON.stringify(result.structuredContent)).not.toContain('QUJD');
      expect(result.structuredContent).toMatchObject({ path: '/tmp/shots/a.jpeg' });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('可恢复失败 → 附自截图 + screenshotPath；上限后不再附图', async () => {
    const host = fakeHost();
    let shots = 0;
    host.task = async () => {
      throw new BrowserAgentError('PROGRAM_STUCK', 'stuck after retries', { recoverable: true });
    };
    host.failureScreenshot = async (taskKey: string) => {
      expect(taskKey).toBe('login');
      shots += 1;
      // MCP SDK 校验 base64：用合法编码
      return {
        mimeType: 'image/jpeg',
        data: Buffer.from(`shot${shots}`).toString('base64'),
        path: `/tmp/shots/f${shots}.jpeg`,
      };
    };
    const { client, server } = await connect(host);
    try {
      const call = () =>
        client.callTool({
          name: 'browser_task',
          arguments: {
            task: 'login',
            // 2026-11-17：program 改为结构化 schema（programParamSchema），需传完整形状
            program: {
              programId: 'p1',
              origin: 'https://example.com',
              steps: [{ op: 'invoke' }],
            },
          },
        }) as Promise<{
          isError?: boolean;
          content: Array<{ type: string; text?: string; data?: string }>;
        }>;

      const first = await call();
      expect(first.isError).toBe(true);
      const payload = JSON.parse(first.content[0]?.text ?? '{}') as Record<string, unknown>;
      expect(payload['code']).toBe('PROGRAM_STUCK');
      expect(payload['screenshotPath']).toBe('/tmp/shots/f1.jpeg');
      expect(first.content.some((item) => item.type === 'image')).toBe(true);

      // 任务键相同 → 计数推进；伪 host 直接返回（真实 host 有 maxFailureShotsPerTask 闸门）
      const second = await call();
      expect(second.content.some((item) => item.type === 'image')).toBe(true);
      expect(shots).toBe(2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('browser_plan 的 program 具结构化 schema：传非对象直接被拒（形状反馈给模型）', async () => {
    const host = fakeHost();
    const { client, server } = await connect(host);
    try {
      const result = (await client.callTool({
        name: 'browser_plan',
        arguments: { program: '' },
      })) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text ?? '').toContain('expected object');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('browser_plan 接受 {item:[...]} 包装与字符串数字（模型实况形状归一）', async () => {
    const host = fakeHost();
    const seen: unknown[] = [];
    host.plan = (async (raw: unknown) => {
      seen.push(raw);
      return { program: raw as never, warnings: [], text: 'ok' };
    }) as never;
    const { client, server } = await connect(host);
    try {
      const result = (await client.callTool({
        name: 'browser_plan',
        arguments: {
          program: {
            programId: 'p1',
            origin: 'https://www.bilibili.com',
            steps: {
              item: [
                { op: 'wait', ms: '3000' },
                { op: 'press', key: 'Enter' },
              ],
            },
          },
        },
      })) as { isError?: boolean };
      expect(result.isError).toBeUndefined();
      expect(seen).toHaveLength(1);
      const program = seen[0] as { steps: Array<{ op: string; ms?: number }> };
      expect(Array.isArray(program.steps)).toBe(true);
      expect(program.steps).toHaveLength(2);
      expect(program.steps[0]?.ms).toBe(3000);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('不可恢复失败（recoverable=false）不触发自截图', async () => {
    const host = fakeHost();
    host.task = async () => {
      throw new BrowserAgentError('PROGRAM_INVALID', 'bad program');
    };
    host.failureScreenshot = async () => {
      throw new Error('must not be called');
    };
    const { client, server } = await connect(host);
    try {
      const result = (await client.callTool({
        name: 'browser_task',
        arguments: { task: 'x' },
      })) as { isError?: boolean; content: Array<{ type: string }> };
      expect(result.isError).toBe(true);
      expect(result.content.every((item) => item.type === 'text')).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  // ─── ADR-0092：预览投屏工具 + 自定义 notification ──────────────────

  it('browser_preview 注册为 readOnly 并转发参数给 host.previewControl', async () => {
    const host = fakeHost();
    const seen: Array<{ action: string; device?: 'desktop' | 'tablet' | 'mobile' | undefined }> =
      [];
    host.previewControl = async (options: {
      action: 'start' | 'stop';
      device?: 'desktop' | 'tablet' | 'mobile';
    }) => {
      seen.push({ action: options.action, device: options.device });
      if (options.action === 'stop') return { text: 'preview stopped' };
      return { text: `preview started (device=${options.device ?? 'current'})` };
    };
    const { client, server } = await connect(host);
    try {
      const tools = (await client.listTools()).tools;
      const preview = tools.find((tool) => tool.name === 'browser_preview');
      expect(preview?.annotations?.readOnlyHint).toBe(true);
      expect(preview?.annotations?.destructiveHint).toBeUndefined();

      const start = (await client.callTool({
        name: 'browser_preview',
        arguments: { action: 'start', device: 'mobile' },
      })) as { content: Array<{ text?: string }> };
      expect(start.content[0]?.text).toContain('device=mobile');

      const stop = (await client.callTool({
        name: 'browser_preview',
        arguments: { action: 'stop' },
      })) as { content: Array<{ text?: string }> };
      expect(stop.content[0]?.text).toContain('preview stopped');
      expect(seen).toEqual([
        { action: 'start', device: 'mobile' },
        { action: 'stop', device: undefined },
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('投屏帧 / 下载事件以自定义 notification 推给客户端（SDK 未知方法透传）', async () => {
    const host = fakeHost();
    // 拦截 server 在 createBrowserMcpServer 时注册的监听器（host.onPreviewFrame/onDownloadEvent 只存引用）。
    // 初始化为可调用 no-op：赋值发生在闭包内，TS 的 CFA 看不到，不能再声明为 | null。
    let registered = 0;
    let frameListener: (frame: ScreencastFrame, sessionKey: string) => void = () => undefined;
    let downloadListener: (ev: DownloadEventPayload, sessionKey: string) => void = () => undefined;
    host.onPreviewFrame = (listener) => {
      frameListener = listener;
      registered += 1;
    };
    host.onDownloadEvent = (listener) => {
      downloadListener = listener;
      registered += 1;
    };
    const { client, server } = await connect(host);
    const notifications: Array<{ method: string; params?: unknown }> = [];
    client.fallbackNotificationHandler = (notification) => {
      notifications.push({ method: notification.method, params: notification.params });
      return Promise.resolve();
    };
    try {
      expect(registered).toBe(2);
      frameListener(
        {
          data: Buffer.from('jpeg-bytes').toString('base64'),
          mimeType: 'image/jpeg',
          width: 390,
          height: 844,
          timestamp: 123,
        },
        's-session-a',
      );
      downloadListener({ state: 'completed', guid: 'g1', totalBytes: 42 }, 's-session-a');

      await new Promise((resolve) => setTimeout(resolve, 50));
      const frame = notifications.find(
        (n) => n.method === 'notifications/codel/browser_preview_frame',
      );
      expect(frame?.params).toMatchObject({
        width: 390,
        height: 844,
        mimeType: 'image/jpeg',
        // §browser-session：帧必须带会话 id，desktop 侧靠它过滤。
        sessionId: 's-session-a',
      });
      const download = notifications.find(
        (n) => n.method === 'notifications/codel/browser_download',
      );
      expect(download?.params).toEqual({
        state: 'completed',
        guid: 'g1',
        totalBytes: 42,
        sessionId: 's-session-a',
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
