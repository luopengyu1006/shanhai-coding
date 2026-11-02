// SPEC §7.3 / §19 M3-08 — WorkingMemoryInjector + PreservedFact 回填
//   §7.3 工作记忆组件注入到 system prompt 的格式：
//     * Scratchpad / OpenQuestions：每轮全量注入
//     * TodoStore：仅 in_progress + pending 前 10 项
//     * FileTouchSet：前 20 条 path
//   §6.2 / §7.3 关键约束：压缩后 PreservedFact 同步回填到对应组件
//     （decision→Scratchpad / todo→TodoStore / file_changed→FileTouchSet）
//
// 关键不变量：
//   1) 渲染确定性（无时间戳/无 sessionId 进入 block；同输入两次渲染字节相同）
//   2) cachePrefixHash 稳定（§10.5 可缓存前缀 [3]）
//   3) PreservedFact 回填 idempotent（已存在的 todo/file_changed 不重复添加）
//   4) FileTouchSet 只记录路径摘要不记录全文（§7.3 抗压缩遗忘的最后一道防线）

import type {
  FileTouchItem,
  FileTouchOp,
  IsoTimestamp,
  OpenQuestionItem,
  PreservedFact,
  ScratchpadItem,
  SessionId,
  TodoItem,
  TodoPriority,
  WorkingMemorySnapshot,
} from '@shanhai/contracts';
import { formatTodoProgress, tallyTodoProgress } from '@shanhai/contracts';
import type { WorkingMemoryRepository } from '@shanhai/storage';
import { compareTodoPosition, WorkingMemoryService } from './working-memory.ts';

// ─── 1. PreservedFact → WorkingMemory 回填 ────────────
// §6.2 / §7.3：压缩后的事实必须落进 working memory，
//   下轮组装上下文时被 renderForInjection 注入。
// kind 映射（§7.3）：
//   decision     → Scratchpad（条目摘要）
//   todo         → TodoStore
//   file_changed → FileTouchSet
//   constraint   → Scratchpad（不可变约束）
//   error_resolved → Scratchpad
//   api_contract → Scratchpad
//   user_preference → Scratchpad
//
// 接线点（M3-08）：Orchestrator.maybeCompactContext / maybeHealOverflow 在
//   compactContext 返回后调用 backfillCompactionFacts → 本函数；
//   facts 来自 compression 的 summarize hook（runtime 用 LLM 输出的 FACTS 段解析）。
export interface PreservedFactBackfillOptions {
  sessionId: SessionId;
  facts: readonly PreservedFact[];
  // 同 run 内的重复回填需要 idempotent：todo id / file path 都用 refs[].toolCallId 哈希
  idempotency?: (fact: PreservedFact) => string;
}

export interface PreservedFactBackfillReport {
  scratchpadAdded: number;
  todosAdded: number;
  fileTouchesAdded: number;
  // 已存在未新增（idempotent 命中）
  scratchpadSkipped: number;
  todosSkipped: number;
  fileTouchesSkipped: number;
}

export function backfillPreservedFacts(
  svc: WorkingMemoryService,
  opts: PreservedFactBackfillOptions,
): PreservedFactBackfillReport {
  const report: PreservedFactBackfillReport = {
    scratchpadAdded: 0,
    todosAdded: 0,
    fileTouchesAdded: 0,
    scratchpadSkipped: 0,
    todosSkipped: 0,
    fileTouchesSkipped: 0,
  };

  for (const fact of opts.facts) {
    switch (fact.kind) {
      case 'todo': {
        // 方案 B：压缩摘要里的 todo 是「历史文本」，不是当前计划的真值。
        //   过去每次压缩都 upsert 成 pending，14 次压缩就凭空长出 17 条幽灵待办。
        //   这里只跳过（不计新增），当前计划的真值始终以 todo_write / todo_patch 为准。
        report.todosSkipped++;
        break;
      }
      case 'file_changed': {
        const path = fact.refs.find((r) => r.filePath)?.filePath;
        if (!path) {
          // 没有 filePath 的 file_changed 转 Scratchpad
          ensureScratchpad(svc, opts.sessionId, fact.text, report);
          break;
        }
        const existing = svc.listFileTouches(opts.sessionId).find((t) => t.path === path);
        if (existing) {
          report.fileTouchesSkipped++;
          continue;
        }
        svc.recordFileTouch(opts.sessionId, path, 'write' as FileTouchOp, fact.text);
        report.fileTouchesAdded++;
        break;
      }
      case 'decision':
      case 'constraint':
      case 'error_resolved':
      case 'api_contract':
      case 'user_preference': {
        ensureScratchpad(svc, opts.sessionId, fact.text, report);
        break;
      }
    }
  }

  return report;
}

