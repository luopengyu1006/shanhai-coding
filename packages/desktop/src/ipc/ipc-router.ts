// SPEC §13.3 背压与节流：
//   text.delta / reasoning.delta → 16ms（60fps）批量合并同一 messageId，单批 ≤ 8 KB；超出则拆批
//   tool.call.progress.partial_output → 每 100ms 合并，单次 ≤ 4 KB
//   budget.update → 最多每 2s 一次，或占比变化 > 1% 时立即
//   其余 → 不节流
// 背压：webContents 未消费或缓冲区积压 > 1000 条 → 丢弃 *.delta，保留状态变更类事件

import type { AgentEvent, MessageId, RunId, ToolCallId } from '@shanhai/contracts';

export interface RouterSink {
  isConsumerHealthy(): boolean;
  pendingDeltaCount(): number;
  send(env: { channel: 'shanhai.event'; sessionId: string; event: AgentEvent; at: string }): void;
}

export interface RouterOptions {
  runtime: import('../runtime/runtime-bootstrap.ts').RuntimeHandle;
  sink?: RouterSink;
  onRateLimit?: (channel: string) => void;
  textBatchMs?: number;
  progressBatchMs?: number;
  budgetMinIntervalMs?: number;
  budgetSignificantDelta?: number;
  partialOutputMaxBytes?: number;
}

export interface IpcRouterHandle {
  handle(channel: string, envelope: unknown): Promise<unknown>;
  dispose(): Promise<void>;
}

const TEXT_BATCH_MS_DEFAULT = 16;
const PROGRESS_BATCH_MS_DEFAULT = 100;
const BUDGET_MIN_INTERVAL_MS_DEFAULT = 2000;
const BUDGET_SIGNIFICANT_DELTA_DEFAULT = 0.01;
const PARTIAL_OUTPUT_MAX_BYTES_DEFAULT = 4 * 1024;
const PENDING_BACKPRESSER_THRESHOLD = 1000;
// §13.3：text.delta / reasoning.delta 单批 ≤ 8 KB，超过立即拆批下发
const TEXT_BATCH_MAX_BYTES = 8 * 1024;

interface PendingTextDelta {
  sessionId: string;
  messageId: MessageId;
  runId: RunId;
  text: string;
  bytes: number;
}

interface PendingProgress {
  sessionId: string;
  toolCallId: ToolCallId;
  partialOutput: string;
  bytes: number;
}

export class IpcRouter {
  private readonly sink: RouterSink;
  private readonly textBatchMs: number;
  private readonly progressBatchMs: number;
  private readonly budgetMinIntervalMs: number;
  private readonly budgetSignificantDelta: number;
  private readonly partialOutputMaxBytes: number;

  private textBuffers = new Map<string, PendingTextDelta>();
  private textFlushTimer: NodeJS.Timeout | null = null;

  private progressBuffer = new Map<string, PendingProgress>();
  private progressFlushTimer: NodeJS.Timeout | null = null;

  private budgetLastFlushAt = 0;
  private budgetLastRatio = 0;

  constructor(opts: RouterOptions) {
    if (!opts.sink) {
      // 默认 sink：转发到 console（仅 dev 模式；生产应注入 webContents.send）
      opts.sink = {
        isConsumerHealthy: () => true,
        pendingDeltaCount: () => 0,
        send: (_env) => {},
      };
    }
    this.sink = opts.sink;
    this.textBatchMs = opts.textBatchMs ?? TEXT_BATCH_MS_DEFAULT;
    this.progressBatchMs = opts.progressBatchMs ?? PROGRESS_BATCH_MS_DEFAULT;
    this.budgetMinIntervalMs = opts.budgetMinIntervalMs ?? BUDGET_MIN_INTERVAL_MS_DEFAULT;
    this.budgetSignificantDelta = opts.budgetSignificantDelta ?? BUDGET_SIGNIFICANT_DELTA_DEFAULT;
    this.partialOutputMaxBytes = opts.partialOutputMaxBytes ?? PARTIAL_OUTPUT_MAX_BYTES_DEFAULT;
  }

  // 提供一个默认的 IpcRouterHandle（handle + dispose）
  // 用于 main.ts 装配：window.webContents → ipc.handle(channel, envelope)
  async handle(channel: string, _envelope: unknown): Promise<unknown> {
    // 占位：未来 channel 路由分发到 runtime.orchestrator.start / subscribe / abort 等
    return { ok: false, channel };
  }

  async dispose(): Promise<void> {
    if (this.textFlushTimer) {
      clearTimeout(this.textFlushTimer);
      this.textFlushTimer = null;
    }
    if (this.progressFlushTimer) {
      clearTimeout(this.progressFlushTimer);
      this.progressFlushTimer = null;
    }
  }

