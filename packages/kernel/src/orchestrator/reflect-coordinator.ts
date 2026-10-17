// SPEC §7.6 + §10.5 + §19 M3-12 — ReflectCoordinator
//   run 结束由 orchestrator.runLoop 触发，编排：
//     1) 用 MemoryExtractor 从本 run 的 user/assistant 消息抽取候选
//     2) 调 MemoryService.reflect() 把候选落地为 status='candidate'
//     3) pattern_mining 自动 promote（命中 ≥ 3 次同 kind+content）
//     4) 冲突条目按 §7.6 守则 2 处理（user_explicit 永不 ask_user）
//     5) emit `memory.updated` 事件供 UI（M3-16/17）
//
// 关键不变性：
//   - 异步触发，不阻塞 run_loop 主链路（fire-and-forget with timeout）
//   - 失败 / 单条 reject 不影响其它候选
//   - 候选去重由 MemoryService.write 内部 jaccard 完成；coordinator 不重复去重
//   - emit 事件携带 entries 摘要（含 promoted/conflict 计数）供 telemetry + UI

import type {
  IsoTimestamp,
  MemoryEntry,
  MemoryKind,
  MemoryLayer,
  MemoryWriteInput,
  ReflectContext,
  RunId,
  SessionId,
} from '@shanhai/contracts';
import {
  type ExtractInput,
  type ExtractOutputItem,
  extractMemoryCandidates,
} from '../memory/memory-extractor.ts';

// ─── 1. 松耦合接口（§3.2 DI：coordinator 不直接 import MemoryService）───
/**
 * Coordinator 与 MemoryService 的契约最小化，便于单测注入。
 *   - reflect(ctx) → 候选落地（§7.6 + §7.7）
 *   - list({ layer?, status? }) → 已存在条目（供 pattern_mining 二次判断）
 *   - publish(event) → 事件总线（orchestrator 注入的 publish）
 */
export interface ReflectCoordinatorMemoryPort {
  reflect(ctx: ReflectContext): Promise<MemoryEntry[]>;
  list(filter: { layer?: MemoryLayer[]; status?: string[] }): MemoryEntry[];
}

export interface ReflectCoordinatorExtractor {
  extractCandidates(input: ExtractInput): ExtractOutputItem[];
}

export interface ReflectCoordinatorDeps {
  memory: ReflectCoordinatorMemoryPort;
  extractor?: ReflectCoordinatorExtractor;
  // 候选 message 抽取范围：本 run 最后 N 条 user/assistant 文本（默认 20）
  maxMessagesToScan?: number;
  // 整次 reflect 的 timeout（ms）；超时则放弃剩余候选
  timeoutMs?: number;
  // emit 事件通道（orchestrator 的 publish）
  emit?: (event: ReflectCoordinatorEvent) => void;
  // 时间源（单测可注入）
  now?: () => IsoTimestamp;
}

// ─── 2. 事件载荷（与 AgentEvent.memory.updated 对齐）───────────────────
export interface ReflectCoordinatorEvent {
  kind: 'memory.reflected';
  runId: RunId;
  sessionId: SessionId;
  at: IsoTimestamp;
  /** 新写入（candidate / promote 后 active）的 entry 摘要 */
  written: Array<{ id: string; layer: MemoryLayer; kind: string; content: string; status: string }>;
  /** 自动 promote 的 entry 摘要（§7.6 守则 5 pattern_mining） */
  promoted: Array<{ id: string; kind: string; content: string }>;
  /** 跳过的候选（去重命中 / 冲突） */
  skipped: Array<{ kind: MemoryKind; content: string; reason: 'duplicate' | 'conflict' }>;
  /** 时延（ms）） */
  durationMs: number;
}

// ─── 3. 公共入参 / 出参 ─────────────────────────────────────────
export interface ReflectRunInput {
  runId: RunId;
  sessionId: SessionId;
  projectKey?: string;
  userId?: string;
  /** 本 run 内已经 flat 化的消息（仅 role + content；orchestrator 传入） */
  messages: ReadonlyArray<{ role: 'user' | 'assistant' | 'system' | 'tool'; content: string }>;
  /** 透传给 MemoryWriteInput.scope；M3-12 默认 global */
  scope?: MemoryWriteInput['scope'];
}

