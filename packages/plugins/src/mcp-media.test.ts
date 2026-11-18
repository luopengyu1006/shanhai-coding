/**
 * ADR-0091 — MCP 工具结果媒体（图片）提取与透传。
 *   parseMcpCallResult：structuredContent/文本兜底/图片提取/isError → McpToolError(带 media)。
 *   McpBridge：buildTool.execute 的 Ok/Err 双分支 media 透传（失败自截图走 Err）。
 */
import type { McpServerConfig, Tool, ToolExecutionContext } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { McpBridge, type McpTransportAdapter } from './mcp-bridge.ts';
import { McpToolError, parseMcpCallResult } from './mcp-media.ts';

const IMG = { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' };

describe('parseMcpCallResult（ADR-0091）', () => {
  it('文本优先为 value（浏览器快照节点清单在 text 里）；image content 提取为 media', () => {
    const out = parseMcpCallResult('srv', 'shot', {
      structuredContent: { path: '/tmp/a.jpeg' },
      content: [{ type: 'text', text: 'unused' }, IMG],
    });
    expect(out.value).toBe('unused');
    expect(out.media).toEqual([{ mimeType: 'image/jpeg', data: 'QUJD' }]);
  });

  it('无文本 → structuredContent 作为 value（旧语义保留）', () => {
    const out = parseMcpCallResult('srv', 't', {
      structuredContent: { ok: true },
      content: [IMG],
    });
    expect(out.value).toEqual({ ok: true });
  });

  it('无 structuredContent → 文本拼接为 value；畸形图片项被跳过', () => {
    const out = parseMcpCallResult('srv', 't', {
      content: [
        { type: 'text', text: 'line1' },
        { type: 'text', text: 'line2' },
        { type: 'image', data: '' }, // 畸形：data 空 → 跳过
        { type: 'image' }, // 畸形：无 data → 跳过
      ],
    });
    expect(out.value).toBe('line1\nline2');
    expect(out.media).toEqual([]);
  });

  it('文本为空 → 原始 content 数组兜底（与旧 callTool 语义一致）', () => {
    const out = parseMcpCallResult('srv', 't', { content: [IMG] });
    expect(out.value).toEqual([IMG]);
    expect(out.media).toEqual([{ mimeType: 'image/jpeg', data: 'QUJD' }]);
  });

  it('isError → 抛 McpToolError，media + structured payload 不丢', () => {
    expect.hasAssertions();
    try {
      parseMcpCallResult('srv', 'shot', {
        isError: true,
        structuredContent: { code: 'PROGRAM_STUCK' },
        content: [{ type: 'text', text: 'stuck' }, IMG],
      });
    } catch (e) {
      const err = e as McpToolError;
      expect(err).toBeInstanceOf(McpToolError);
      expect(err.message).toContain('mcp tool srv:shot failed: stuck');
      expect(err.media).toEqual([{ mimeType: 'image/jpeg', data: 'QUJD' }]);
      expect(err.payload).toEqual({ code: 'PROGRAM_STUCK' });
    }
  });
});

describe('McpBridge tool 适配器 media 透传（ADR-0091）', () => {
  function makeRegistry() {
    const map = new Map<string, Tool>();
    return {
      register(tool: Tool, opts: { replace?: boolean } = {}): void {
        if (!opts.replace && map.has(tool.manifest.name)) {
          throw new Error(`duplicate: ${tool.manifest.name}`);
        }
        map.set(tool.manifest.name, tool);
      },
      unregister(name: string): void {
        map.delete(name);
      },
      get(name: string): Tool | undefined {
        return map.get(name);
      },
    };
  }

  function ctx(): ToolExecutionContext {
    return {
      sessionId: 's',
      runId: 'r',
      toolCallId: 't',
      workspaceRoot: process.cwd(),
      signal: new AbortController().signal,
      services: {} as never,
      emit: () => undefined,
      requestPermission: async () => undefined,
      logger: {} as never,
      budget: { remainingTokens: 0, remainingMs: 0 },
      startTime: Date.now(),
    } as never;
  }

  const CFG: McpServerConfig = {
    id: 'srv',
    transport: 'stdio',
    command: 'noop',
    args: [],
    enabled: true,
    timeoutMs: 1000,
    autoApprove: false,
  };

  function fakeAdapter(result: unknown, opts: { withMedia?: boolean } = {}): McpTransportAdapter {
    const base: McpTransportAdapter = {
      kind: 'stdio',
      async start() {},
      async stop() {},
      async listTools() {
        return [{ name: 'shot', hints: { readOnlyHint: true } }];
      },
      async listResources() {
        return [];
      },
      async listPrompts() {
        return [];
      },
      async callTool() {
        return result;
      },
      status: () => 'connected',
      startedAt: () => '1970-01-01T00:00:00.000Z',
      errorMessage: () => undefined,
    };
    if (opts.withMedia === false) return base;
    return {
      ...base,
      callToolWithMedia: async () => parseMcpCallResult('srv', 'shot', result as never),
    };
  }

  async function execWith(adapter: McpTransportAdapter): Promise<unknown> {
    const bridge = new McpBridge({ transportFactory: () => adapter });
    const conn = await bridge.connect(CFG);
    expect(conn.status).toBe('connected');
    const reg = makeRegistry();
    bridge.attachToRegistry(reg);
    const tool = reg.get('mcp__srv__shot');
    if (!tool) throw new Error('test setup: shot tool not registered');
    return tool.execute({}, ctx());
  }

  it('成功结果：Ok.value + Ok.media（图片不进 value 文本）', async () => {
    const out = (await execWith(
      fakeAdapter({
        structuredContent: { path: '/tmp/a.jpeg' },
        content: [IMG],
      }),
    )) as { ok: true; value: unknown; media?: Array<{ mimeType: string; data: string }> };
    expect(out.ok).toBe(true);
    expect(out.value).toEqual({ path: '/tmp/a.jpeg' });
    expect(out.media).toEqual([{ mimeType: 'image/jpeg', data: 'QUJD' }]);
  });

  it('isError 结果：Err.media 携带失败自截图（不只丢文本）', async () => {
    const out = (await execWith(
      fakeAdapter({
        isError: true,
        structuredContent: { code: 'PROGRAM_STUCK' },
        content: [{ type: 'text', text: 'stuck after retries' }, IMG],
      }),
    )) as {
      ok: false;
      error: Error;
      media?: Array<{ mimeType: string; data: string }>;
    };
    expect(out.ok).toBe(false);
    expect(out.error).toBeInstanceOf(McpToolError);
    expect(out.error.message).toContain('stuck after retries');
    expect(out.media).toEqual([{ mimeType: 'image/jpeg', data: 'QUJD' }]);
  });

  it('适配器未实现 callToolWithMedia → 退回 callTool，无 media 字段（显式无图）', async () => {
    const legacyResult = { structuredContent: { legacy: true }, content: [] };
    const out = (await execWith(fakeAdapter(legacyResult, { withMedia: false }))) as {
      ok: true;
      value: unknown;
      media?: unknown[];
    };
    expect(out.ok).toBe(true);
    // 退回旧 callTool：value 原样透传（旧适配器自行负责解析），media 不伪造
    expect(out.value).toEqual(legacyResult);
    expect(out.media).toBeUndefined();
  });
});
