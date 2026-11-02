import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { BrowserHost, FrameInfo } from '../host/browser-host.ts';
import { BrowserAgentError, isBrowserAgentError } from '../util/errors.ts';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export function createBrowserMcpServer(host: BrowserHost): McpServer {
  const server = new McpServer(
    { name: 'codel-browser-host', version: '0.1.0' },
    {
      instructions:
        'CodeL Browser Host：raw CDP 浏览器操作。先 browser_navigate，再 browser_snapshot 获取 ref；' +
        'browser_learn 学习站点状态机，browser_run 确定性执行程序 IR；凭证只能通过 browser_vault 从环境变量注册。',
    },
  );

  register(server, host, {
    name: 'browser_navigate',
    description: '导航到 URL，返回页面紧凑语义快照。URL 会经过安全策略校验。',
    schema: z.object({ url: z.string().min(1) }),
    annotations: { openWorldHint: true },
    handler: (args) => host.navigate(args.url),
  });

  register(server, host, {
    name: 'browser_snapshot',
    description:
      '获取页面紧凑快照。包含元素 role/name、视口坐标、ACTIONABLE/NOT_ACTIONABLE 判定与 [eN] ref。',
    schema: z.object({
      full: z.boolean().optional().describe('true=完整快照；false=与上次快照的语义增量'),
      frameId: z.string().optional().describe('OOPIF frame targetId；先调用 browser_frames'),
      maxNodes: z.number().int().positive().optional(),
    }),
    annotations: { readOnlyHint: true },
    handler: (args) => host.snapshot(args),
  });

  register(server, host, {
    name: 'browser_click',
    description:
      '点击元素。优先用快照 ref；也可用 opId（状态机记忆锚点）或 role+name。动作后返回增量与状态。',
    schema: z.object({
      ref: z.string().optional(),
      opId: z.string().optional(),
      role: z.string().optional(),
      name: z.string().optional(),
      selector: z.string().optional().describe('role+name 多匹配时的消歧 CSS 片段'),
      frameId: z.string().optional(),
    }),
    annotations: { openWorldHint: true, destructiveHint: true },
    handler: (args) => host.click(args),
  });

  register(server, host, {
    name: 'browser_type',
    description:
      '在文本控件中逐字符输入（默认先清空）。凭证不要用本工具，改用含 secretRef 的 browser_run。',
    schema: z.object({
      ref: z.string().optional(),
      opId: z.string().optional(),
      role: z.string().optional(),
      name: z.string().optional(),
      selector: z.string().optional(),
      frameId: z.string().optional(),
      text: z.string(),
      submitKey: z.string().optional().describe('输入后按下的键，如 Enter'),
      clear: z.boolean().optional(),
    }),
    annotations: { openWorldHint: true, destructiveHint: true },
    handler: (args) => host.type(args),
  });

  register(server, host, {
    name: 'browser_press',
    description: '发送按键（Enter/Tab/Escape/Backspace/ArrowDown 等）。',
    schema: z.object({ key: z.string().min(1) }),
    annotations: { openWorldHint: true },
    handler: (args) => host.press(args.key),
  });

  register(server, host, {
    name: 'browser_scroll',
    description: '在视口中心滚动页面。',
    schema: z.object({
      deltaY: z.number(),
      deltaX: z.number().optional(),
    }),
    handler: (args) => host.scroll(args.deltaX ?? 0, args.deltaY),
  });

  register(server, host, {
    name: 'browser_wait',
    description: '等待毫秒数，或等待页面到达某个已学习的 stateId。',
    schema: z.object({
      ms: z.number().int().nonnegative().optional(),
      state: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
    }),
    handler: (args) => host.wait(args),
  });

  register(server, host, {
    name: 'browser_learn',
    description:
      '在独立标签页中做有界 BFS 探索，补充状态机记忆。默认跳过 destructive 操作；dryRun=true 只采集不执行。',
    schema: z.object({
      url: z.string().optional(),
      dryRun: z.boolean().optional(),
      maxDepth: z.number().int().nonnegative().optional(),
      maxStates: z.number().int().positive().optional(),
      maxActions: z.number().int().positive().optional(),
    }),
    annotations: { openWorldHint: true },
    handler: (args) => host.learn(args),
  });

  register(server, host, {
    name: 'browser_frames',
    description: '列出已 attach 的 OOPIF frame（cross-origin iframe）。同源 iframe 不会单独列出。',
    schema: z.object({}),
    annotations: { readOnlyHint: true },
    handler: async () => ({ frames: host.listFrames() }),
    format: (value) => {
      const frames = (value as { frames: FrameInfo[] }).frames;
      if (frames.length === 0) return 'no OOPIF frames attached';
      return frames.map((frame) => `${frame.targetId} ${frame.url}`).join('\n');
    },
  });

  register(server, host, {
    name: 'browser_plan',
    description:
      '校验程序 IR（不执行）。程序只能引用记忆中的 opId/stateId，或显式 ref/role+name；不生成 while/for。',
    schema: z.object({
      program: z.unknown(),
      origin: z.string().optional(),
    }),
    annotations: { readOnlyHint: true },
    handler: async (args) => {
      const result = await host.plan(
        args.program,
        args.origin === undefined ? {} : { origin: args.origin },
      );
      return { program: result.program, warnings: result.warnings, text: result.text };
    },
  });

  register(server, host, {
    name: 'browser_run',
    description:
      '确定性执行程序 IR。执行期间不调用 LLM；失败返回结构化 code/suggestion，供上层修复或补图。',
    schema: z.object({ program: z.unknown() }),
    annotations: { openWorldHint: true, destructiveHint: true },
    handler: async (args) => {
      const result = await host.runProgram(args.program);
      return { report: result.report, text: result.text };
    },
  });

  register(server, host, {
    name: 'browser_memory',
    description: '查看/列出/清除 per-origin 状态机记忆。inspect 返回状态与 opId 列表。',
    schema: z.object({
      action: z.enum(['inspect', 'list', 'clear']),
      origin: z.string().optional(),
    }),
    handler: (args) => host.memoryAction(args),
  });

  register(server, host, {
    name: 'browser_vault',
    description:
      '凭证 Vault。register 只接受 envVar（从环境变量读取），绝不接受明文值；list 只返回键名，不返回值。',
    schema: z.object({
      action: z.enum(['register', 'list', 'delete']),
      origin: z.string().optional(),
      name: z.string().optional(),
      envVar: z.string().optional(),
    }),
    annotations: { destructiveHint: true },
    handler: async (args) => {
      const result = await host.vaultAction(args);
      return {
        ...(result.entries === undefined ? {} : { entries: result.entries }),
        text: result.text,
      };
    },
  });

  register(server, host, {
    name: 'browser_status',
    description: '浏览器连接、当前页面、已学习记忆数量与 OOPIF frame 状态。',
    schema: z.object({}),
    annotations: { readOnlyHint: true },
    handler: async () => ({ text: await host.status() }),
  });

  return server;
}

