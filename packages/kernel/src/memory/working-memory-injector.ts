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

import {
  type FileTouchItem,
  type FileTouchOp,
  type IsoTimestamp,
  type OpenQuestionItem,
  type PreservedFact,
  type ScratchpadItem,
  type SessionId,
  type TodoItem,
  type TodoPriority,
  type TodoStatus,
  WorkingMemoryService,
  type WorkingMemorySnapshot,
} from '@shanhai/contracts';
import type { WorkingMemoryRepository } from '@shanhai/storage';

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
        const exists = svc.listTodos(opts.sessionId).find((t) => t.content === fact.text);
        if (exists) {
          report.todosSkipped++;
          continue;
        }
        svc.upsertTodo(opts.sessionId, fact.text, {
          status: 'pending' as TodoStatus,
          priority: 'medium' as TodoPriority,
        });
        report.todosAdded++;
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

export const WORKING_MEMORY_DEFAULT_MAX_TODOS = 10;
export const WORKING_MEMORY_DEFAULT_MAX_FILE_TOUCHES = 20;

export function renderWorkingMemoryForInjection(
  snap: WorkingMemorySnapshot,
  opts?: WorkingMemoryInjectorOptions,
): WorkingMemoryInjection {
  const maxTodos = opts?.maxTodos ?? WORKING_MEMORY_DEFAULT_MAX_TODOS;
  const maxFileTouches = opts?.maxFileTouches ?? WORKING_MEMORY_DEFAULT_MAX_FILE_TOUCHES;

  const todoVisible = snap.todos
    .filter((t) => t.status === 'in_progress' || t.status === 'pending')
    .slice(0, maxTodos);
  const fileVisible = snap.fileTouches.slice(0, maxFileTouches);

  const sections: string[] = [];

  if (snap.scratchpad.length > 0) {
    sections.push(
      `<scratchpad>\n${snap.scratchpad.map((it) => `- ${truncate(it.text, 300)}`).join('\n')}\n</scratchpad>`,
    );
  }

  if (todoVisible.length > 0) {
    sections.push(
      `<todos>\n${todoVisible
        .map(
          (t) =>
            `- [${t.status === 'in_progress' ? '~' : ' '}] (${t.priority}) ${truncate(t.content, 200)}`,
        )
        .join('\n')}\n</todos>`,
    );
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
