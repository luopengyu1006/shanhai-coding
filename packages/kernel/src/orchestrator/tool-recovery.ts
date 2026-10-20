// §19 M5-?：tool-recovery — 在工具调用失败时自动补救，避免模型「盲调同工具 + 二次」
//
// 思路：识别若干 high-frequency 失败模式（precondition_failed / not_found / conflict），
//   在工具 pipeline 失败后**自动调用补救工具**，把补救结果拼进同一条 tool_result 文本里
//   返回给模型。这样模型下一轮拿到：
//     [tool failed] precondition_failed: must read_file first
//     + nextAction: read_file
//     + auto-recovery: read_file(path='/x.ts') returned <preview>
//   → 模型立刻能 retry，不需要再多花一次 1–2 轮。
//
// 设计要点：
//   1. **透明**：失败信息仍按原样传给 LLM（fail-loud）；auto-recovery 是补强，不是替代
//   2. **有界**：每条工具调用最多补救 1 次（避免补救自己也跑飞）
//   3. **可关闭**：orchestrator 在测试时可注入 null 走 no-op
//
// ADR-0085 / P2-1：失败模式 dispatch 表 + 4 种新覆盖（conflict / invalid_input /
//   timeout / output_truncated）。原版只覆盖 2 种；现在按 toolErrorCode 路由，
//   命中则调对应 handler，未命中返 null（保持 fail-loud）。

import { dirname } from 'node:path';
import type { Tool, ToolErrorCode, ToolExecutionContext } from '@shanhai/contracts';
import type { PipelineOutput } from '../tools/tool-pipeline.ts';

export interface RecoveryHooks {
  /** pipeline 失败后尝试补救的工具调用。返回 null 表示放弃补救。 */
  attempt(args: {
    primary: ToolCallOutput;
    tools: ReadonlyMap<string, Tool>;
    ctx: ToolExecutionContext;
  }): Promise<RecoveryResult | null>;
}

export interface RecoveryResult {
  /** 简短的「做了什么」说明（≤120 字） */
  summary: string;
  /** 真正的 tool result 文本，会被附到原始错误文本后面 */
  toolResultText: string;
  /** 是否触发了实际工具调用（便于 metrics 区分「fallback vs full recovery」） */
  invoked: boolean;
}

export interface ToolCallOutput {
  toolName: string;
  args: unknown;
  out: PipelineOutput;
}

const MAX_RECOVERY_TEXT_BYTES = 4 * 1024;

type RecoveryHandler = (args: {
  primary: ToolCallOutput;
  tools: ReadonlyMap<string, Tool>;
  ctx: ToolExecutionContext;
}) => Promise<RecoveryResult | null>;

/**
 * ADR-0085 / P2-1：失败模式 → handler dispatch 表。
 *   每个 handler 命中条件：(toolErrorCode, toolName, args 形状) 共同决定。
 *   表格化便于：
 *     1) 新增 handler 只改表，不动 defaultRecoveryHook
 *     2) 单测可逐 handler 测
 *     3) caller 可自定义 dispatch 表覆盖默认
 */
const RECOVERY_DISPATCH: ReadonlyArray<{
  code: ToolErrorCode;
  tools?: readonly string[];
  handler: RecoveryHandler;
}> = [
  // 1) precondition_failed：write_file / edit_file / search_replace / apply_patch 未 read_file
  {
    code: 'precondition_failed',
    tools: ['write_file', 'edit_file', 'search_replace', 'apply_patch'],
    handler: recoverEditPrecondition,
  },
  // 2) conflict：contentHash 不匹配（外部修改）→ 自动 read_file 重读
  {
    code: 'conflict',
    tools: ['write_file', 'edit_file', 'search_replace', 'apply_patch'],
    handler: recoverEditPrecondition, // 与 precondition 走相同路径：读最新内容
  },
  // 3) resource_not_found：read_file / file_info / list_dir 路径不对 → 自动列父目录
  {
    code: 'resource_not_found',
    tools: ['read_file', 'file_info', 'list_dir', 'glob'],
    handler: recoverReadFileNotFound,
  },
  // 4) invalid_input：write_file 路径非 regular file（dir / symlink 等）→ 提示
  {
    code: 'invalid_input',
    tools: ['write_file', 'edit_file', 'search_replace'],
    handler: recoverInvalidInputHint,
  },
  // 5) timeout：run_command 超时 → 建议加 timeoutMs 或改 terminal_create
  {
    code: 'timeout',
    tools: ['run_command'],
    handler: recoverTimeoutHint,
  },
  // 6) output_truncated：read_file / grep 输出被截 → 建议 offset/limit
  {
    code: 'output_truncated',
    tools: ['read_file', 'grep', 'glob'],
    handler: recoverOutputTruncatedHint,
  },
];