interface RegisterOptions<TArgs> {
  name: string;
  description: string;
  schema: z.ZodType<TArgs>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
    idempotentHint?: boolean;
  };
  handler: (args: TArgs) => Promise<unknown>;
  format?: (value: unknown) => string;
}

function register<TArgs>(
  server: McpServer,
  host: BrowserHost,
  options: RegisterOptions<TArgs>,
): void {
  server.registerTool(
    options.name,
    {
      description: options.description,
      inputSchema: options.schema,
      ...(options.annotations === undefined ? {} : { annotations: options.annotations }),
    },
    async (args: TArgs): Promise<ToolResult> => {
      try {
        const value = await options.handler(args);
        const formatted = options.format ? options.format(value) : formatValue(value);
        const structured = toStructured(value);
        return {
          content: [{ type: 'text', text: host.redactor.redact(formatted) }],
          ...(structured === null
            ? {}
            : {
                structuredContent: host.redactor.redactDeep(structured) as Record<string, unknown>,
              }),
        };
      } catch (error) {
        const payload = isBrowserAgentError(error)
          ? {
              code: error.code,
              message: error.message,
              recoverable: error.recoverable,
              ...(error.details === undefined ? {} : { details: error.details }),
            }
          : {
              code: 'CDP_ERROR',
              message: error instanceof Error ? error.message : String(error),
              recoverable: false,
            };
        const redacted = host.redactor.redactDeep(payload);
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(redacted) }],
          structuredContent: redacted as Record<string, unknown>,
        };
      }
    },
  );
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (isToolOutput(value)) return value.text;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record['text'] === 'string') return record['text'];
    return JSON.stringify(value, null, 2);
  }
  return String(value);
}

function isToolOutput(value: unknown): value is { text: string } {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { text?: unknown }).text === 'string'
  );
}

function toStructured(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object') return null;
  if (isToolOutput(value)) {
    const record = { ...(value as Record<string, unknown>) };
    delete record['text'];
    return record;
  }
  return value as Record<string, unknown>;
}

export async function startStdioServer(host: BrowserHost): Promise<McpServer> {
  const server = createBrowserMcpServer(host);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

/** 供 CLI/测试引用，避免误用 `${}` 模板导致 MCP 协议污染。 */
export function assertHostStartup(host: BrowserHost | null): asserts host is BrowserHost {
  if (host === null) throw new BrowserAgentError('CDP_CONNECT_FAILED', 'BrowserHost 未初始化');
}
