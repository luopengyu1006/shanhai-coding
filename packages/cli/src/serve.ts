// §19 M5-20 — `shanhai serve`：本地 HTTP REST 服务面
//
// 为什么需要：
//   用户要在**别的程序**里定时调用 codeL 处理任务（cron / CI / 自己的调度器）。
//   现有对外通道只有 `remote`（飞书，人机交互）与 `daemon`（内核 cron 调度），
//   都不是「任意程序可编程调用」的通用面。本模块补上这一层：
//
//   POST /run          提交一次任务 → 202 + { runId }
//   GET  /runs/{id}    查询任务状态与结果
//   GET  /health       健康检查（探活）
//   GET  /runs         列出近期任务
//
// 设计取舍：
//   · 每个任务用**独立子进程**跑 `shanhai run --format ndjson`，
//     解析 ndjson 事件流拿结果。理由：
//       1) 隔离 —— 一个任务崩溃不影响服务，也不污染共享 runtime 状态；
//       2) 不必改 executeRun 的 stdout 契约（它被 AgentHub 等既有调用方依赖）；
//       3) 能力自动对齐 —— 子进程走的就是 CLI 那条装配路径（skills + MCP），
//          与用户在终端/桌面输入框里发指令是同一套工具集。
//   · 默认只监听 127.0.0.1（本地服务面，不对外暴露）。
//   · 可选 token 鉴权（--token / SHANHAI_SERVE_TOKEN）。
//
// 常驻：serve 走 daemon-lifecycle 的 markDaemonRunning（main.ts 据此不 process.exit）。

import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface ServeOptions {
  /** 监听地址（默认 127.0.0.1；0.0.0.0 需显式指定） */
  host: string;
  /** 监听端口（0 = 由系统分配） */
  port: number;
  /** 默认工作区（请求未指定时用） */
  workspace: string;
  /** 默认 dataDir */
  dataDir: string;
  /** 鉴权 token（null = 不鉴权，仅建议本机使用） */
  token: string | null;
  /** 透传给子进程的 headless 权限模式 */
  permissionMode?: 'strict' | 'balanced' | 'open';
  /** 透传给子进程的 YOLO 开关 */
  yolo: boolean;
  /** 注入依赖（测试用） */
  deps?: ServeDeps;
}

export interface ServeDeps {
  /** 启动一个 CLI 子进程；默认用当前入口路径 */
  spawnRun?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** 当前 CLI 入口路径（用于 spawn）；默认 process.argv[1] */
  entryPath?: string;
  /** Node 可执行路径；默认 process.execPath */
  execPath?: string;
}

export type ServeRunStatus = 'running' | 'completed' | 'failed' | 'interrupted' | 'budget_exceeded';

export interface ServeRunRecord {
  runId: string;
  status: ServeRunStatus;
  /** 工作区 */
  workspace: string;
  /** 原始提示词 */
  prompt: string;
  createdAt: string;
  finishedAt: string | null;
  /** 会话 id（子进程完成后才有） */
  sessionId: string | null;
  /** 模型输出正文 */
  text: string;
  toolCallCount: number;
  /** 子进程退出码 */
  exitCode: number | null;
  /** 错误信息（失败时） */
  error: string | null;
  /** 原始 ndjson 事件（截断到 maxEvents 条） */
  events: Array<{ kind: string; ts: number; data: unknown }>;
}

const MAX_EVENTS_PER_RUN = 500;
const MAX_BODY_BYTES = 1_000_000;

interface RunRequestBody {
  prompt: string;
  workspace?: string;
  sessionId?: string;
  dataDir?: string;
}

export interface ServeHandle {
  server: Server;
  /** 实际监听端口（port=0 时由系统分配） */
  port: number;
  close: () => Promise<void>;
}

/** 创建一个 run 记录（新任务，状态 running）。 */
export function createRunRecord(prompt: string, workspace: string): ServeRunRecord {
  return {
    runId: randomUUID(),
    status: 'running',
    workspace,
    prompt,
    createdAt: new Date().toISOString(),
    finishedAt: null,
    sessionId: null,
    text: '',
    toolCallCount: 0,
    exitCode: null,
    error: null,
    events: [],
  };
}

/** 把子进程的 ndjson 输出解析进 run 记录。 */
export function applyNdjsonLine(record: ServeRunRecord, line: string): void {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let event: { kind?: unknown; ts?: unknown; data?: unknown };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null) return;
    event = parsed as { kind?: unknown; ts?: unknown; data?: unknown };
  } catch {
    return;
  }
  const kind = typeof event.kind === 'string' ? event.kind : 'unknown';
  const ts = typeof event.ts === 'number' ? event.ts : Date.now();
  record.events.push({ kind, ts, data: event.data ?? null });
  if (record.events.length > MAX_EVENTS_PER_RUN) {
    record.events.splice(0, record.events.length - MAX_EVENTS_PER_RUN);
  }

  if (kind === 'run.summary') {
    const d = (event.data ?? {}) as {
      sessionId?: unknown;
      text?: unknown;
      toolCallCount?: unknown;
      outcome?: { status?: unknown };
    };
    if (typeof d.sessionId === 'string') record.sessionId = d.sessionId;
    if (typeof d.text === 'string') record.text = d.text;
    if (typeof d.toolCallCount === 'number') record.toolCallCount = d.toolCallCount;
    const status = d.outcome?.status;
    if (typeof status === 'string') {
      record.status = mapOutcomeStatus(status);
    }
    return;
  }

  // 文本增量：run.summary 未到达前也累积一份，便于「还在跑」时看到部分输出。
  if (kind === 'text.delta') {
    const d = (event.data ?? {}) as { text?: unknown };
    if (typeof d.text === 'string') record.text += d.text;
  }
}

