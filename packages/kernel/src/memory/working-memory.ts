// SPEC §7.3 / §19 M3-06 — WorkingMemory 骨架（四组件）
//   §7.3 工作记忆组件：
//     * Scratchpad    —— 自由文本条目（≤ 300 字），每轮 <scratchpad> 块注入
//     * TodoStore     —— 结构化任务清单，状态/优先级，每轮压缩视图注入
//     * FileTouchSet  —— 本会话触碰过的文件（path/op/count/lastAt）
//     * OpenQuestions —— 模型标记的待决疑问
//   §3.2 DI：WorkingMemoryRepository 由 kernel runtime 注入
//   §7.3「压缩后 PreservedFact 回填」由 M3-08 接入；本卡只交付 4 组件的
//   CRUD + 压缩视图渲染（不依赖 l1-compactor / l2-compactor）。

import type {
  FileTouchItem,
  FileTouchOp,
  IsoTimestamp,
  OpenQuestionItem,
  ScratchpadItem,
  SessionId,
  TodoItem,
  TodoPriority,
  TodoStatus,
  WorkingMemorySnapshot,
} from '@shanhai/contracts';
import type { WorkingMemoryRepository } from '@shanhai/storage';

// ─── 1. 压缩视图（每轮注入）───────────────────────────
// §7.3 表格：每轮注入「压缩视图」
//   * TodoStore: 仅 in_progress + pending 前 10 项
//   * FileTouchSet: 仅本会话最近 20 条 path
//   * Scratchpad: 全部
//   * OpenQuestions: 全部
export interface RenderedWorkingMemory {
  scratchpadBlock: string;
  todosBlock: string;
  fileTouchesBlock: string;
  openQuestionsBlock: string;
  fullBlock: string;
}

export const MAX_TODOS_VISIBLE = 10;
export const MAX_FILE_TOUCHES_VISIBLE = 20;

export function renderWorkingMemory(snap: WorkingMemorySnapshot): RenderedWorkingMemory {
  const sp = snap.scratchpad.map((it) => `- ${truncate(it.text, 300)}`).join('\n');
  const todoVisible = snap.todos
    .filter((t) => t.status === 'in_progress' || t.status === 'pending')
    .slice(0, MAX_TODOS_VISIBLE)
    .map(
      (t) =>
        `- [${t.status === 'in_progress' ? '~' : ' '}] (${t.priority}) ${truncate(t.content, 200)}`,
    )
    .join('\n');
  const fileVisible = snap.fileTouches
    .slice(0, MAX_FILE_TOUCHES_VISIBLE)
    .map(renderFileTouch)
    .join('\n');
  const oq = snap.openQuestions
    .map((q) => `- ${truncate(q.question, 300)}${q.context ? `\n    context: ${q.context}` : ''}`)
    .join('\n');

  const sections: string[] = [];
  if (sp) sections.push(`<scratchpad>\n${sp}\n</scratchpad>`);
  if (todoVisible) sections.push(`<todos>\n${todoVisible}\n</todos>`);
  if (fileVisible) sections.push(`<file_touches>\n${fileVisible}\n</file_touches>`);
  if (oq) sections.push(`<open_questions>\n${oq}\n</open_questions>`);

  return {
    scratchpadBlock: sp,
    todosBlock: todoVisible,
    fileTouchesBlock: fileVisible,
    openQuestionsBlock: oq,
    fullBlock: sections.join('\n\n'),
  };
}

function renderFileTouch(t: FileTouchItem): string {
  const base = `- ${t.op.padEnd(6)} ${t.path} × ${t.count}  (last: ${t.lastAt})`;
  return t.summary ? `${base}\n    summary: ${t.summary}` : base;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

// ─── 2. WorkingMemoryService（高层 API）─────────────────
// §3.2 DI 友好：构造函数只接 repo（来自 storage 包）
export class WorkingMemoryService {
  constructor(
    private readonly repo: WorkingMemoryRepository,
    private readonly now: () => IsoTimestamp = () => new Date().toISOString() as IsoTimestamp,
  ) {}

  // ── Scratchpad ──────────────────────────────────────
  upsertScratchpad(sessionId: SessionId, text: string): ScratchpadItem {
    const trimmed = text.trim();
    if (trimmed.length === 0) throw new Error('scratchpad text cannot be empty');
    if (trimmed.length > 300)
      throw new Error(`scratchpad text exceeds 300 chars (got ${trimmed.length})`);
    const item: ScratchpadItem = {
      id: `sp_${trimmed.length}_${this.now().slice(11, 19)}`,
      text: trimmed,
      updatedAt: this.now(),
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
  upsertTodo(
    sessionId: SessionId,
    content: string,
    opts: { priority?: TodoPriority; status?: TodoStatus } = {},
  ): TodoItem {
    const trimmed = content.trim();
    if (trimmed.length === 0) throw new Error('todo content cannot be empty');
    const item: TodoItem = {
      id: `todo_${trimmed.length}_${this.now().slice(11, 19)}`,
      content: trimmed,
      status: opts.status ?? 'pending',
      priority: opts.priority ?? 'medium',
      updatedAt: this.now(),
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
    return this.repo.listByComponent(sessionId, 'todo').map((p) => p.item as TodoItem);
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
    const item: OpenQuestionItem = {
      id: `oq_${trimmed.length}_${this.now().slice(11, 19)}`,
      question: trimmed,
      ...(context !== undefined ? { context } : {}),
      updatedAt: this.now(),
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

// ─── 3. WorkingMemory — §7.7 MemoryService.working 字段 ─
//   提供给 MemoryService.recall() 把工作记忆一并装入 injection
//   本卡是骨架：M3-08 接入 PreservedFact 回填；M3-06 仅暴露 read 接口。
export interface WorkingMemoryView {
  snapshot(sessionId: SessionId): WorkingMemorySnapshot;
  render(sessionId: SessionId): RenderedWorkingMemory;
}

export class WorkingMemory implements WorkingMemoryView {
  constructor(private readonly svc: WorkingMemoryService) {}
  snapshot(sessionId: SessionId): WorkingMemorySnapshot {
    return this.svc.snapshot(sessionId);
  }
  render(sessionId: SessionId): RenderedWorkingMemory {
    return renderWorkingMemory(this.svc.snapshot(sessionId));
  }
}
