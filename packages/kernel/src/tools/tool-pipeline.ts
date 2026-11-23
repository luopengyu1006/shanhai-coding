import { basename, isAbsolute, resolve } from 'node:path';
import {
  type AuthorizeRequest,
  asCheckpointId,
  canonicalStringify,
  inferResourceKind,
  missingRequiredCapabilities,
  normalizeViewEnvelope,
  type PermissionDecision,
  type PermissionDetail,
  type PermissionPromptLevel,
  type SnapshotPort,
  type Tool,
  type ToolCallRecord,
  type ToolErrorCode,
  type ToolErrorPayload,
  type ToolExecutionContext,
  unpackRawArgs,
  type ViewEnvelope,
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
    | { allowed: true; via?: string }
    | { allowed: 'ask'; request: PermissionDetail; promptLevel?: PermissionPromptLevel }
    | { allowed: false; reason: string }
  >;
}

/**
 * 写前回退点栅栏（TurnCheckpointService.barrier 的结构子集）。
 *   * 写/执行类工具在真正执行前必须 await 它；
 *   * 失败 → 拒绝执行（fail-closed），避免「这轮写了但无法回退」。
 */
export interface PreWriteSnapshotBarrier {
  beforeWrite(input: {
    sessionId: import('@shanhai/contracts').SessionId;
    runId: import('@shanhai/contracts').RunId;
    workspaceRoot: string;
    toolName: string;
    permission: import('@shanhai/contracts').PermissionTier;
    args: unknown;
    /** 工具自述的副作用；用于识别「不碰文件系统」的调用（in_process） */
    effects?: import('@shanhai/contracts').ToolEffect[];
  }): Promise<{ ok: true } | { ok: false; message: string }>;
}

export interface PipelineOptions {
  hooks?: ToolPipelineHooks;
  authorize: AuthorizeAdapter;
  snapshot: SnapshotPort;
  /**
   * 一轮输入的回退点写前栅栏。注入后：
   *   - write/destructive/execute 工具执行前先确保本轮 pre 快照完成；
   *   - 不再按 targets 重复拍小快照（整轮只拍一次）。
   */
  preWriteBarrier?: PreWriteSnapshotBarrier;
  artifactWriter?: (
    ctx: ToolExecutionContext,
    content: string,
    meta: { toolName: string; args: unknown; truncated: boolean },
  ) => Promise<
    | { externalized: false }
    | {
        externalized?: true;
        artifactId: string;
        uri: string;
        preview: string;
        summary: string;
        totalBytes: number;
      }
  >;
  requestPermissionDecision?: (
    detail: PermissionDetail,
    ctx: ToolExecutionContext,
  ) => Promise<PermissionDecision>;
  /**
   * P1.5：控制面（AgentHub）全量审批。
   *   true 时 promptLevel=notice 也不再本地放行，而是走 requestPermissionDecision，
   *   保证「工作区内常规写入/执行」同样经过审批网关。
   */
  forcePermissionPrompt?: boolean;
  /**
   * 「本会话 / 项目 / 全局允许」落地为规则（Guard.addRule）。
   *   未注入时这些 scope 仅对本次执行生效（旧行为）。
   *   critical 敏感项（requiresReview）永不调用 —— 一次审核不能永久放大边界。
   */
  rememberPermission?: (
    detail: PermissionDetail,
    decision: PermissionDecision,
    ctx: ToolExecutionContext,
  ) => Promise<void> | void;
  /**
   * 「本次任务允许」（scope='run'）：只放行该 runId 下的同一类操作。
   *   runId 由 UI 决策回传；缺省时忽略（退化为 once）。
   */
  allowForRun?: (detail: PermissionDetail, runId: string) => void;
  /** 人工决策审计（allow / deny 都会回调；notice 自动放行不会触发） */
  onPermissionDecided?: (
    detail: PermissionDetail,
    decision: PermissionDecision,
    ctx: ToolExecutionContext,
  ) => void;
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
    /**
     * S3: 给 LLM 看的拼装好的人类可读提示（用 toolError.nextAction + suggestedTool 拼），
     *   上游 (orchestrator / renderer) 拼装 tool-result message 时优先用这个字段。
     *   它是字符串不是结构体，LLM 在 message 文本里一定能看到，不再依赖 schema 嵌套字段。
     *   长度预算 ≤ 200 字符（与 message 拼在一起不挤占过多 token）。
     */
    humanHint?: string;
  };
  artifactRef?: { artifactId: string; summary: string; preview: string; totalBytes: number };
  /**
   * ADR-0088：工具结果的结构化视图（给人看，不进 prompt）。
   *   - 工具可返回 `{ ..., __view: <ViewSpec | ViewEnvelope> }` 显式声明；
   *   - 写入类工具在未声明时由 pipeline 隐式补一张文件卡；
   *   - 校验失败一律丢弃，不阻断工具结果。
   */
  view?: ViewEnvelope;
  /**
   * ADR-0091：工具结果随附媒体（图片，base64）。失败结果同样可携带
   *   （浏览器失败自截图是修复链路的核心输入），由 orchestrator 组装进
   *   ToolResultContent{kind:'image'} 与 LLM parts（受 attachToolImages 门控）。
   */
  media?: import('@shanhai/contracts').ToolResultMedia[];
  snapshotId?: string;
  durationMs: number;
  record: ToolCallRecord;
}