function ensureScratchpad(
  svc: WorkingMemoryService,
  sessionId: SessionId,
  text: string,
  report: PreservedFactBackfillReport,
): void {
  const trimmed = text.length > 300 ? `${text.slice(0, 299)}…` : text;
  const existing = svc.listScratchpad(sessionId).find((s) => s.text === trimmed);
  if (existing) {
    report.scratchpadSkipped++;
    return;
  }
  svc.upsertScratchpad(sessionId, trimmed);
  report.scratchpadAdded++;
}

// ─── 2. WorkingMemoryInjector 顶层 ──────────────────────
// §7.3 「每轮注入压缩视图」
export interface WorkingMemoryInjection {
  block: string;
  tokens: number;
  // 实际注入的四组件条目数（用于 trace / 调优）
  counts: {
    scratchpad: number;
    todos: number;
    fileTouches: number;
    openQuestions: number;
  };
}

export interface WorkingMemoryInjectorOptions {
  // §7.3 单组件上限（与 working-memory.ts 默认一致；可被覆盖）
  maxTodos?: number;
  maxFileTouches?: number;
  // block 整体 token 上限；超过则进一步裁剪
  capTokens?: number;
}

/**
 * 注入的 todo 上限：in_progress（最多 1）+ 后续 2 项 pending。
 *   旧值 10 让模型每轮看到一长串清单，更容易「最后批量回写」；
 *   只给当前动作 + 下一步，配合 todo_patch 增量推进。
 */
export const WORKING_MEMORY_DEFAULT_MAX_TODOS = 3;
export const WORKING_MEMORY_DEFAULT_MAX_FILE_TOUCHES = 20;

const TODO_PRIORITY_RANK: Record<TodoPriority, number> = { high: 0, medium: 1, low: 2 };

/**
 * 注入视图的排序（P0-2）：
 *   1) in_progress 先于 pending（截断时不能把「正在做」的项挤掉）
 *   2) 同状态下 high → medium → low
 *   3) 最后按 position 保持清单原序（同毫秒批量写入时 updated_at 不可靠）
 */
export function sortTodosForInjection(todos: readonly TodoItem[]): TodoItem[] {
  return [...todos].sort((a, b) => {
    const sa = a.status === 'in_progress' ? 0 : 1;
    const sb = b.status === 'in_progress' ? 0 : 1;
    if (sa !== sb) return sa - sb;
    const pa = TODO_PRIORITY_RANK[a.priority] ?? 1;
    const pb = TODO_PRIORITY_RANK[b.priority] ?? 1;
    if (pa !== pb) return pa - pb;
    return compareTodoPosition(a, b);
  });
}

