import {
  type AuthorizeRequest,
  asCheckpointId,
  canonicalStringify,
  type PermissionDecision,
  type PermissionDetail,
  type SnapshotPort,
  type Tool,
  type ToolCallRecord,
  type ToolErrorCode,
  type ToolErrorPayload,
  type ToolExecutionContext,
} from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';

// §11.5 的 SnapshotPort 唯一权威定义在 contracts；此处仅转发，避免双份定义漂移。
export type { SnapshotPort };

export interface ToolPipelineHooks {
  before?(ctx: ToolExecutionContext, args: unknown): Promise<void> | void;
  after?(ctx: ToolExecutionContext, result: unknown): Promise<void> | void;
}

export interface AuthorizeAdapter {
  authorize(
    req: AuthorizeRequest,
  ): Promise<
    | { allowed: true }
    | { allowed: 'ask'; request: PermissionDetail }
    | { allowed: false; reason: string }
  >;
}

export interface PipelineOptions {
  hooks?: ToolPipelineHooks;
  authorize: AuthorizeAdapter;
  snapshot: SnapshotPort;
  artifactWriter?: (
    ctx: ToolExecutionContext,
    content: string,
  ) => Promise<{
    artifactId: string;
    uri: string;
    preview: string;
    summary: string;
    totalBytes: number;
  }>;
  requestPermissionDecision?: (detail: PermissionDetail) => Promise<PermissionDecision>;
}

export interface PipelineInput {
  tool: Tool;
  args: unknown;
  ctx: ToolExecutionContext;
}

export interface PipelineOutput {
  status: 'ok' | 'failed' | 'denied' | 'aborted';
  value?: unknown;
  /**
   * 结构化错误。toolErrorCode / nextAction / suggestedTool 来自 tools-builtin 塞进
   * ShanhaiError.details.toolError 的 ToolErrorPayload（§19 M5-?）；过去 pipeline 只
   * 提 message 一行，导致 LLM 看不到「下一步该改用什么 / 不要再重试」——模型反复盲调
   * 同一工具浪费 token。这里把整个 payload 提到顶层。
   */
  error?: {
    code: string;
    message: string;
    toolErrorCode?: ToolErrorCode;
    retryable?: boolean;
    nextAction?: string;
    suggestedTool?: string;
    details?: Record<string, unknown>;
  };
  artifactRef?: { artifactId: string; summary: string; preview: string; totalBytes: number };
  snapshotId?: string;
  durationMs: number;
  record: ToolCallRecord;
}

export class ToolPipeline {
  constructor(private readonly opts: PipelineOptions) {}

  async run(input: PipelineInput): Promise<PipelineOutput> {
    const start = Date.now();
    const validate = input.tool.validate(input.args);
    if (!validate.ok) {
      return this.fail(input, 'E_TOOL_VALIDATION', validate.error.message, start);
    }

    const detail: PermissionDetail = {
      toolName: input.tool.manifest.name,
      tool: input.tool.manifest.name,
      tier: input.tool.manifest.permission,
      argsSummary: summarizeArgs(input.args),
      args: input.args as Record<string, unknown>,
    };

    const denied = await this.checkPermission(input, detail, start);
    if (denied) return denied;

    if (input.ctx.signal.aborted) return this.abort(input, start);

    const snapshotId = await this.capturePreSnapshot(input);

    if (this.opts.hooks?.before) {
      await this.opts.hooks.before(input.ctx, input.args);
    }

    const executed = await this.executeTool(input, start);
    if (!executed.ok) return executed.output;
    const result = executed.value;

    if (result === ABORTED) {
      return this.abort(input, start);
    }
    if (this.opts.hooks?.after) {
      await this.opts.hooks.after(input.ctx, result);
    }

    // M1-11 Tool 协议：run/execute 返回 ToolResult 信封（{ok,value} | {ok:false,error}）
    const unwrapped = unwrapToolResult(result);
    if (!unwrapped.ok) {
      return this.fail(
        input,
        'E_TOOL_EXECUTION',
        unwrapped.message,
        start,
        'failed',
        unwrapped.toolError,
      );
    }
    const value = unwrapped.value;

    const artifactRef = await this.externalizeValue(input, value);

    return this.successOutput(input, value, artifactRef, snapshotId, start);
  }

