import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ServerNotification } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { BrowserHost, FrameInfo } from '../host/browser-host.ts';
import { BrowserAgentError, isBrowserAgentError } from '../util/errors.ts';

type ToolResultContentItem =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

type ToolResult = {
  content: ToolResultContentItem[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** ADR-0091：从工具返回值里提取随附图片（host.screenshot 等返回 {text, images}）。 */
function extractValueImages(value: unknown): {
  images: Array<{ mimeType: string; data: string }>;
  value: unknown;
} {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { images: [], value };
  }
  const record = value as Record<string, unknown>;
  const raw = record['images'];
  if (
    raw === undefined ||
    !Array.isArray(raw) ||
    raw.every((i) => i === null || typeof i !== 'object')
  ) {
    return { images: [], value };
  }
  const images = raw.filter(
    (i): i is { mimeType: string; data: string } =>
      i !== null &&
      typeof i === 'object' &&
      typeof (i as { data?: unknown }).data === 'string' &&
      typeof (i as { mimeType?: unknown }).mimeType === 'string',
  );
  const rest = { ...record };
  delete rest['images'];
  return { images, value: rest };
}

/** ADR-0091：失败自截图的任务键（与 vision.maxFailureShotsPerTask 计数对齐）。 */
function visionTaskKeyFromArgs(name: string, args: unknown): string {
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    const a = args as Record<string, unknown>;
    for (const key of ['taskKey', 'task', 'url']) {
      const v = a[key];
      if (typeof v === 'string' && v.length > 0) return v.slice(0, 120);
    }
  }
  return name;
}

const BROWSER_WORKFLOW_TEXT = `BROWSER WORKFLOW (follow in order)
1. browser_status — confirm connection + learned origins.
2. browser_navigate {url} — returns a compact snapshot: element role/name, [eN] refs, ACTIONABLE flags.
3. FIRST RUN: synthesize the program directly from that snapshot using ref or role+name targets. No pre-learning is required — execution records states/transitions passively while it runs.
4. browser_plan {program} — fix every warning first. Bare {role, name} steps are first-run friendly; opId/stateId anchors (browser_memory inspect) make later replays more stable; refs are session-scoped only.
5. browser_task {task, taskKey?, program} — deterministic execution; success is cached so the same task replays next time with zero LLM (browser_run = execute once without cache).
6. Testing assertions: assertState / assertNode / assertUrl verify outcomes of each step; soft:true records a failure into the report without aborting the run.
7. On failure read {code, suggestion} — recoverable failures may carry a screenshot (screenshotPath + image) showing what the page actually looked like:
   - NO_KNOWN_PATH → browser_learn {url} is a LOCAL gap-filler for the missing region only (bounded BFS, skips destructive ops). It is NOT a prerequisite — most first-run programs never need it;
   - PROGRAM_STUCK → the same click changed nothing after bounded retries; snapshot the page and roll back to details.lastVerifiedStateId, then re-synthesize that step;
   - ORIGIN_MISMATCH → navigate to the program origin before running;
   - TRANSITION_MISMATCH / REPAIR_REQUIRED → browser_snapshot + browser_memory inspect, adjust the failing step, rerun.
   Do not invent selectors; do not add while/for.
Visual fallback: when the snapshot has no actionable nodes (canvas / WebGL / image captcha), call browser_screenshot to SEE the page instead of guessing selectors.
Uploads: only files under security.allowedUploadDirs may be attached via browser_upload.
Secrets: register with browser_vault {action:"register", origin, name, envVar}; use secretRef "{{NAME}}" in fill; never put plaintext in the program.`;

const BROWSER_PROGRAM_SCHEMA_TEXT = `Program IR schema
Program = { programId: string, origin: string, taskSignature?: string, steps: Step[] }
Step =
  | { op:"ensureState", targetState:string }
  | { op:"invoke", opId:string }
  | { op:"fill", opId:string, text?:string, secretRef?:string, clear?:boolean, submitKey?:string }
  | { op:"select", opId:string, value:string }
  | { op:"press", key:string }
  | { op:"scroll", deltaY:number, deltaX?:number }
  | { op:"wait", ms?:number, state?:string, timeoutMs?:number }
  | { op:"branch", condition:{state?:string,urlIncludes?:string,refExists?:string}, onFalse?:"continue"|"repair" }
  | { op:"assertState", targetState:string }
  | { op:"assertNode", ref?, role?, name?, nameIncludes?, exists?, checked?, hasValue?, visible?, minMatches?, maxMatches?, soft? }
  | { op:"assertUrl", includes?, equals?, soft? }
Rules:
- action steps (invoke/fill/select) accept either opId OR explicit targets (ref / role+name) from the current snapshot; first-run programs normally use role+name directly;
- opIds and stateIds must exist in browser_memory for the current origin when referenced;
- ref targets are session-scoped: they will not replay in a later session — prefer role+name in programs meant to be cached;
- assert steps verify outcomes for automated testing: assertNode checks element existence/state flags (checked/hasValue/visible/nameIncludes) and match counts, assertUrl checks the URL; soft:true records failures into the report without aborting;
- linear sequence + finite branch only (no while/for); max 40 steps by default;
- origin must match the current page; taskSignature is a stable intent key for caching.`;