export function renderWorkingMemoryForInjection(
  snap: WorkingMemorySnapshot,
  opts?: WorkingMemoryInjectorOptions,
): WorkingMemoryInjection {
  const maxTodos = opts?.maxTodos ?? WORKING_MEMORY_DEFAULT_MAX_TODOS;
  const maxFileTouches = opts?.maxFileTouches ?? WORKING_MEMORY_DEFAULT_MAX_FILE_TOUCHES;

  // 方案 B：只注入「当前代际」的未完成项。
  //   旧代际 / 归档项是历史，不再进入模型视野（避免模型去推进早已过期的任务）。
  const liveTodos = snap.todos.filter((t) => t.archived !== true);
  const currentEpoch = liveTodos.reduce((max, t) => Math.max(max, t.planEpoch ?? 0), 0);
  const activeTodos = liveTodos.filter(
    (t) =>
      (t.planEpoch ?? 0) === currentEpoch && (t.status === 'in_progress' || t.status === 'pending'),
  );
  const todoVisible = sortTodosForInjection(activeTodos).slice(0, maxTodos);
  const hiddenTodos = activeTodos.length - todoVisible.length;
  const progress = tallyTodoProgress(liveTodos);
  const fileVisible = snap.fileTouches.slice(0, maxFileTouches);

  const sections: string[] = [];

  if (snap.scratchpad.length > 0) {
    sections.push(
      `<scratchpad>\n${snap.scratchpad.map((it) => `- ${truncate(it.text, 300)}`).join('\n')}\n</scratchpad>`,
    );
  }

  // P0-1：统计行让模型知道「工作集之外还有已完成历史」，避免回写时误以为清单被清空；
  //   截断时显式提示，并指向 todo_read 读回全量。
  if (liveTodos.length > 0) {
    const lines = [`统计：${formatTodoProgress(progress)}`];
    for (const t of todoVisible) {
      // 带 id：模型可以用 todo_patch 按 id 增量改状态，不必整表回写。
      lines.push(
        `- [${t.status === 'in_progress' ? '~' : ' '}] (${t.priority}) ${t.id}: ${truncate(t.content, 200)}`,
      );
    }
    if (hiddenTodos > 0) {
      lines.push(
        `- …另有 ${hiddenTodos} 条待办未展示（todo_read 查看完整清单，todo_patch 按 id 更新）`,
      );
    }
    sections.push(`<todos>\n${lines.join('\n')}\n</todos>`);
  }

  if (fileVisible.length > 0) {
    sections.push(
      `<file_touches>\n${fileVisible.map(renderFileTouch).join('\n')}\n</file_touches>`,
    );
  }

  if (snap.openQuestions.length > 0) {
    sections.push(
      `<open_questions>\n${snap.openQuestions
        .map(
          (q) => `- ${truncate(q.question, 300)}${q.context ? `\n    context: ${q.context}` : ''}`,
        )
        .join('\n')}\n</open_questions>`,
    );
  }

  let block = sections.join('\n\n');
  if (sections.length === 0) block = '';

  return {
    block,
    tokens: estimateBlockTokens(block),
    counts: {
      scratchpad: snap.scratchpad.length,
      todos: todoVisible.length,
      fileTouches: fileVisible.length,
      openQuestions: snap.openQuestions.length,
    },
  };
}

function renderFileTouch(t: FileTouchItem): string {
  const base = `- ${t.op.padEnd(6)} ${t.path} × ${t.count}  (last: ${t.lastAt})`;
  return t.summary ? `${base}\n    summary: ${t.summary}` : base;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

// ─── 3. 简单 token 估算（不引入循环依赖）────────────
// §7.3 block 总长 ≤ 0.03 × window（默认），用粗略 chars/3 即可
export function estimateBlockTokens(block: string): number {
  if (block.length === 0) return 0;
  return Math.ceil(block.length / 3);
}

// ─── 4. 工厂 ────────────────────────────────────────
export interface CreateWorkingMemoryInjectorOptions {
  repo: WorkingMemoryRepository;
  now?: () => IsoTimestamp;
}

export function createWorkingMemoryService(
  opts: CreateWorkingMemoryInjectorOptions,
): WorkingMemoryService {
  return new WorkingMemoryService(
    opts.repo,
    opts.now ?? (() => new Date().toISOString() as IsoTimestamp),
  );
}

// ─── 5. 默认 options 工厂 ────────────────────────────
export function defaultInjectorOptions(): Required<WorkingMemoryInjectorOptions> {
  return {
    maxTodos: WORKING_MEMORY_DEFAULT_MAX_TODOS,
    maxFileTouches: WORKING_MEMORY_DEFAULT_MAX_FILE_TOUCHES,
    capTokens: 0,
  };
}

// ─── 6. 类型 re-export 供外部使用 ──────────────────
export type { FileTouchItem, OpenQuestionItem, ScratchpadItem, TodoItem };
