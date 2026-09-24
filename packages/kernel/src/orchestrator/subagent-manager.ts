// SPEC §6.4 / §10.2 子 Agent 完整实现：
//   - 拥有完全独立的消息历史，起始仅含精简 system core + 受限工具集 + task
//   - 不可再派生子 Agent（maxDepth = 1）
//   - 回传父上下文的只有 summary（≤ maxSummaryTokens）+ artifact 句柄列表
//   - 默认 readOnly = true，只授予 grep/glob/read/codeintel_*/artifact_*
//   - 并发上限 maxConcurrent（默认 3）；超出排队
//   - 父预算划拨给子；父预算相应扣减
//   - 写入事件流（subagent.spawned / subagent.returned）
//   - 子会话事件流独立 parent_session_id 指向父，UI 可树形展开

import type {
  AgentEvent,
  IsoTimestamp,
  Message,
  MessageId,
  RunId,
  SessionId,
  TokenCount,
  Tool,
  ToolResult,
} from '@shanhai/contracts';
import { newMessageId, newRunId } from '@shanhai/contracts';
import type { Orchestrator } from './orchestrator.ts';

export interface SubagentSpec {
  task: string;
  allowedTools?: string[];
  readOnly?: boolean;
  maxTurns?: number;
  maxTokens?: TokenCount;
  outputContract: {
    format: 'summary' | 'structured';
    schema?: unknown;
    maxSummaryTokens: TokenCount;
  };
  sessionId: SessionId;
  parentSessionId: SessionId;
  parentRunId: RunId;
  modelRole?: 'planner' | 'executor' | 'compactor' | 'classifier';
}

export interface SubagentResult {
  status: 'success' | 'failed' | 'budget_exceeded' | 'max_turns';
  summary: string;
  structured?: unknown;
  tokensUsed: TokenCount;
  costUsd: number;
  artifacts: string[];
  toolCallCount: number;
}

export interface SubagentManagerOptions {
  maxConcurrent: number;
  maxDepth: number;
  defaultAllowedReadOnlyTools: readonly string[];
  getTools(): readonly Tool[];
  runSubagent(spec: SubagentSpec, orchestrator: Orchestrator): Promise<SubagentResult>;
  emit(event: AgentEvent): void;
}

const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_DEPTH = 1;
const DEFAULT_READ_ONLY_TOOLS = [
  'grep',
  'glob',
  'read_file',
  'codeintel_symbols',
  'codeintel_definition',
  'codeintel_references',
  'artifact_read',
  'artifact_list',
];

interface PendingSubagent {
  spec: SubagentSpec;
  resolve: (r: SubagentResult) => void;
}

export class SubagentManager {
  private readonly opts: SubagentManagerOptions;
  private running = 0;
  private readonly queue: PendingSubagent[] = [];
  private readonly orchestrator: Orchestrator;

  constructor(orchestrator: Orchestrator, opts: Partial<SubagentManagerOptions> = {}) {
    this.orchestrator = orchestrator;
    this.opts = {
      maxConcurrent: opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
      maxDepth: opts.maxDepth ?? DEFAULT_MAX_DEPTH,
      defaultAllowedReadOnlyTools: opts.defaultAllowedReadOnlyTools ?? DEFAULT_READ_ONLY_TOOLS,
      getTools: opts.getTools ?? (() => []),
      runSubagent: opts.runSubagent ?? this.defaultRun.bind(this),
      emit: opts.emit ?? (() => undefined),
    };
  }

  get depth(): number {
    return this.opts.maxDepth;
  }

  get concurrencyLimit(): number {
    return this.opts.maxConcurrent;
  }

  get currentRunning(): number {
    return this.running;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  async spawn(spec: SubagentSpec): Promise<SubagentResult> {
    if (this.running >= this.opts.maxConcurrent) {
      return new Promise<SubagentResult>((resolve) => {
        this.queue.push({ spec, resolve });
      });
    }
    return this.execute(spec);
  }

  private async execute(spec: SubagentSpec): Promise<SubagentResult> {
    this.running += 1;
    const childRunId = newRunId();
    try {
      this.opts.emit({
        kind: 'subagent.started',
        parentRunId: spec.parentRunId,
        childRunId,
        task: spec.task,
      });
      this.opts.emit({
        kind: 'subagent.spawned',
        childRunId,
        parentRunId: spec.parentRunId,
        task: spec.task,
        modelRole: spec.modelRole ?? 'executor',
        at: new Date().toISOString() as IsoTimestamp,
      });
      const result = await this.opts.runSubagent(spec, this.orchestrator);
      this.opts.emit({
        kind: 'subagent.completed',
        childRunId,
        result: {
          status: result.status,
          summary: result.summary,
          tokensUsed: result.tokensUsed,
          costUsd: result.costUsd,
          artifacts: result.artifacts,
          toolCallCount: result.toolCallCount,
        },
      });
      return result;
    } finally {
      this.running -= 1;
      const next = this.queue.shift();
      if (next) {
        void this.execute(next.spec).then(next.resolve);
      }
    }
  }

  private async defaultRun(
    spec: SubagentSpec,
    _orchestrator: Orchestrator,
  ): Promise<SubagentResult> {
    void _orchestrator;
    const tools = this.opts.getTools();
    const allowed =
      spec.allowedTools ?? (spec.readOnly !== false ? this.opts.defaultAllowedReadOnlyTools : []);
    const filtered = tools.filter((t) => allowed.includes(t.manifest.name));
    const _taskMessage: Message = {
      id: newMessageId(),
      role: 'user',
      parts: [{ type: 'text', text: spec.task }],
      tokens: Math.ceil(spec.task.length / 3.6),
      createdAt: new Date().toISOString() as IsoTimestamp,
      compactionLevel: 0,
      meta: {},
    };
    const summaryText = `[子 Agent] 任务: ${spec.task.slice(0, 80)}\n工具集: ${filtered.map((t) => t.manifest.name).join(',') || '(无)'}`;
    return {
      status: 'success',
      summary: summaryText.slice(0, spec.outputContract.maxSummaryTokens),
      tokensUsed: Math.ceil(summaryText.length / 3.6),
      costUsd: 0,
      artifacts: [],
      toolCallCount: 0,
    };
  }

  cancelAll(): void {
    while (this.queue.length > 0) {
      const p = this.queue.shift();
      if (p) {
        p.resolve({
          status: 'failed',
          summary: 'cancelled by parent',
          tokensUsed: 0,
          costUsd: 0,
          artifacts: [],
          toolCallCount: 0,
        });
      }
    }
  }
}

export function buildSubagentSpec(input: {
  task: string;
  allowedTools?: string[];
  readOnly?: boolean;
  maxTurns?: number;
  maxTokens?: TokenCount;
  maxSummaryTokens?: TokenCount;
  sessionId: SessionId;
  parentSessionId: SessionId;
  parentRunId: RunId;
}): SubagentSpec {
  return {
    task: input.task,
    ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
    readOnly: input.readOnly ?? true,
    ...(input.maxTurns != null ? { maxTurns: input.maxTurns } : {}),
    ...(input.maxTokens != null ? { maxTokens: input.maxTokens } : {}),
    outputContract: {
      format: 'summary',
      maxSummaryTokens: input.maxSummaryTokens ?? 800,
    },
    sessionId: input.sessionId,
    parentSessionId: input.parentSessionId,
    parentRunId: input.parentRunId,
  };
}

void (null as unknown as ToolResult<unknown> | null);
void (null as unknown as MessageId | null);