export interface ReflectRunResult {
  /** 本次 reflect 写出的 entry（status='candidate' 或经 pattern_mining promote 到 'active'） */
  written: MemoryEntry[];
  promoted: MemoryEntry[];
  skippedCount: number;
  durationMs: number;
  /** 是否触发降级（超时 / 异常） */
  degraded: boolean;
}

// ─── 4. 内部：把 ExtractOutputItem 适配为 MemoryWriteInput ─────
function toMemoryWriteInput(
  item: ExtractOutputItem,
  scope: MemoryWriteInput['scope'],
  runId: RunId,
): MemoryWriteInput {
  return {
    layer: 'longterm',
    kind: item.kind,
    content: item.content,
    detail: item.trigger.type,
    scope,
    status: 'candidate',
    confidence: item.confidence,
    source: { type: 'agent_reflection', runId },
    tags: ['reflect', item.source],
  };
}

// ─── 5. 默认 extractor 适配器 ──────────────────────────────
const DEFAULT_EXTRACTOR: ReflectCoordinatorExtractor = {
  extractCandidates: (input) => extractMemoryCandidates(input),
};

// ─── 6. Coordinator 主体 ─────────────────────────────────────
export class ReflectCoordinator {
  private readonly memory: ReflectCoordinatorMemoryPort;
  private readonly extractor: ReflectCoordinatorExtractor;
  private readonly maxMessagesToScan: number;
  private readonly timeoutMs: number;
  private readonly emitFn: (event: ReflectCoordinatorEvent) => void;
  private readonly now: () => IsoTimestamp;

  constructor(deps: ReflectCoordinatorDeps) {
    this.memory = deps.memory;
    this.extractor = deps.extractor ?? DEFAULT_EXTRACTOR;
    this.maxMessagesToScan = deps.maxMessagesToScan ?? 20;
    this.timeoutMs = deps.timeoutMs ?? 30_000;
    this.emitFn = deps.emit ?? (() => undefined);
    this.now = deps.now ?? (() => new Date().toISOString() as IsoTimestamp);
  }