export function createBrowserMcpServer(host: BrowserHost): McpServer {
  const server = new McpServer(
    { name: 'codel-browser-host', version: '0.1.0' },
    {
      instructions:
        'CodeL Browser Host：raw CDP 浏览器操作。先 browser_status / browser_memory，必要时 browser_learn；' +
        '任务执行优先走 browser_task（命中缓存时零 LLM 回放）；' +
        '用 browser_guide 获取工作流与程序 IR schema；browser_plan 校验后 browser_task/browser_run 确定性执行。' +
        '凭证只能通过 browser_vault 从环境变量注册。',
    },
  );

  // ADR-0092：投屏帧 / 下载事件 → 自定义 MCP notification（stdio 通知路由由 plugins 端透传；
  //   未识别通知的客户端必须忽略 —— MCP 规范向后兼容）。发送失败静默（面板是增强，不阻断）。
  host.onPreviewFrame((frame) => {
    void server.server
      .notification({
        method: 'notifications/codel/browser_preview_frame',
        params: {
          data: frame.data,
          mimeType: frame.mimeType,
          width: frame.width,
          height: frame.height,
          timestamp: frame.timestamp,
        },
      } as unknown as ServerNotification)
      .catch(() => undefined);
  });
  host.onDownloadEvent((ev) => {
    void server.server
      .notification({
        method: 'notifications/codel/browser_download',
        params: ev,
      } as unknown as ServerNotification)
      .catch(() => undefined);
  });

  register(server, host, {
    name: 'browser_preview',
    description:
      '预览面板控制（ADR-0092）：start=开启页面投屏（帧经通知推给桌面预览面板，不落盘）；stop=停止。device 预设会真实改变浏览器视口（desktop/tablet/mobile，测响应式布局用）——正在执行任务时切换会扰动程序坐标，任务运行中勿切。',
    schema: z.object({
      action: z.enum(['start', 'stop']),
      device: z.enum(['desktop', 'tablet', 'mobile']).optional(),
    }),
    annotations: { readOnlyHint: true },
    handler: (args) => host.previewControl(args),
  });

  register(server, host, {
    name: 'browser_guide',
    description:
      '返回浏览器任务标准工作流与程序 IR schema。首次浏览器任务或不确定如何合成程序时先调用。',
    schema: z.object({ topic: z.enum(['workflow', 'program-schema']).optional() }),
    annotations: { readOnlyHint: true },
    handler: async (args) => ({
      text: args.topic === 'program-schema' ? BROWSER_PROGRAM_SCHEMA_TEXT : BROWSER_WORKFLOW_TEXT,
    }),
  });

  register(server, host, {
    name: 'browser_task',
    description:
      '任务级入口：按 (origin, taskKey/taskSignature) 查程序缓存。命中 → 直接确定性回放（零 LLM）；未命中且提供 program → 校验执行并缓存；未命中且无 program → 返回合成指引。',
    schema: z.object({
      task: z.string().min(1).describe('自然语言任务描述，用于生成 taskSignature'),
      taskKey: z.string().optional().describe('显式稳定任务键；同一业务任务的多次执行建议显式提供'),
      program: z.unknown().optional().describe('首次合成时提供 Program IR；缓存命中时可省略'),
      mode: z
        .enum(['auto', 'synthesize'])
        .optional()
        .describe('synthesize=忽略缓存，用本次 program 重新执行并覆盖缓存'),
      origin: z.string().optional().describe('缺省取当前页面 origin'),
    }),
    annotations: { openWorldHint: true, destructiveHint: true },
    handler: async (args) => {
      const result = await host.task(args);
      return {
        decision: result.decision,
        ...(result.report === undefined ? {} : { report: result.report }),
        text: result.text,
      };
    },
  });

  register(server, host, {
    name: 'browser_screenshot',
    description:
      '截取当前页面（jpeg，clip 可选）。快照无语义节点时（canvas/验证码/图片渲染）用它“看”页面；失败自截图也会随可恢复错误返回。截图落盘 vision.artifactsDir，超限时仅返回路径。',
    schema: z.object({
      clip: z
        .object({
          x: z.number().min(0),
          y: z.number().min(0),
          width: z.number().min(1),
          height: z.number().min(1),
        })
        .optional()
        .describe('可选裁剪区域（视口坐标）；会被 vision.maxWidth/maxHeight 钳制'),
    }),
    annotations: { readOnlyHint: true },
    handler: (args) =>
      host.screenshot({
        ...(args.clip === undefined
          ? {}
          : {
              clip: {
                x: args.clip.x,
                y: args.clip.y,
                width: args.clip.width,
                height: args.clip.height,
              },
            }),
      }),
  });

  register(server, host, {
    name: 'browser_upload',
    description:
      '上传本地文件到 input[type=file]。文件必须位于 security.allowedUploadDirs 白名单内，否则直接拒绝。',
    schema: z.object({
      ref: z.string().optional(),
      opId: z.string().optional(),
      role: z.string().optional(),
      name: z.string().optional(),
      selector: z.string().optional(),
      frameId: z.string().optional(),
      files: z.array(z.string().min(1)).min(1).describe('本地文件绝对路径列表（白名单校验）'),
    }),
    annotations: { openWorldHint: true, destructiveHint: true },
    handler: (args) => host.upload(args),
  });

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
    // ADR-0090：单次点击属网络动作；程序级审批放在 browser_run，避免每次点击都弹审批。
    annotations: { openWorldHint: true },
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
    annotations: { openWorldHint: true },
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
      '局部补图工具（不是首次任务的前置）：当 ensureState 返回 NO_KNOWN_PATH 或需要稳定的跨页导航锚点时，对缺失区域做有界 BFS 探索补全状态机记忆。首次任务直接按 browser_snapshot 合成 role+name 步骤即可。默认跳过 destructive 操作；dryRun=true 只采集不执行。',
    schema: z.object({
      url: z.string().optional(),
      dryRun: z.boolean().optional(),
      maxDepth: z.number().int().nonnegative().optional(),
      maxStates: z.number().int().positive().optional(),
      maxActions: z.number().int().positive().optional(),
    }),
    annotations: { openWorldHint: true, destructiveHint: true },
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
        // ADR-0091：提取随附图片（{text, images} 形态），剩余字段走既有文本/结构化路径。
        const { images: rawImages, value: modelValue } = extractValueImages(value);
        const formatted = options.format ? options.format(modelValue) : formatValue(modelValue);
        const structured = toStructured(modelValue);
        const capped = rawImages.slice(0, host.config.vision.maxImagesPerResult);
        return {
          content: [
            { type: 'text', text: host.redactor.redact(formatted) },
            ...capped.map(
              (img): ToolResultContentItem => ({
                type: 'image',
                data: img.data,
                mimeType: img.mimeType,
              }),
            ),
          ],
          ...(structured === null
            ? {}
            : {
                structuredContent: host.redactor.redactDeep(structured) as Record<string, unknown>,
              }),
        };
      } catch (error) {
        const isAgentError = isBrowserAgentError(error);
        const payload = isAgentError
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
        // ADR-0091：可恢复失败 → 自截图（每任务键 ≤maxFailureShotsPerTask）。
        //   截图失败静默跳过 —— 它是修复信号，不能成为新的失败源。
        let shot: { mimeType: string; data: string; path: string } | null = null;
        if (isAgentError && error.recoverable && host.config.vision.onFailure) {
          try {
            shot = await host.failureScreenshot(visionTaskKeyFromArgs(options.name, args));
          } catch {
            shot = null;
          }
        }
        const withShot = shot === null ? payload : { ...payload, screenshotPath: shot.path };
        const redacted = host.redactor.redactDeep(withShot);
        return {
          isError: true,
          content: [
            { type: 'text', text: JSON.stringify(redacted) },
            ...(shot === null
              ? []
              : [
                  {
                    type: 'image',
                    data: shot.data,
                    mimeType: shot.mimeType,
                  } satisfies ToolResultContentItem,
                ]),
          ],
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