export function mapOutcomeStatus(status: string): ServeRunStatus {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'budget_exceeded':
      return 'budget_exceeded';
    case 'interrupted':
    case 'rejected':
      return 'interrupted';
    default:
      return 'failed';
  }
}

/** 读请求体（限长）。 */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function unauthorized(res: ServerResponse): void {
  sendJson(res, 401, { error: 'unauthorized', message: 'missing or invalid X-Shanhai-Token' });
}

/**
 * 启动 serve 服务。
 *
 * 返回的 handle.close() 会停止监听并等待在途任务收尾（不杀子进程 —— 由调用方决定）。
 */
export async function startServeServer(opts: ServeOptions): Promise<ServeHandle> {
  const runs = new Map<string, ServeRunRecord>();
  const deps = opts.deps ?? {};
  const entryPath = deps.entryPath ?? process.argv[1];
  const execPath = deps.execPath ?? process.execPath;

  //   entryPath 必须在定义闭包前收窄（TS 不会把后面的 throw 传播进闭包）。
  if (entryPath === undefined) {
    throw new Error('cannot resolve CLI entry path (process.argv[1] is undefined)');
  }

  const spawnRun =
    deps.spawnRun ??
    ((args: string[], env: NodeJS.ProcessEnv): ChildProcess =>
      spawn(execPath, [entryPath, ...args], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }));

  const runChild = (record: ServeRunRecord, body: RunRequestBody): void => {
    const args = [
      'run',
      //   prompt 是位置参数（`shanhai run "<prompt>"`）—— 必须放在 flags 之前。
      body.prompt,
      '--workspace',
      body.workspace ?? opts.workspace,
      '--data-dir',
      body.dataDir ?? opts.dataDir,
      '--format',
      'ndjson',
    ];
    if (body.sessionId !== undefined) args.push('--session-id', body.sessionId);
    if (opts.yolo) args.push('--yolo');
    if (opts.permissionMode !== undefined) args.push('--permission-mode', opts.permissionMode);

    let stderr = '';
    let child: ChildProcess;
    try {
      child = spawnRun(args, { ...process.env });
    } catch (e) {
      record.status = 'failed';
      record.error = `failed to spawn CLI: ${(e as Error).message}`;
      record.finishedAt = new Date().toISOString();
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) applyNdjsonLine(record, line);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.on('error', (e: Error) => {
      record.status = 'failed';
      record.error = e.message;
      record.finishedAt = new Date().toISOString();
    });
    child.on('close', (code: number | null) => {
      record.exitCode = code;
      record.finishedAt = new Date().toISOString();
      if (record.status === 'running') {
        // 子进程结束但没收到 run.summary → 按退出码判定。
        record.status = code === 0 ? 'completed' : 'failed';
      }
      if (record.status !== 'completed' && record.error === null) {
        record.error = stderr.trim().length > 0 ? stderr.trim() : `CLI exited with code ${code}`;
      }
    });
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async (): Promise<void> => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const path = url.pathname;

      // 鉴权：配置了 token 时要求请求头带上（不配置 = 仅本机使用，不鉴权）。
      if (opts.token !== null) {
        const provided = req.headers['x-shanhai-token'];
        if (provided !== opts.token) {
          unauthorized(res);
          return;
        }
      }

      if (req.method === 'GET' && path === '/health') {
        sendJson(res, 200, {
          status: 'ok',
          service: 'shanhai-serve',
          runs: runs.size,
          workspace: opts.workspace,
          dataDir: opts.dataDir,
        });
        return;
      }

      if (req.method === 'GET' && path === '/runs') {
        const list = [...runs.values()]
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
          .map((r) => ({
            runId: r.runId,
            status: r.status,
            workspace: r.workspace,
            createdAt: r.createdAt,
            finishedAt: r.finishedAt,
            sessionId: r.sessionId,
            toolCallCount: r.toolCallCount,
          }));
        sendJson(res, 200, { runs: list });
        return;
      }

      const runMatch = /^\/runs\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && runMatch !== null) {
        const record = runs.get(runMatch[1] ?? '');
        if (record === undefined) {
          sendJson(res, 404, { error: 'not_found', message: 'unknown runId' });
          return;
        }
        sendJson(res, 200, record);
        return;
      }

      if (req.method === 'POST' && path === '/run') {
        let body: RunRequestBody;
        try {
          const raw = await readBody(req);
          const parsed: unknown = raw.length === 0 ? {} : JSON.parse(raw);
          if (typeof parsed !== 'object' || parsed === null)
            throw new Error('body must be a JSON object');
          body = parsed as RunRequestBody;
        } catch (e) {
          sendJson(res, 400, { error: 'bad_request', message: (e as Error).message });
          return;
        }
        if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
          sendJson(res, 400, { error: 'bad_request', message: 'prompt is required' });
          return;
        }
        const workspace = body.workspace ?? opts.workspace;
        const record = createRunRecord(body.prompt, workspace);
        runs.set(record.runId, record);
        // 后台执行：立即返回 202，调用方轮询 GET /runs/{id}。
        void Promise.resolve().then(() => runChild(record, { ...body, workspace }));
        sendJson(res, 202, { runId: record.runId, status: record.status });
        return;
      }

      sendJson(res, 404, {
        error: 'not_found',
        message: `no route for ${req.method ?? 'GET'} ${path}`,
        routes: ['POST /run', 'GET /runs/{id}', 'GET /runs', 'GET /health'],
      });
    })().catch((e: unknown) => {
      sendJson(res, 500, { error: 'internal', message: (e as Error).message });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : opts.port;

  return {
    server,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