  /**
   * 触发一次 run-end reflect 流程：
   *   1. 从 messages 取最后 N 条 user/assistant 文本
   *   2. 对每条调 extractor → 候选
   *   3. 候选去重（在 MemoryService.write 内部 jaccard ≥ 0.92）
   *   4. 全部 status='candidate' 落地（pattern_mining 自动 promote）
   *   5. emit memory.reflected 事件
   *
   * 单条 reject 不影响其它候选；超时/异常返回 degraded=true 但不抛。
   */
  async reflect(input: ReflectRunInput): Promise<ReflectRunResult> {
    const startMs = Date.now();
    // §7.6 reflect 流程：scope 默认按当前 session 的 projectKey/userId
    //   exactOptionalPropertyTypes: true → 不显式设 undefined
    const scope: MemoryWriteInput['scope'] = input.scope ?? {
      ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
    };

    // ── 1) 抽取候选 ─────────────────────────────────
    // M1-质量门：只从 user 消息抽取记忆候选。
    //   历史 v1.86 之前同时扫描 user + assistant，把模型自己的「不要下钻」「好的我先」独白
    //   当成 user_preference 写入，污染记忆库。v1.87 起 assistant 消息不参与抽取。
    const recentTexts = input.messages
      .filter((m) => m.role === 'user')
      .slice(-this.maxMessagesToScan);
    const items: ExtractOutputItem[] = [];
    for (const m of recentTexts) {
      try {
        const out = this.extractor.extractCandidates({ text: m.content, source: 'user' });
        if (out.length > 0) items.push(...out);
      } catch {}
    }

    // ── 2) dedupe within-batch（同 content 只保留一个）
    const seen = new Set<string>();
    const uniqueItems = items.filter((it) => {
      const key = `${it.kind}::${it.content}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // ── 3) 写入候选（每条独立 → 单条失败不影响其它）────
    const candidates: MemoryWriteInput[] = uniqueItems.map((it) =>
      toMemoryWriteInput(it, scope, input.runId),
    );

    // 无候选 → 不调 memory.reflect（空转写入既无意义，也会污染 §15.3 的 reflect 指标）
    if (candidates.length === 0) {
      const durationMs = Date.now() - startMs;
      this.emitFn({
        kind: 'memory.reflected',
        runId: input.runId,
        sessionId: input.sessionId,
        at: this.now(),
        written: [],
        promoted: [],
        skipped: [],
        durationMs,
      });
      return { written: [], promoted: [], skippedCount: 0, durationMs, degraded: false };
    }

    const ctx: ReflectContext = {
      runId: input.runId,
      sessionId: input.sessionId,
      ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      candidates,
    };

    let written: MemoryEntry[] = [];
    let promoted: MemoryEntry[] = [];
    let skippedCount = 0;
    let degraded = false;

    try {
      const withTimeout = <T>(p: Promise<T>): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('reflect_timeout')), this.timeoutMs);
          p.then(
            (v) => {
              clearTimeout(t);
              resolve(v);
            },
            (e) => {
              clearTimeout(t);
              reject(e);
            },
          );
        });
      written = await withTimeout(this.memory.reflect(ctx));
    } catch (e) {
      degraded = true;
      void e;
    }

    // ── 4) 二次查 promoted（§7.6 守则 5）：reflect 内部已 promote，
    //    这里通过 list 重读以拿到最新 status
    const writtenIds = new Set(written.map((e) => e.id));
    const allAfter = this.memory.list({ status: ['active', 'pinned'] });
    promoted = allAfter.filter((e) => writtenIds.has(e.id));

    const skipped = candidates.length - written.length - skippedCount;
    skippedCount = Math.max(0, skipped);

    const durationMs = Date.now() - startMs;
    const result: ReflectRunResult = {
      written,
      promoted,
      skippedCount,
      durationMs,
      degraded,
    };

    // ── 5) emit 事件 ─────────────────────────────
    this.emitFn({
      kind: 'memory.reflected',
      runId: input.runId,
      sessionId: input.sessionId,
      at: this.now(),
      written: written.map((e) => ({
        id: String(e.id),
        layer: e.layer,
        kind: e.kind,
        content: e.content,
        status: e.status,
      })),
      promoted: promoted.map((e) => ({
        id: String(e.id),
        kind: e.kind,
        content: e.content,
      })),
      skipped: uniqueItems
        .filter((it) => !written.some((w) => w.content === it.content && w.kind === it.kind))
        .map((it) => ({ kind: it.kind, content: it.content, reason: 'duplicate' as const })),
      durationMs,
    });

    return result;
  }

  /**
   * 仅暴露给 orchestrator 的便利：emit ReflectContext-friendly candidates
   * （用于未来 §10.5 LLM compactor 路径；当前用 reflect() 即可）
   */
  buildReflectContext(
    input: ReflectRunInput,
    additionalCandidates: MemoryWriteInput[] = [],
  ): ReflectContext {
    const scope: MemoryWriteInput['scope'] = input.scope ?? {
      ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
    };
    // M1-质量门：同主路径，只扫描 user
    const recentTexts = input.messages
      .filter((m) => m.role === 'user')
      .slice(-this.maxMessagesToScan);
    const items: ExtractOutputItem[] = [];
    for (const m of recentTexts) {
      try {
        const out = this.extractor.extractCandidates({ text: m.content, source: 'user' });
        if (out.length > 0) items.push(...out);
      } catch {}
    }
    const seen = new Set<string>();
    const uniqueItems = items.filter((it) => {
      const key = `${it.kind}::${it.content}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      runId: input.runId,
      sessionId: input.sessionId,
      ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      candidates: [
        ...uniqueItems.map((it) => toMemoryWriteInput(it, scope, input.runId)),
        ...additionalCandidates,
      ],
    };
  }
}

// ─── 7. 工厂 ────────────────────────────────────────────────
export function createReflectCoordinator(deps: ReflectCoordinatorDeps): ReflectCoordinator {
  return new ReflectCoordinator(deps);
}