  private async checkPermission(
    input: PipelineInput,
    detail: PermissionDetail,
    start: number,
  ): Promise<PipelineOutput | null> {
    const authResult = await this.opts.authorize.authorize({ detail });
    if (authResult.allowed === false) {
      return this.fail(input, 'E_PERMISSION_DENIED', authResult.reason, start, 'denied');
    }
    if (authResult.allowed === 'ask') {
      if (!this.opts.requestPermissionDecision) {
        return this.fail(
          input,
          'E_PERMISSION_REQUIRED',
          'no permission resolver provided',
          start,
          'denied',
        );
      }
      const decision = await this.opts.requestPermissionDecision(authResult.request);
      if (decision.effect === 'deny') {
        return this.fail(input, 'E_PERMISSION_DENIED', 'denied by user', start, 'denied');
      }
    }
    return null;
  }

  private async capturePreSnapshot(input: PipelineInput): Promise<string | undefined> {
    if (
      input.tool.manifest.permission !== 'write' &&
      input.tool.manifest.permission !== 'destructive'
    ) {
      return undefined;
    }
    const targets = extractWriteTargets(input.args);
    if (targets.length > 0 && (await this.opts.snapshot.isReady(input.ctx.workspaceRoot))) {
      return await this.opts.snapshot.capture('before_write_batch', targets);
    }
    return undefined;
  }

  private async executeTool(
    input: PipelineInput,
    start: number,
  ): Promise<{ ok: true; value: unknown } | { ok: false; output: PipelineOutput }> {
    try {
      const runFn = input.tool.run ?? defaultRun;
      const value = await Promise.race([
        runFn(input.args, input.ctx),
        abortAfter(input.ctx.signal),
      ]);
      return { ok: true, value };
    } catch (e) {
      if (this.opts.hooks?.after) {
        try {
          await this.opts.hooks.after(input.ctx, undefined);
        } catch {
          /* ignore */
        }
      }
      return {
        ok: false,
        output: this.fail(input, 'E_TOOL_EXECUTION', (e as Error).message, start, 'failed'),
      };
    }
  }

  private async externalizeValue(
    input: PipelineInput,
    value: unknown,
  ): Promise<PipelineOutput['artifactRef']> {
    if (
      this.opts.artifactWriter &&
      input.tool.manifest.externalizesResult &&
      typeof value === 'string'
    ) {
      const handle = await this.opts.artifactWriter(input.ctx, value);
      return {
        artifactId: handle.artifactId,
        summary: handle.summary,
        preview: handle.preview,
        totalBytes: handle.totalBytes,
      };
    }
    return undefined;
  }

  private successOutput(
    input: PipelineInput,
    value: unknown,
    artifactRef: PipelineOutput['artifactRef'],
    snapshotId: string | undefined,
    start: number,
  ): PipelineOutput {
    const durationMs = Date.now() - start;
    const record: ToolCallRecord = {
      id: input.ctx.toolCallId,
      sessionId: input.ctx.sessionId,
      runId: input.ctx.runId,
      name: input.tool.manifest.name,
      args: input.args,
      argsHash: hashArgs(input.args),
      tier: input.tool.manifest.permission,
      status: 'succeeded',
      isError: false,
      durationMs,
      createdAt: new Date(input.ctx.startTime).toISOString(),
      completedAt: new Date().toISOString(),
      ...(artifactRef
        ? { resultKind: 'externalized', artifactId: artifactRef.artifactId }
        : { resultKind: 'inline', resultText: stringifyResult(value) }),
    };
    return {
      status: 'ok',
      value,
      record,
      durationMs,
      ...(artifactRef ? { artifactRef } : {}),
      ...(snapshotId ? { snapshotId } : {}),
    };
  }

