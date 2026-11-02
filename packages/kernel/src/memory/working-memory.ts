// SPEC §7.3 / §19 M3-06 — WorkingMemory 骨架（四组件）
//   §7.3 工作记忆组件：
//     * Scratchpad    —— 自由文本条目（≤ 300 字），每轮 <scratchpad> 块注入
//     * TodoStore     —— 结构化任务清单，状态/优先级，每轮压缩视图注入
//     * FileTouchSet  —— 本会话触碰过的文件（path/op/count/lastAt）
//     * OpenQuestions —— 模型标记的待决疑问
//   §3.2 DI：WorkingMemoryRepository 由 kernel runtime 注入
//   §7.3「压缩后 PreservedFact 回填」由 M3-08 接入；本卡只交付 4 组件的
//   CRUD（渲染视图统一由 working-memory-injector.ts 的
//   renderWorkingMemoryForInjection 负责，避免两套渲染逻辑漂移）。

import type {
  FileTouchItem,
  FileTouchOp,
  IsoTimestamp,
  OpenQuestionItem,
  ScratchpadItem,
  SessionId,
  TodoItem,
  TodoPriority,
  TodoSource,
  TodoStatus,
  WorkingMemorySnapshot,
} from '@shanhai/contracts';
import type { WorkingMemoryRepository } from '@shanhai/storage';

/** 开启新计划代际的结果（与 contracts 的 PlanEpochChange 同义）。 */
export interface PlanEpochChange {
  epoch: number;
  archived: number;
}

/** 增量状态更新入参（工具侧 completed 已在 runtime handle 桥接为 done）。 */
export interface TodoPatch {
  id: string;
  status: TodoStatus;
}

/**
 * 清单稳定顺序：
 *   1) 工作集（pending / in_progress）在前，done / cancelled 历史在后——历史项保留旧 position，
 *      直接比 position 会与新一轮写入的 0..n-1 撞车；
 *   2) position 升序（缺省排最后）；
 *   3) 同序按 id 兜底保证确定性。
 */