export class ToolPipeline {
  constructor(private readonly opts: PipelineOptions) {}

  async run(input: PipelineInput): Promise<PipelineOutput> {
    const start = Date.now();
    // 统一入口兜底：非规范网关 / 上游解析失败时 args 可能是 {__raw: "<json>"}。
    //   在 validate 之前还原，所有工具（不只 run_command）都能受益；
    //   解析失败则原样透传，保持 fail-loud。
    input = { ...input, args: unpackRawArgs(input.args) };
    const validate = input.tool.validate(input.args);
    if (!validate.ok) {
      return this.fail(input, 'E_TOOL_VALIDATION', validate.error.message, start);
    }

    // P1-8：requiredCapabilities 是硬依赖 —— 服务未装配时在权限判定 / 快照之前 fail-fast，
    //   不再让模型先付一次权限往返再拿到「服务未装配」。
    const missingCaps = missingRequiredCapabilities(
      input.tool.manifest.requiredCapabilities,
      input.ctx.services,
    );
    if (missingCaps.length > 0) {
      return this.fail(
        input,
        'E_TOOL_NOT_FOUND',
        `tool ${input.tool.manifest.name} requires unavailable service(s): ${missingCaps.join(', ')}`,
        start,
        'failed',
        {
          toolErrorCode: 'service_unavailable',
          message: `service not assembled: ${missingCaps.join(', ')}`,
          retryable: false,
          nextAction: `该工具依赖 ${missingCaps.join(' / ')} 服务，当前 runtime 未装配；改用其它工具或 finish_run`,
          suggestedTool: 'finish_run',
          details: { requiredCapabilities: missingCaps },
        },
      );
    }

    const detail: PermissionDetail = {
      toolName: input.tool.manifest.name,
      tool: input.tool.manifest.name,
      tier: input.tool.manifest.permission,
      argsSummary: summarizeArgs(input.args),
      args: input.args as Record<string, unknown>,
      // 步骤 1：把工具自述的副作用透传给 Guard，作为权限判定的事实来源。
      //   缺失时 Guard 回退到 args 键名推断（MCP / plugin 兼容）。
      ...(input.tool.manifest.effects !== undefined
        ? { effects: input.tool.manifest.effects }
        : {}),
    };

    const denied = await this.checkPermission(input, detail, start);
    if (denied) return denied;

    if (input.ctx.signal.aborted) return this.abort(input, start);

    const preWrite = await this.capturePreSnapshot(input);
    if (preWrite.error) {
      return this.fail(input, 'E_CHECKPOINT_REQUIRED', preWrite.error, start);
    }
    const snapshotId = preWrite.snapshotId;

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
        unwrapped.media,
      );
    }
    const value = unwrapped.value;

    // ADR-0088：把工具自带的 `__view` 从模型可见结果里剥离（避免多付 token），
    //   只作为 PipelineOutput.view 往下游传。
    const { value: valueForModel, view } = splitDeclaredView(value);
    const artifactRef = await this.externalizeValue(input, valueForModel);

    // S2: 截断外化时把 hint 追加进 value.stdout/stderr 末尾，让 LLM 一定看见
    const finalValue = this.maybeAppendExternalizationHint(valueForModel, artifactRef);

    return this.successOutput(
      input,
      finalValue,
      artifactRef,
      snapshotId,
      start,
      view ?? deriveImplicitFileView(input),
      unwrapped.media,
    );
  }

  private async checkPermission(
    input: PipelineInput,
    detail: PermissionDetail,
    start: number,
  ): Promise<PipelineOutput | null> {
    const authResult = await this.opts.authorize.authorize({
      detail,
      // 会话级工作区根：多项目并行时各自以自己的目录为边界
      ...(input.ctx.workspaceRoot ? { workspaceRoot: input.ctx.workspaceRoot } : {}),
      sessionId: input.ctx.sessionId,
      runId: input.ctx.runId,
    });
    if (authResult.allowed === false) {
      return this.fail(input, 'E_PERMISSION_DENIED', authResult.reason, start, 'denied');
    }
    if (authResult.allowed === 'ask') {
      // 步骤 4：弱提醒（notice）不阻塞流程，直接放行。
      //
      //   前提（Guard 已保证）：工作区内 + 无任何敏感 findings + 无删除意图。
      //   因此这类操作全部落在工作区内，且下方 capturePreSnapshot 会在执行前
      //   建立可回退点（shadow git / 文件备份），失败即 fail-closed 拒绝执行。
      // 弱提醒 = 「可回滚的常规写入」，风险由回退点兜底，默认不必为它反复打断用户。
      //   强提醒（modal）仍走 requestPermissionDecision。
      //   P1.5：控制面驱动时（forcePermissionPrompt）notice 也升级为人工决策。
      if (authResult.promptLevel === 'notice' && this.opts.forcePermissionPrompt !== true) {
        return null;
      }
      if (!this.opts.requestPermissionDecision) {
        return this.fail(
          input,
          'E_PERMISSION_REQUIRED',
          'no permission resolver provided',
          start,
          'denied',
        );
      }
      const decision = await this.opts.requestPermissionDecision(authResult.request, input.ctx);
      this.opts.onPermissionDecided?.(authResult.request, decision, input.ctx);
      if (decision.effect === 'deny') {
        // 超时未答 ≠ 用户明确拒绝：前者通常是「没看到弹窗 / 离开座位」，
        //   给模型 / 用户一个可操作的错误码，而不是让它以为被明确否决。
        const timedOut = decision.reason?.includes('timed out') === true;
        return timedOut
          ? this.fail(
              input,
              'E_PERMISSION_TIMEOUT',
              'permission request timed out (denied by default)',
              start,
              'denied',
              // §permission-timeout-loop：超时不是用户明确拒绝，但过去这里只给
              //   一行 message，模型读不到「下一步做什么」，于是习惯性转 ask_user
              //   把同一个问题再问一遍 → 用户看不到权限弹窗、只看到 ask_user，
              //   形成自激循环。这里显式带上可执行的下一步，并把 suggestedTool
              //   指回 run_command（而不是 ask_user）。
              {
                toolErrorCode: 'timeout',
                message: 'permission request timed out (denied by default)',
                retryable: true,
                nextAction:
                  'The permission prompt timed out (nobody answered — this is NOT an explicit denial). Re-run the same tool once so a fresh prompt appears; if it still times out, use a read-only alternative. Do not re-ask the same question via ask_user',
                suggestedTool: 'run_command',
              },
            )
          : this.fail(input, 'E_PERMISSION_DENIED', 'denied by user', start, 'denied');
      }
      // 「本次任务允许」→ 只在该 run 内放行同一类操作，不落长期规则
      if (decision.scope === 'run' && decision.runId !== undefined) {
        this.opts.allowForRun?.(authResult.request, decision.runId);
      } else if (
        // 用户选「本会话 / 项目 / 全局允许」→ 落成类别规则；critical 项一律只放行本次
        decision.scope !== 'once' &&
        authResult.request.requiresReview !== true &&
        this.opts.rememberPermission
      ) {
        try {
          // ctx 提供 sessionId / runId / workspaceRoot → 装配层据此给规则补 scope 绑定
          await this.opts.rememberPermission(authResult.request, decision, input.ctx);
        } catch {
          // 规则落盘失败不应否定本次已获得的允许
        }
      }
    }
    return null;
  }

  private async capturePreSnapshot(
    input: PipelineInput,
  ): Promise<{ snapshotId?: string; error?: string }> {
    const permission = input.tool.manifest.permission;
    // run_command / terminal_* 是 execute：它们同样可能改文件，必须纳入回退点栅栏
    const mutating =
      permission === 'write' || permission === 'destructive' || permission === 'execute';
    if (!mutating) return {};

    // 工具自述「完全不碰文件系统」（effects 全是 in_process，如 memory_* / todo_*）：
    //   这类工具改的是内存 / DB，工作区一个字节都不会变。
    //   过去它们照样走 write 栅栏 → 每次都触发一次全工作区 `git add -A` 快照，
    //   既无回退价值（无文件可回退），又是卡死的主要来源之一。
    const effects = input.tool.manifest.effects;
    if (effects !== undefined && effects.length > 0 && effects.every((e) => e.kind === 'in_process')) {
      return {};
    }

    if (this.opts.preWriteBarrier) {
      const gate = await this.opts.preWriteBarrier.beforeWrite({
        sessionId: input.ctx.sessionId,
        runId: input.ctx.runId,
        workspaceRoot: input.ctx.workspaceRoot,
        toolName: input.tool.manifest.name,
        permission,
        args: input.args,
        ...(effects !== undefined ? { effects } : {}),
      });
      if (!gate.ok) return { error: gate.message };
      return {};
    }

    // 兼容路径（CLI / 单测未注入回退点服务）：沿用 per-target 小快照
    if (permission !== 'write' && permission !== 'destructive') return {};
    const targets = extractWriteTargets(input.args);
    if (targets.length > 0 && (await this.opts.snapshot.isReady(input.ctx.workspaceRoot))) {
      const snapshotId = await this.opts.snapshot.capture('before_write_batch', targets);
      return { snapshotId };
    }
    return {};
  }

  private async executeTool(
    input: PipelineInput,
    start: number,
  ): Promise<{ ok: true; value: unknown } | { ok: false; output: PipelineOutput }> {
    try {
      // §human-input-fix：把 tool 引用挂到 ctx 上，让 defaultRun 能拿到并 dispatch
      //   到 tool.execute（修前 defaultRun 是空函数，所有只实现 execute 的工具
      //   的 execute 永远不被调，ask_user 的 ctx.requestPermission 永远不被 await）。
      const ctxWithTool: ToolExecutionContext & { __tool?: Tool } = {
        ...input.ctx,
        __tool: input.tool,
      };
      const runFn = input.tool.run ?? defaultRun;
      const value = await Promise.race([
        runFn(input.args, ctxWithTool),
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
    if (!this.opts.artifactWriter || !input.tool.manifest.externalizesResult) return undefined;
    const content = typeof value === 'string' ? value : stringifyResult(value);
    if (content.length === 0) return undefined;
    const handle = await this.opts.artifactWriter(input.ctx, content, {
      toolName: input.tool.manifest.name,
      args: input.args,
      truncated: isTruncatedResult(value),
    });
    if (handle.externalized === false) return undefined;
    return {
      artifactId: handle.artifactId,
      summary: handle.summary,
      preview: handle.preview,
      totalBytes: handle.totalBytes,
    };
  }

  /**
   * S2：截断外化时给 value.stdout/stderr（如果是 JSON 形态）追加可见 hint。
   *
   * 为什么在 pipeline 改、不在 tools-builtin 改：
   *   1) 多个工具（run_command / terminal_read / read_file 大文件）共用同一段截断逻辑
   *   2) tools-builtin 的 `meta.truncated + nextAction` 字段是结构化的，LLM 在 JSON
   *      嵌套里常忽略；hint 落在 stdout 末尾，LLM 一定看见
   *
   * 安全边界：
   *   - 只在 (a) value 是对象带 stdout 字段、(b) stdout 是字符串、(c) value.meta.truncated
   *     为 true、(d) 已有 artifactRef（已外化）这 4 个条件**同时满足**时追加
   *   - artifact store 里的内容**不**追加（artifactWriter 已经写完，回这里改不到）
   *   - 提示文案是英文，避免与 LLM prompt 语言不一致
   */
  private maybeAppendExternalizationHint(
    value: unknown,
    artifactRef: PipelineOutput['artifactRef'],
  ): unknown {
    if (!artifactRef) return value;
    if (!value || typeof value !== 'object') return value;
    const v = value as Record<string, unknown>;
    const meta = v['meta'] as Record<string, unknown> | undefined;
    if (meta?.['truncated'] !== true) return value;

    const HINT = (artifactId: string) =>
      `\n\n[output truncated; use artifact_read({"artifactId":"${artifactId}"}) to fetch the rest]`;

    const out: Record<string, unknown> = { ...v };
    if (typeof v['stdout'] === 'string') {
      out['stdout'] = (v['stdout'] as string) + HINT(artifactRef.artifactId);
    }
    if (typeof v['stderr'] === 'string') {
      out['stderr'] = (v['stderr'] as string) + HINT(artifactRef.artifactId);
    }
    return out;
  }

  private successOutput(
    input: PipelineInput,
    value: unknown,
    artifactRef: PipelineOutput['artifactRef'],
    snapshotId: string | undefined,
    start: number,
    view?: ViewEnvelope,
    media?: PipelineOutput['media'],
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
      ...(view ? { view } : {}),
      ...(media && media.length > 0 ? { media } : {}),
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
    media?: PipelineOutput['media'],
  ): PipelineOutput {
    const durationMs = Date.now() - start;
    const errorBody = toolError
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
          // S3: 拼装 humanHint，LLM 在 tool-result message 文本里直接看到
          humanHint: this.composeHumanHint(input.tool.manifest.name, code, toolError),
        }
      : {
          code,
          message,
          // 即使没有 toolError，也给一个最小 hint（说明这是哪类错误）
          humanHint: `[${input.tool.manifest.name}] ${code}: ${message}`,
        };
    return {
      status,
      error: errorBody,
      durationMs,
      // ADR-0091：失败结果同样可携带媒体（MCP isError + 失败自截图）
      ...(media && media.length > 0 ? { media } : {}),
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

  /**
   * S3: 把 ToolErrorPayload 翻译成给 LLM 看的几行可读提示。
   *   格式：
   *     [<toolName>] <code> retryable=<true|false>
   *     Hint: <nextAction>
   *     Suggested next tool: <suggestedTool>
   *   长度上限 240 字符，避免污染 message token 预算。
   */
  private composeHumanHint(toolName: string, code: string, toolError: ToolErrorPayload): string {
    const lines: string[] = [];
    lines.push(
      `[${toolName}] ${code} retryable=${toolError.retryable === true ? 'true' : 'false'}`,
    );
    if (toolError.nextAction) {
      lines.push(`Hint: ${toolError.nextAction}`);
    }
    if (toolError.suggestedTool) {
      lines.push(`Suggested next tool: ${toolError.suggestedTool}`);
    }
    let s = lines.join('\n');
    if (s.length > 240) s = `${s.slice(0, 237)}...`;
    return s;
  }

  private abort(input: PipelineInput, start: number): PipelineOutput {
    return this.fail(input, 'E_TOOL_ABORTED', 'aborted by signal', start, 'failed');
  }
}

const ABORTED = Symbol('aborted');

/**
 * 缺省 run 实现：走 validate + execute 协议（M1-11 Tool 协议允许仅暴露 validate/execute）。
 *   修前 defaultRun 是空函数（注释"占位仅做语义占位"），导致所有只实现 execute 的
 *   工具的 execute 永远不被调，ctx.requestPermission 永远不被 await。
 *   §human-input：ask_user 因此无法真挂起等 UI 答案。
 *
 *   修后用 ToolExecutionContext 上挂的 tool 引用（pipeline.executeTool 在 line 196
 *   已知 tool —— 见 line 197 'input.tool.run ?? defaultRun'）走 runTool 等价逻辑。
 *   但 defaultRun 签名是 (args, ctx)，拿不到 tool 本身 —— 改用 ctx 上的 `__tool`
 *   隐藏字段（pipeline 在 input.ctx 注入）；或更直接：把 defaultRun 改成 take tool。
 *   选了更直接的方案：executeTool 传 tool 引用进 ctx。
 */
async function defaultRun(
  args: unknown,
  ctx: ToolExecutionContext & { __tool?: Tool },
): Promise<unknown> {
  const tool = ctx.__tool;
  if (!tool) {
    throw new Error('defaultRun: no tool reference in ctx (pipeline bug)');
  }
  const v = tool.validate(args);
  if (!v.ok) return v;
  return tool.execute(v.value, ctx as ToolExecutionContext);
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

function isTruncatedResult(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const meta = (value as { meta?: { truncated?: unknown } }).meta;
  return meta?.truncated === true;
}

const VIEW_KEY = '__view';

/**
 * 剥离工具结果里的 `__view`：
 *   - 用 `__view` 而不是 `view`，避免和业务数据里同名字段冲突；
 *   - 值可以是完整 ViewEnvelope 或裸 ViewSpec，统一走 normalizeViewEnvelope；
 *   - 无论校验成功与否，`__view` 都不进入 LLM 可见文本。
 */
function splitDeclaredView(value: unknown): { value: unknown; view?: ViewEnvelope } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value };
  const record = value as Record<string, unknown>;
  if (!(VIEW_KEY in record)) return { value };
  const { [VIEW_KEY]: declared, ...rest } = record;
  const view = normalizeViewEnvelope(declared);
  return view ? { value: rest, view } : { value: rest };
}

/**
 * 写入类工具的隐式文件卡：模型不必额外输出 resource 块也能看到"生成了什么"。
 *   只对单文件写入生效；失败 / 多文件补丁不猜。
 */
function deriveImplicitFileView(input: PipelineInput): ViewEnvelope | undefined {
  const name = input.tool.manifest.name;
  if (name !== 'write_file') return undefined;
  const args = input.args;
  if (!args || typeof args !== 'object') return undefined;
  const rawPath = (args as { path?: unknown }).path;
  if (typeof rawPath !== 'string' || rawPath.length === 0) return undefined;
  const abs = isAbsolute(rawPath) ? rawPath : resolve(input.ctx.workspaceRoot, rawPath);
  return {
    version: 1,
    tool: name,
    view: {
      kind: inferResourceKind(abs),
      path: abs,
      title: basename(abs),
    },
  };
}

// ToolResult 信封解包：{ok:true,value} → value；{ok:false,error} → 失败；
// 非信封（历史/宽松实现直接返回裸值）→ 原样透传。
// §19 M5-?：失败路径同时提取 error.details.toolError（tools-builtin 注入的
// ToolErrorPayload），让上层把 toolErrorCode/nextAction/suggestedTool 拼进
// LLM 可见的错误消息（避免模型盲调同一工具浪费 token）。
// ADR-0091：Ok/Err 均可携带 media（浏览器失败自截图走 Err 分支），一并透传。
function unwrapToolResult(result: unknown):
  | {
      ok: true;
      value: unknown;
      media?: import('@shanhai/contracts').ToolResultMedia[];
    }
  | {
      ok: false;
      message: string;
      toolError?: ToolErrorPayload;
      media?: import('@shanhai/contracts').ToolResultMedia[];
    } {
  if (result !== null && typeof result === 'object' && 'ok' in result) {
    const r = result as {
      ok: unknown;
      value?: unknown;
      error?: { message?: string; details?: Record<string, unknown> };
      media?: import('@shanhai/contracts').ToolResultMedia[];
    };
    if (r.ok === true) {
      return {
        ok: true,
        value: r.value,
        ...(Array.isArray(r.media) && r.media.length > 0 ? { media: r.media } : {}),
      };
    }
    if (r.ok === false) {
      const details = r.error?.details;
      const te = details?.['toolError'];
      const toolError =
        details && typeof te === 'object' && te !== null ? (te as ToolErrorPayload) : undefined;
      return {
        ok: false,
        message: r.error?.message ?? 'tool returned a failure result',
        ...(toolError ? { toolError } : {}),
        ...(Array.isArray(r.media) && r.media.length > 0 ? { media: r.media } : {}),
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