  route(env: { sessionId: string; event: AgentEvent }): void {
    const ev = env.event;
    const backpressured =
      !this.sink.isConsumerHealthy() ||
      this.sink.pendingDeltaCount() > PENDING_BACKPRESSER_THRESHOLD;

    switch (ev.kind) {
      case 'text.delta':
      case 'reasoning.delta': {
        if (backpressured) return;
        this.bufferText(env.sessionId, ev);
        return;
      }
      case 'tool.call.progress': {
        if (backpressured) return;
        this.bufferProgress(env.sessionId, ev);
        return;
      }
      case 'budget.update': {
        const ratio = ev.report.usageRatio;
        const elapsed = Date.now() - this.budgetLastFlushAt;
        if (
          this.budgetLastFlushAt === 0 ||
          elapsed >= this.budgetMinIntervalMs ||
          Math.abs(ratio - this.budgetLastRatio) > this.budgetSignificantDelta
        ) {
          this.budgetLastFlushAt = Date.now();
          this.budgetLastRatio = ratio;
          this.forward({ sessionId: env.sessionId, event: ev });
        }
        return;
      }
      default:
        this.forward({ sessionId: env.sessionId, event: ev });
        return;
    }
  }

  private bufferText(sessionId: string, ev: AgentEvent): void {
    if (ev.kind !== 'text.delta') return;
    const buf = this.textBuffers.get(ev.messageId) ?? {
      sessionId,
      messageId: ev.messageId,
      runId: ev.runId,
      text: '',
      bytes: 0,
    };
    buf.text += ev.text;
    buf.bytes += Buffer.byteLength(ev.text, 'utf-8');
    // 必须先写回缓冲区再判断阈值：否则超批内容在 flushTextBuffer 里查不到缓冲区，整批被静默丢弃
    this.textBuffers.set(ev.messageId, buf);
    if (buf.bytes >= TEXT_BATCH_MAX_BYTES) {
      this.flushTextBuffer(ev.messageId);
      return;
    }
    if (!this.textFlushTimer) {
      this.textFlushTimer = setTimeout(() => this.flushAllTextBuffers(), this.textBatchMs);
    }
  }

  private flushTextBuffer(messageId: string): void {
    const buf = this.textBuffers.get(messageId);
    if (!buf) return;
    this.textBuffers.delete(messageId);
    if (buf.text.length === 0) return;
    this.forward({
      sessionId: buf.sessionId,
      event: {
        kind: 'text.delta',
        runId: buf.runId,
        messageId: buf.messageId,
        text: buf.text,
      },
    });
  }

  private flushAllTextBuffers(): void {
    this.textFlushTimer = null;
    for (const [messageId] of this.textBuffers) {
      this.flushTextBuffer(messageId);
    }
  }

  private bufferProgress(sessionId: string, ev: AgentEvent): void {
    if (ev.kind !== 'tool.call.progress') return;
    if (ev.event.type !== 'partial_output' || !ev.event.text) return;
    const cur = this.progressBuffer.get(ev.toolCallId) ?? {
      sessionId,
      toolCallId: ev.toolCallId,
      partialOutput: '',
      bytes: 0,
    };
    const newText = cur.partialOutput + ev.event.text;
    let bytes = Buffer.byteLength(newText, 'utf-8');
    if (bytes > this.partialOutputMaxBytes) {
      const truncated = newText.slice(-this.partialOutputMaxBytes);
      const omitted = newText.length - truncated.length;
      cur.partialOutput = `...[truncated ${omitted} bytes]...${truncated}`;
      bytes = this.partialOutputMaxBytes;
    } else {
      cur.partialOutput = newText;
    }
    cur.bytes = bytes;
    this.progressBuffer.set(ev.toolCallId, cur);
    if (!this.progressFlushTimer) {
      this.progressFlushTimer = setTimeout(() => this.flushAllProgress(), this.progressBatchMs);
    }
  }

  private flushAllProgress(): void {
    this.progressFlushTimer = null;
    // §13.3：100ms 窗口内合并的 partial_output 必须真的下发，否则工具流式输出全部丢失
    const pending = [...this.progressBuffer.values()];
    this.progressBuffer.clear();
    for (const state of pending) {
      if (state.partialOutput.length === 0) continue;
      this.forward({
        sessionId: state.sessionId,
        event: {
          kind: 'tool.call.progress',
          toolCallId: state.toolCallId,
          event: { type: 'partial_output', text: state.partialOutput },
        },
      });
    }
  }

  private forward(env: { sessionId: string; event: AgentEvent }): void {
    this.sink.send({
      channel: 'shanhai.event',
      sessionId: env.sessionId,
      event: env.event,
      at: new Date().toISOString(),
    });
  }
}

export function isStateChangeEvent(kind: AgentEvent['kind']): boolean {
  switch (kind) {
    case 'text.delta':
    case 'reasoning.delta':
    case 'tool.call.progress':
    case 'budget.update':
      return false;
    default:
      return true;
  }
}
