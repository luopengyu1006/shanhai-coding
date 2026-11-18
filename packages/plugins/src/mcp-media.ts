// ADR-0091：MCP 工具结果媒体（图片）提取与透传的共享实现。
//   - MCP `tools/call` 的 content[] 可含 {type:'image', data(base64), mimeType}；
//   - isError 结果同样可携带（浏览器失败自截图是修复链路的核心输入），
//     因此错误也走 McpToolError 携带 media，而不是只丢文本。
import type { ToolResultMedia } from '@shanhai/contracts';

export interface McpToolMediaOutput {
  /** structuredContent（若有）或拼接文本；均无时为原始 content 数组（与旧 callTool 语义一致）。 */
  value: unknown;
  /** content[] 中的图片块（base64，无 data: 前缀）。 */
  media: ToolResultMedia[];
}

/**
 * MCP isError 结果的富错误：media 透传给上层（pipeline → ToolResult.Err.media）。
 *   payload 为 server 返回的 structuredContent（若有），便于诊断。
 */
export class McpToolError extends Error {
  readonly media: ToolResultMedia[];
  readonly payload: unknown;

  constructor(message: string, media: ToolResultMedia[] = [], payload: unknown = undefined) {
    super(message);
    this.name = 'McpToolError';
    this.media = media;
    this.payload = payload;
  }
}

type McpContentItem = { type?: string; text?: string; data?: string; mimeType?: string };
type McpCallResult = {
  content?: McpContentItem[];
  structuredContent?: unknown;
  isError?: boolean;
};

/** 从 content[] 提取图片块。畸形项（无 data）静默跳过 —— 与文本提取的宽容度一致。 */
export function extractMcpMedia(content: McpContentItem[] | undefined): ToolResultMedia[] {
  const out: ToolResultMedia[] = [];
  for (const c of content ?? []) {
    if (c?.type === 'image' && typeof c.data === 'string' && c.data.length > 0) {
      out.push({
        mimeType: typeof c.mimeType === 'string' ? c.mimeType : 'image/png',
        data: c.data,
      });
    }
  }
  return out;
}

/** 拼接 content[] 的文本块（错误消息 / 无 structuredContent 时的 value）。 */
export function joinMcpText(content: McpContentItem[] | undefined): string {
  return (content ?? [])
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text as string)
    .join('\n');
}

/**
 * 统一的 tools/call 结果 → {value, media} 解析。
 *   - isError → throw McpToolError（携带 media + structured payload）；
 *   - 文本优先（2026-11-18 bilibili 实测）：content[].text 是面向模型的完整输出
 *     （如 browser_snapshot 的节点清单），structuredContent 往往只是摘要 ——
 *     旧逻辑优先 structured 会让模型永远拿不到节点，只能反复重试/绕路；
 *   - 无文本 → structuredContent；再空 → 原始 content 数组（旧语义兜底）。
 */
export function parseMcpCallResult(
  serverId: string,
  toolName: string,
  result: McpCallResult,
): McpToolMediaOutput {
  const media = extractMcpMedia(result.content);
  if (result.isError === true) {
    const msg = joinMcpText(result.content);
    throw new McpToolError(
      `mcp tool ${serverId}:${toolName} failed: ${msg || 'unknown'}`,
      media,
      result.structuredContent,
    );
  }
  const text = joinMcpText(result.content);
  if (text.length > 0) return { value: text, media };
  if (result.structuredContent !== undefined) return { value: result.structuredContent, media };
  return { value: result.content ?? null, media };
}
