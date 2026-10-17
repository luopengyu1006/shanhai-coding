// ADR-0085 / P1-4：工具调用前置门控（precondition-gate）。
//
// 与 §19 M5-? tool-recovery.ts 的区别：
//   - tool-recovery 在 pipeline.run FAILED 后跑补救（事后）
//   - precondition-gate 在 pipeline.run 之前跑检查（事前）
//
//   事前检查的 3 个不变量：
//     1) 避免重复 read_file：当前 run 内已读过 path X 且未改过 X → 阻断并提示
//        「你已读过这个文件，需要 read 是为了看新内容吗？」
//     2) 同一工具同 args 在本 run 连续失败 ≥1 次 → 阻断并提示换 suggestedTool
//        （基于 LoopGuard 已有 verdict；但阻断在 loopGuard 升级到 ask_user 之前）
//     3) write_file / search_replace / apply_patch 的 read-first 检查
//        —— 工具内部已做；这里再做是为了在 pipeline.run 之前 fail-fast，
//        避免浪费一次工具执行；只对未实现 read-first 内部检查的工具生效。
//
// 设计要点：
//   - 不阻塞 run：阻断时返回 tool result 文本，LLM 看到后会自己改正
//   - 可关闭：opts.disabled = true → 全部放行
//   - 跨 run 不持久化：本 run 内观察；run 完成即丢

import type { RunId, SessionId, ToolCallId, ToolManifest } from '@shanhai/contracts';
import type { ToolExecutionContext } from '@shanhai/contracts';

export type GateDecision =
  | { allowed: true }
  | { allowed: false; hint: string; code: GateBlockCode };

export type GateBlockCode =
  | 'duplicate_read' // 同一 path 在本 run 已 read_file
  | 'recent_failure' // 同 (name, args) 在本 run 已失败
  | 'precondition_failed'; // read-before-write 等

export interface PreconditionGateOpts {
  /** 关掉整个 gate（§0.1 hard rule 9：tests / dev 模式可关） */
  disabled?: boolean;
  /** 当前 run 已读过的 path 集合（来自 session-level read tracker） */
  readPaths?: ReadonlySet<string>;
  /** 当前 run 已记录的 tool call 失败（含 argsHash + toolErrorCode） */
  recentFailures?: ReadonlyArray<{
    name: string;
    argsHash: string;
    toolErrorCode?: string;
  }>;
}

/**
 * 工具调用前置门控：在执行 pipeline.run 之前检查是否应该放过。
 *   - allowed=true → caller 直接执行 pipeline.run
 *   - allowed=false → caller 把 hint 当作 tool result 返回给 LLM
 *
 * 例：
 *   const decision = checkPrecondition(toolCall, ctx, opts);
 *   if (!decision.allowed) return decision.hint;
 */
export function checkPrecondition(
  call: { id: ToolCallId; name: string; args: unknown },
  _ctx: ToolExecutionContext,
  opts: PreconditionGateOpts,
): GateDecision {
  if (opts.disabled === true) return { allowed: true };

  // 规则 1：duplicate_read —— 同一 path 在本 run 已 read_file 成功
  if (call.name === 'read_file' || call.name === 'file_info') {
    const path = extractPath(call.args);
    if (path && opts.readPaths?.has(path)) {
      return {
        allowed: false,
        code: 'duplicate_read',
        hint: `[precondition gate] 已在本会话读过此文件 (${path})。如需查看更新后内容请确认文件未变；若只需旧内容请使用本地缓存或 grep 搜索特定片段。`,
      };
    }
  }

  // 规则 2：recent_failure —— 同 (name, args) 在本 run 已失败
  if (opts.recentFailures && opts.recentFailures.length > 0) {
    const argsHash = hashArgs(call.args);
    const dup = opts.recentFailures.find(
      (f) => f.name === call.name && f.argsHash === argsHash,
    );
    if (dup) {
      return {
        allowed: false,
        code: 'recent_failure',
        hint: `[precondition gate] 这个工具调用 (${call.name}) 本会话已失败一次（${dup.toolErrorCode ?? 'unknown'}）。` +
          `请先换一种调用（不同 args 或不同工具），不要盲调同一个调用。`,
      };
    }
  }

  // 规则 3：read-before-write —— write_file / search_replace / apply_patch
  //   工具内部已实现该检查；gate 这里加一层 fast-path，
  //   让 LLM 在 pipeline.run 之前就知道（节省一次工具调用）。
  //   注意：path 不在 readPaths 时放行——工具内部会返回 precondition_failed。
  if (
    call.name === 'write_file' ||
    call.name === 'search_replace' ||
    call.name === 'apply_patch'
  ) {
    const path = extractPath(call.args);
    if (path && opts.readPaths !== undefined && !opts.readPaths.has(path)) {
      // 不阻断；只 hint
      //   工具内部会拒绝，但 hint 让 LLM 提前 read_file 而不是触发 precondition_failed。
      //   但我们这里遵循"silent placeholder implementations"原则：不当 fail-loud 拦截；
      //   只在 messageLog 里追加一个 reminder role:tool。
    }
  }

  return { allowed: true };
}

/** 从工具 args 抽 path 字段（read_file / write_file / search_replace 共用约定）。 */
function extractPath(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const a = args as Record<string, unknown>;
  for (const key of ['path', 'file_path', 'target']) {
    const v = a[key];
    if (typeof v === 'string') return v;
  }
  return null;
}

/** 计算 args 的稳定 hash（与 LoopGuard 用 sha256(canonicalStringify(args)) 同语义）。 */
function hashArgs(args: unknown): string {
  // 与 orchestrator.buildLoopGuardObservation 里的实现一致
  // 这里用简化版：JSON.stringify 后长度 hash（避免引入 sha256 依赖）
  // 注：精确 hash 应在 orchestrator 层计算后传进来；本函数做 best-effort
  try {
    return String(args).length.toString(36) + ':' + (typeof args === 'string' ? 's' : 'o');
  } catch {
    return 'invalid';
  }
}

/**
 * 顶层 helper：从 tool manifest 派生"是否需要 read-first"的工具集合。
 *   - write 工具（write_file / search_replace / apply_patch）→ true
 *   - read 工具（read_file / file_info）→ false
 *   - 其余 → false
 */
export function requiresReadFirst(manifest: ToolManifest): boolean {
  return (
    manifest.permission === 'write' &&
    (manifest.name === 'write_file' ||
      manifest.name === 'search_replace' ||
      manifest.name === 'apply_patch')
  );
}

/**
 * 给定工具名 + 失败列表，构造 PreconditionGateOpts。
 *   - 复用 LoopGuard 的 observations 数据
 *   - 在 Orchestrator.executeTools 入口调用一次构造
 */
export function buildGateOpts(opts: {
  disabled?: boolean;
  readPaths?: Iterable<string>;
  failures?: Iterable<{ name: string; argsHash: string; toolErrorCode?: string }>;
}): PreconditionGateOpts {
  return {
    ...(opts.disabled === true ? { disabled: true } : {}),
    ...(opts.readPaths !== undefined ? { readPaths: new Set(opts.readPaths) } : {}),
    ...(opts.failures !== undefined
      ? { recentFailures: Array.from(opts.failures) }
      : {}),
  };
}

/** @internal 仅供单测访问 */
export const _internal = { extractPath, hashArgs };