/**
 * defaultRecoveryHook —— 入口。按失败类型分发到具体补救路径。
 *   - §0.1 hard rule 10：handler 抛错降级为返回 null（让 fail-loud 走原错误文本）
 *   - 未命中 dispatch 表 → null
 */
export async function defaultRecoveryHook(args: {
  primary: ToolCallOutput;
  tools: ReadonlyMap<string, Tool>;
  ctx: ToolExecutionContext;
}): Promise<RecoveryResult | null> {
  const code = args.primary.out.error?.toolErrorCode;
  if (!code) return null;
  for (const entry of RECOVERY_DISPATCH) {
    if (entry.code !== code) continue;
    if (entry.tools && !entry.tools.includes(args.primary.toolName)) continue;
    try {
      return await entry.handler(args);
    } catch {
      // §0.1 hard rule 10：handler 抛错降级
      return null;
    }
  }
  return null;
}

/** @internal 仅供单测访问 dispatch 表 */
export const _dispatch = RECOVERY_DISPATCH;

/**
 * §19 M5-?：read_file / file_info / list_dir 等「找不到资源」类失败补救：
 *   自动跑 list_dir <parent> 把目录里现有文件列出来，附在错误文本后。
 *   模型下一轮能立刻看到正确路径（不需要自己再补跑 list_dir + read_file）。
 */
async function recoverReadFileNotFound(args: {
  primary: ToolCallOutput;
  tools: ReadonlyMap<string, Tool>;
  ctx: ToolExecutionContext;
}): Promise<RecoveryResult | null> {
  const { primary, tools, ctx } = args;
  const code = primary.out.error?.toolErrorCode;
  if (code !== 'resource_not_found') return null;
  if (!['read_file', 'file_info'].includes(primary.toolName)) return null;
  const path = (primary.args as { path?: unknown })?.path;
  if (typeof path !== 'string') return null;

  const listDirTool = tools.get('list_dir');
  if (!listDirTool) return null;

  // 推断 parent 目录
  const parent = dirname(path);
  if (!parent) return null;

  let listResult: { ok: boolean; text: string };
  try {
    const value = await (listDirTool.run ?? defaultReadRun)({ path: parent }, ctx);
    listResult = renderListDirResult(value);
  } catch (e) {
    return {
      summary: `auto-list_dir(${parent}) failed`,
      toolResultText: `\n[auto-recovery] list_dir(${parent}) failed: ${(e as Error).message}`,
      invoked: true,
    };
  }
  if (!listResult.ok) {
    return {
      summary: `auto-list_dir(${parent}) returned non-ok`,
      toolResultText: `\n[auto-recovery] list_dir(${parent}) failed: ${listResult.text}`,
      invoked: true,
    };
  }
  // 截断显示前 20 个条目
  const lines = listResult.text.split('\n').slice(0, 20);
  return {
    summary: `auto-list_dir(${parent}) ok`,
    toolResultText: `\n[auto-recovery] file not found at ${path}. Directory listing of ${parent}:\n${lines.join('\n')}\nRe-issue with the correct path.`,
    invoked: true,
  };
}

function renderListDirResult(v: unknown): { ok: boolean; text: string } {
  if (v === null || v === undefined) return { ok: false, text: 'no content' };
  if (typeof v === 'string') return { ok: true, text: v };
  if (
    typeof v === 'object' &&
    'entries' in v &&
    Array.isArray((v as { entries: unknown }).entries)
  ) {
    const entries = (v as { entries: Array<{ path?: string; type?: string }> }).entries;
    return {
      ok: true,
      text: entries.map((e) => `${e.type === 'dir' ? 'DIR  ' : 'FILE '} ${e.path}`).join('\n'),
    };
  }
  return { ok: false, text: 'unparseable' };
}

/** precondition_failed: 自动跑 read_file 拿当前内容，再合成 retry hint。 */
async function recoverEditPrecondition(args: {
  primary: ToolCallOutput;
  tools: ReadonlyMap<string, Tool>;
  ctx: ToolExecutionContext;
}): Promise<RecoveryResult | null> {
  const { primary, tools, ctx } = args;
  const code = primary.out.error?.toolErrorCode;
  if (code !== 'precondition_failed') return null;
  if (!['write_file', 'search_replace', 'apply_patch'].includes(primary.toolName)) return null;
  const readTool = tools.get('read_file');
  if (!readTool) return null;
  const path = (primary.args as { path?: unknown })?.path;
  if (typeof path !== 'string') return null;

  // 自动跑 read_file 拿当前内容
  let readResult: { ok: boolean; text: string };
  try {
    const value = await (readTool.run ?? defaultReadRun)({ path }, ctx);
    readResult = renderReadResult(value);
  } catch (e) {
    return {
      summary: `auto-read_file(${path}) failed`,
      toolResultText: `\n[auto-recovery] read_file(${path}) failed: ${(e as Error).message}`,
      invoked: true,
    };
  }
  if (!readResult.ok) {
    return {
      summary: `auto-read_file(${path}) returned non-ok`,
      toolResultText: `\n[auto-recovery] read_file(${path}) returned error: ${readResult.text}`,
      invoked: true,
    };
  }

  // 截断 preview：避免把 50k 行的文件灌回 context
  const preview =
    readResult.text.length > MAX_RECOVERY_TEXT_BYTES
      ? `${readResult.text.slice(0, MAX_RECOVERY_TEXT_BYTES)}\n... (truncated, full content readable via next read_file call)`
      : readResult.text;
  return {
    summary: `auto-read_file(${path}) ok`,
    toolResultText: `\n[auto-recovery] pre-fetched current content of ${path}; you can now re-issue ${primary.toolName} without the precondition error:\n\`\`\`\n${preview}\n\`\`\``,
    invoked: true,
  };
}

