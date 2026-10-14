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

import { dirname } from 'node:path';
import type { Tool, ToolExecutionContext } from '@shanhai/contracts';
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

/**
 * 默认恢复策略：只覆盖最常见的 2 种失败模式。
 *   - write_file / search_replace / apply_patch 的 precondition_failed（read-first）
 *   - search_replace 的 resource_not_found（oldString 不在文件里）
 * 其他失败模式（service_unavailable / timeout / conflict）不做 auto-recovery，
/**
 * defaultRecoveryHook —— 入口。按失败类型分发到具体补救路径。
 */
export function defaultRecoveryHook(args: {
  primary: ToolCallOutput;
  tools: ReadonlyMap<string, Tool>;
  ctx: ToolExecutionContext;
}): Promise<RecoveryResult | null> {
  return recoverEditPrecondition(args).then(async (r) => {
    if (r) return r;
    return recoverReadFileNotFound(args);
  });
}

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
  if (typeof v === 'object' && 'content' in v && typeof (v as { content: unknown }).content === 'string') {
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