  private fail(
    input: PipelineInput,
    code: string,
    message: string,
    start: number,
    status: 'failed' | 'denied' = 'failed',
    toolError?: ToolErrorPayload,
  ): PipelineOutput {
    const durationMs = Date.now() - start;
    return {
      status,
      error: toolError
        ? {
            code,
            message,
            toolErrorCode: toolError.toolErrorCode,
            retryable: toolError.retryable,
            ...(toolError.nextAction !== undefined ? { nextAction: toolError.nextAction } : {}),
            ...(toolError.suggestedTool !== undefined
              ? { suggestedTool: toolError.suggestedTool }
              : {}),
            ...(toolError.details !== undefined ? { details: toolError.details } : {}),
          }
        : { code, message },
      durationMs,
      record: {
        id: input.ctx.toolCallId,
        sessionId: input.ctx.sessionId,
        runId: input.ctx.runId,
        name: input.tool.manifest.name,
        args: input.args,
        argsHash: hashArgs(input.args),
        tier: input.tool.manifest.permission,
        status: status === 'denied' ? 'denied' : 'failed',
        isError: true,
        durationMs,
        createdAt: new Date(input.ctx.startTime).toISOString(),
        completedAt: new Date().toISOString(),
      },
    };
  }

  private abort(input: PipelineInput, start: number): PipelineOutput {
    return this.fail(input, 'E_TOOL_ABORTED', 'aborted by signal', start, 'failed');
  }
}

const ABORTED = Symbol('aborted');

// 缺省 run 实现：validate + execute（M1-11 Tool 协议允许仅暴露 validate/execute）
async function defaultRun(args: unknown, ctx: ToolExecutionContext): Promise<unknown> {
  // 取不到 tool 引用 — 由 pipeline 调用方注入；这里占位仅做语义占位
  void args;
  void ctx;
  return undefined;
}

async function abortAfter(signal: AbortSignal): Promise<typeof ABORTED> {
  if (signal.aborted) return ABORTED;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    signal.addEventListener('abort', onAbort);
  });
  return ABORTED;
}

function summarizeArgs(args: unknown): string {
  try {
    const s = JSON.stringify(args);
    return s.length > 200 ? `${s.slice(0, 200)}...` : s;
  } catch {
    return '<unserializable>';
  }
}

// §10.3：argsHash = sha256(规范化 JSON)。
//   ESM 下没有 require，必须走顶层静态导入（否则本函数在运行时抛 ReferenceError，
//   导致 pipeline 的成功/失败两条路径全部炸掉）。
function hashArgs(args: unknown): string {
  return sha256Hex(canonicalStringify(args));
}

function stringifyResult(result: unknown): string {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

// ToolResult 信封解包：{ok:true,value} → value；{ok:false,error} → 失败；
// 非信封（历史/宽松实现直接返回裸值）→ 原样透传。
// §19 M5-?：失败路径同时提取 error.details.toolError（tools-builtin 注入的
//   ToolErrorPayload），让上层把 toolErrorCode/nextAction/suggestedTool 拼进
//   LLM 可见的错误消息（避免模型盲调同一工具浪费 token）。
function unwrapToolResult(
  result: unknown,
): {
  ok: true;
  value: unknown;
} | { ok: false; message: string; toolError?: ToolErrorPayload } {
  if (result !== null && typeof result === 'object' && 'ok' in result) {
    const r = result as {
      ok: unknown;
      value?: unknown;
      error?: { message?: string; details?: Record<string, unknown> };
    };
    if (r.ok === true) return { ok: true, value: r.value };
    if (r.ok === false) {
      const details = r.error?.details;
      const te = details?.['toolError'];
      const toolError =
        details && typeof te === 'object' && te !== null
          ? (te as ToolErrorPayload)
          : undefined;
      return {
        ok: false,
        message: r.error?.message ?? 'tool returned a failure result',
        ...(toolError ? { toolError } : {}),
      };
    }
  }
  return { ok: true, value: result };
}

function extractWriteTargets(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const a = args as { path?: unknown; paths?: unknown; targets?: unknown };
  const targets: string[] = [];
  const singlePath = a.path;
  const pathsArr = a.paths;
  const targetsArr = a.targets;
  if (typeof singlePath === 'string') targets.push(singlePath);
  if (Array.isArray(pathsArr)) targets.push(...(pathsArr as string[]));
  if (Array.isArray(targetsArr)) targets.push(...(targetsArr as string[]));
  return targets.filter((t) => typeof t === 'string');
}

export function makeNoopSnapshot(): SnapshotPort {
  return {
    backend: 'disabled',
    async isReady() {
      return false;
    },
    async capture() {
      return asCheckpointId('');
    },
    async list() {
      return [];
    },
    async diff() {
      return [];
    },
    async restore() {
      return {
        checkpointId: asCheckpointId(''),
        restoredPaths: [],
        failedPaths: [],
        dryRun: false,
      };
    },
  };
}