export function compareTodoPosition(a: TodoItem, b: TodoItem): number {
  const ra = a.status === 'done' || a.status === 'cancelled' ? 1 : 0;
  const rb = b.status === 'done' || b.status === 'cancelled' ? 1 : 0;
  if (ra !== rb) return ra - rb;
  const pa = a.position ?? Number.MAX_SAFE_INTEGER;
  const pb = b.position ?? Number.MAX_SAFE_INTEGER;
  if (pa !== pb) return pa - pb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ─── 2. WorkingMemoryService（高层 API）─────────────────
// §3.2 DI 友好：构造函数只接 repo（来自 storage 包）
/** replaceTodos 的入参（canonical status：done / cancelled，而非工具侧 completed）。 */
export interface TodoReplaceItem {
  id: string;
  content: string;
  status: TodoStatus;
  priority: TodoPriority;
}

export class WorkingMemoryService {
  /**
   * 条目序号：id 必须唯一，否则同长度文本在同一个 now() 粒度内会互相覆盖
   *   （repo 的 PK 是 item_key）。scratchpad / todo / open_question 共用一个计数器。
   */
  private itemSeq = 0;

  constructor(
    private readonly repo: WorkingMemoryRepository,
    private readonly now: () => IsoTimestamp = () => new Date().toISOString() as IsoTimestamp,
  ) {}

  private nextItemId(prefix: string, at: IsoTimestamp): string {
    this.itemSeq += 1;
    return `${prefix}_${at}_${this.itemSeq}`;
  }

  // ── Scratchpad ──────────────────────────────────────
  upsertScratchpad(sessionId: SessionId, text: string): ScratchpadItem {
    const trimmed = text.trim();
    if (trimmed.length === 0) throw new Error('scratchpad text cannot be empty');
    if (trimmed.length > 300)
      throw new Error(`scratchpad text exceeds 300 chars (got ${trimmed.length})`);
    const at = this.now();
    const item: ScratchpadItem = {
      id: this.nextItemId('sp', at),
      text: trimmed,
      updatedAt: at,
    };
    this.repo.upsert(sessionId, { component: 'scratchpad', item });
    return item;
  }

  clearScratchpad(sessionId: SessionId): void {
    this.repo.clear(sessionId, 'scratchpad');
  }
  listScratchpad(sessionId: SessionId): ScratchpadItem[] {
    return this.repo.listByComponent(sessionId, 'scratchpad').map((p) => p.item as ScratchpadItem);
  }

  // ── TodoStore ────────────────────────────────────────
  /**
   * 覆盖式写入工作集（P0-1 / P0-3）：
   *   - 入参顺序即清单顺序，落库为 position（updated_at 同一毫秒不可靠，不能排序）；
   *   - done / cancelled 默认保留（历史），pruneCompleted=true 时一并清空；
   *   - 清理 + 写入在 repo 层单事务内完成。
   */
  replaceTodos(
    sessionId: SessionId,
    items: readonly TodoReplaceItem[],
    opts: { pruneCompleted?: boolean; source?: TodoSource; planEpoch?: number } = {},
  ): TodoItem[] {
    const now = this.now();
    // 代际：缺省沿用当前代际（新用户消息已由 startNewPlanEpoch 推进）。
    const planEpoch = opts.planEpoch ?? this.currentPlanEpoch(sessionId);
    const source = opts.source ?? 'model';
    const normalized = items.map((it, idx) => {
      const content = it.content.trim();
      if (content.length === 0) throw new Error('todo content cannot be empty');
      return {
        id: it.id,
        content,
        status: it.status,
        priority: it.priority,
        position: idx,
        updatedAt: now,
        source,
        planEpoch,
      } satisfies TodoItem;
    });
    this.repo.replaceTodos(
      sessionId,
      normalized,
      opts.pruneCompleted === undefined ? {} : { pruneCompleted: opts.pruneCompleted },
    );
    return normalized;
  }

  /**
   * 当前计划代际：清单里的最大 planEpoch（legacy / 空清单 = 0）。
   *   包含归档条目 —— 否则旧代际全部归档后 epoch 会回退到 0，新计划与历史混淆。
   */
  currentPlanEpoch(sessionId: SessionId): number {
    let max = 0;
    for (const t of this.listTodos(sessionId)) {
      const epoch = t.planEpoch ?? 0;
      if (epoch > max) max = epoch;
    }
    return max;
  }

  /**
   * 新用户消息开启新计划代际（方案 B）：
   *   - 仅在存在未完成项时推进 epoch；
   *   - 旧代际 pending / in_progress 标记 archived=true（保留历史，但不再注入 / 展示）；
   *   - 已完成 / 已取消项保留为历史，不归档（用户展开任务条仍可看到）。
   */
  startNewPlanEpoch(sessionId: SessionId): PlanEpochChange {
    const active = this.listTodos(sessionId).filter(
      (t) => !t.archived && (t.status === 'pending' || t.status === 'in_progress'),
    );
    const current = this.currentPlanEpoch(sessionId);
    if (active.length === 0) return { epoch: current, archived: 0 };
    const at = this.now();
    const nextEpoch = current + 1;
    for (const t of active) {
      // 归档项也打上新代际编号 —— 否则「当前代际」无从持久化，
      //   新计划会退回 epoch 0 与历史混淆。
      this.repo.upsert(sessionId, {
        component: 'todo',
        item: { ...t, archived: true, planEpoch: nextEpoch, updatedAt: at },
      });
    }
    return { epoch: nextEpoch, archived: active.length };
  }

  /**
   * 增量状态更新（方案 A）：按 id 改 status，不新建条目。
   *   - 未知 / 已归档 id 显式抛错（模型据此改用 todo_write 重建计划）；
   *   - 更新后同时最多一个 in_progress（与 todo_write 同守则）。
   */
  patchTodos(sessionId: SessionId, patches: readonly TodoPatch[]): TodoItem[] {
    const active = this.listTodos(sessionId).filter((t) => !t.archived);
    const byId = new Map(active.map((t) => [t.id, t]));
    const at = this.now();
    const next = new Map(active.map((t) => [t.id, t]));
    for (const p of patches) {
      const existing = byId.get(p.id);
      if (!existing) throw new Error(`todo not found: ${p.id}`);
      next.set(p.id, { ...existing, status: p.status, updatedAt: at });
    }
    const inProgress = [...next.values()].filter((t) => t.status === 'in_progress');
    if (inProgress.length > 1) {
      throw new Error(`at most one todo may be in_progress (got ${inProgress.length})`);
    }
    for (const p of patches) {
      const item = next.get(p.id);
      if (item) this.repo.upsert(sessionId, { component: 'todo', item });
    }
    return this.listTodos(sessionId).filter((t) => !t.archived);
  }

  upsertTodo(
    sessionId: SessionId,
    content: string,
    opts: {
      priority?: TodoPriority;
      status?: TodoStatus;
      source?: TodoSource;
      planEpoch?: number;
    } = {},
  ): TodoItem {
    const trimmed = content.trim();
    if (trimmed.length === 0) throw new Error('todo content cannot be empty');
    const at = this.now();
    // 追加到清单末尾：replaceTodos 写的是 0..n-1，这里取现有最大 position + 1，
    //   避免 position 缺省时退化成按 id 排序（回填多条时顺序不稳定）。
    const maxPosition = this.listTodos(sessionId).reduce(
      (max, t) => Math.max(max, t.position ?? -1),
      -1,
    );
    const item: TodoItem = {
      id: this.nextItemId('todo', at),
      content: trimmed,
      status: opts.status ?? 'pending',
      priority: opts.priority ?? 'medium',
      position: maxPosition + 1,
      updatedAt: at,
      source: opts.source ?? 'model',
      planEpoch: opts.planEpoch ?? this.currentPlanEpoch(sessionId),
    };
    this.repo.upsert(sessionId, { component: 'todo', item });
    return item;
  }

  updateTodoStatus(sessionId: SessionId, todoId: string, status: TodoStatus): void {
    const existing = this.listTodos(sessionId).find((t) => t.id === todoId);
    if (!existing) throw new Error(`todo not found: ${todoId}`);
    this.repo.upsert(sessionId, {
      component: 'todo',
      item: { ...existing, status, updatedAt: this.now() },
    });
  }

  removeTodo(sessionId: SessionId, todoId: string): void {
    this.repo.remove(sessionId, 'todo', todoId);
  }

  listTodos(sessionId: SessionId): TodoItem[] {
    return this.repo
      .listByComponent(sessionId, 'todo')
      .map((p) => p.item as TodoItem)
      .sort(compareTodoPosition);
  }

  // ── FileTouchSet ─────────────────────────────────────
  // §7.3 FileTouchSet 由工具执行时驱动，本卡只暴露 API；
  //   orchestrator / tool-pipeline 在 M3-08 / M5-05 接入。
  recordFileTouch(sessionId: SessionId, path: string, op: FileTouchOp, summary?: string): void {
    this.repo.recordFileTouch({
      sessionId,
      path,
      op,
      ...(summary !== undefined ? { summary } : {}),
    });
  }

  listFileTouches(sessionId: SessionId): FileTouchItem[] {
    return this.repo.listFileTouches(sessionId);
  }

  // ── OpenQuestions ────────────────────────────────────
  upsertOpenQuestion(sessionId: SessionId, question: string, context?: string): OpenQuestionItem {
    const trimmed = question.trim();
    if (trimmed.length === 0) throw new Error('open question cannot be empty');
    const at = this.now();
    const item: OpenQuestionItem = {
      id: this.nextItemId('oq', at),
      question: trimmed,
      ...(context !== undefined ? { context } : {}),
      updatedAt: at,
    };
    this.repo.upsert(sessionId, { component: 'open_question', item });
    return item;
  }

  resolveOpenQuestion(sessionId: SessionId, id: string): void {
    this.repo.remove(sessionId, 'open_question', id);
  }

  listOpenQuestions(sessionId: SessionId): OpenQuestionItem[] {
    return this.repo
      .listByComponent(sessionId, 'open_question')
      .map((p) => p.item as OpenQuestionItem);
  }

  // ── 快照 / 全清 ──────────────────────────────────────
  snapshot(sessionId: SessionId): WorkingMemorySnapshot {
    return {
      sessionId,
      scratchpad: this.listScratchpad(sessionId),
      todos: this.listTodos(sessionId),
      fileTouches: this.listFileTouches(sessionId),
      openQuestions: this.listOpenQuestions(sessionId),
      updatedAt: this.now(),
    };
  }

  clearAll(sessionId: SessionId): void {
    this.repo.clear(sessionId);
  }
}