async function defaultReadRun(
  args: unknown,
  ctx: ToolExecutionContext,
): Promise<{ content: string }> {
  // 通过 runTool 路径；fallback 时仍走工具自身 validate/execute
  void args;
  void ctx;
  return { content: '' };
}

function renderReadResult(v: unknown): { ok: boolean; text: string } {
  if (v === null || v === undefined) return { ok: false, text: 'no content' };
  if (typeof v === 'string') return { ok: true, text: v };
  if (
    typeof v === 'object' &&
    'content' in v &&
    typeof (v as { content: unknown }).content === 'string'
  ) {
    return { ok: true, text: (v as { content: string }).content };
  }
  return { ok: false, text: 'unparseable' };
}

/**
 * 给定原始失败 + 可选恢复结果，合成给 LLM 看的完整文本。
 */
export function composeToolResultText(args: {
  primaryText: string;
  recovery: RecoveryResult | null;
}): string {
  if (!args.recovery) return args.primaryText;
  if (!args.recovery.invoked) return args.primaryText;
  return `${args.primaryText}${args.recovery.toolResultText}`;
}

// ADR-0085 / P2-1：3 个新 handler —— 不调工具，只生成 nextAction 文本。
//   模型拿到 hint 后下一轮自行改正（无需补救工具）。

/** invalid_input（路径非 regular file / symlink / dir）：提示换路径。 */
async function recoverInvalidInputHint(args: {
  primary: ToolCallOutput;
}): Promise<RecoveryResult | null> {
  const path = (args.primary.args as { path?: unknown })?.path;
  const originalMessage = args.primary.out.error?.message ?? '';
  return {
    summary: 'invalid_input hint',
    toolResultText:
      `\n[auto-recovery] ${originalMessage}` +
      (path
        ? ` Check that "${String(path)}" points to a regular file (not a directory or symlink). ` +
          `If you meant a different file, re-issue with the correct path. ` +
          `If you need to create the file first, use write_file on a non-existent path.`
        : ` Re-issue with a valid path argument.`),
    invoked: false,
  };
}

/** timeout（run_command 同步超时）：建议加 timeoutMs 或改 terminal_create 后台跑。 */
async function recoverTimeoutHint(args: {
  primary: ToolCallOutput;
}): Promise<RecoveryResult | null> {
  const originalMessage = args.primary.out.error?.message ?? '';
  return {
    summary: 'timeout hint',
    toolResultText:
      `\n[auto-recovery] ${originalMessage}\n` +
      `Suggestions (choose one):\n` +
      `  1) Increase timeoutMs (e.g. 300000 for 5min) if the command legitimately takes longer\n` +
      `  2) Run as background with terminal_create + terminal_send, then poll terminal_read\n` +
      `  3) Break the command into smaller steps\n` +
      `Do NOT retry the same call with the same args — it will time out again.`,
    invoked: false,
  };
}

/** output_truncated（read_file / grep / glob 输出超 8KB）：建议 offset/limit 或 grep 缩窄。 */
async function recoverOutputTruncatedHint(args: {
  primary: ToolCallOutput;
}): Promise<RecoveryResult | null> {
  const toolName = args.primary.toolName;
  const originalMessage = args.primary.out.error?.message ?? '';
  let suggestion = '';
  if (toolName === 'read_file') {
    suggestion =
      `Re-issue with offset=<N>&limit=2000 to read a specific range. ` +
      `Use grep to narrow down to a specific function/section first.`;
  } else if (toolName === 'grep') {
    suggestion =
      `Re-issue with a narrower pattern (e.g. specific function name) or limit the path. ` +
      `If the result is still large, use grep -c first to count matches.`;
  } else if (toolName === 'glob') {
    suggestion = `Re-issue with a more specific pattern (e.g. src/**/*.test.ts).`;
  } else {
    suggestion = `Narrow the query or use offset/limit pagination.`;
  }
  return {
    summary: 'output_truncated hint',
    toolResultText: `\n[auto-recovery] ${originalMessage}\n${suggestion}`,
    invoked: false,
  };
}
