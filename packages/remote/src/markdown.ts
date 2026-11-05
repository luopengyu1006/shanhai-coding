// §remote-v1 — 会话历史导出（Markdown）。
//
//   输入是 EventStore 的事件流（session_event.payload），输出一份手机/桌面都能
//   直接阅读的 Markdown。长工具输出只保留摘要，避免文件过大。

import type { RemoteEventRecord } from './types.ts';

export interface SessionMarkdownInput {
  sessionId: string;
  title: string;
  workspace: string;
  status: string;
  events: readonly RemoteEventRecord[];
  exportedAt: string;
}

interface MessagePart {
  type?: string;
  text?: string;
  mimeType?: string;
}

interface MessagePayload {
  role?: string;
  parts?: MessagePart[];
}

export function buildSessionMarkdown(input: SessionMarkdownInput): string {
  const lines: string[] = [
    `# ${input.title || '会话记录'}`,
    '',
    `- 会话：\`${input.sessionId}\``,
    `- 项目：\`${input.workspace}\``,
    `- 状态：${input.status}`,
    `- 导出时间：${input.exportedAt}`,
    '',
    '---',
    '',
  ];
  let lastRunId: string | null = null;
  for (const event of input.events) {
    const payload = asRecord(event.payload);
    const runId = typeof payload['runId'] === 'string' ? payload['runId'] : null;
    if (runId !== null && runId !== lastRunId) {
      lines.push('', `## 运行 ${runId}`, '');
      lastRunId = runId;
    }
    const rendered = renderEvent(event.type, payload, event.at);
    if (rendered.length > 0) lines.push(rendered);
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function renderEvent(type: string, payload: Record<string, unknown>, at: string): string {
  const time = formatTime(at);
  switch (type) {
    case 'run.started':
      return `- ▶ 开始（${time}）`;
    case 'run.completed':
      return `- ⏹ 结束：${String(payload['status'] ?? 'unknown')}（${time}）`;
    case 'run.interrupted':
      return `- ⏸ 中断：${String(payload['reason'] ?? '')}（${time}）`;
    case 'message.appended': {
      const message = asRecord(payload['message']) as MessagePayload;
      const role = String(message.role ?? '');
      const rawText = partsText(message.parts);
      // 助手正文里若混入了  thinking 块，导出时同样剔除（不把推理写进导出文件）
      const text = role === 'assistant' ? splitThinking(rawText).text : rawText;
      if (text.trim().length === 0) return '';
      const label =
        role === 'user'
          ? '🧑 用户'
          : role === 'assistant'
            ? '🤖 助手'
            : role === 'user_choice'
              ? '✅ 我的选择'
              : role;
      return `\n### ${label}（${time}）\n\n${text.trim()}\n`;
    }
    case 'tool.call.requested': {
      const name = String(payload['name'] ?? 'tool');
      const args = safeJson(payload['input']);
      return `- 🔧 \`${name}\` ${args.length > 0 ? `\n  \`\`\`json\n  ${clip(args, 800)}\n  \`\`\`` : ''}`;
    }
    case 'tool.call.completed': {
      const isError = payload['isError'] === true;
      const result = asRecord(payload['result']);
      const inline = typeof result['text'] === 'string' ? result['text'] : '';
      const summary = typeof result['summary'] === 'string' ? result['summary'] : '';
      const preview = typeof result['preview'] === 'string' ? result['preview'] : '';
      const detail = inline || summary || preview;
      return `- ${isError ? '❌' : '✅'} 工具结果（${String(payload['durationMs'] ?? 0)}ms）${
        detail.length > 0 ? `\n  \`\`\`\n  ${clip(detail, 800)}\n  \`\`\`` : ''
      }`;
    }
    case 'permission.requested': {
      const detail = asRecord(payload['detail']);
      return `- 🔐 请求权限：${String(detail['toolName'] ?? payload['toolCallId'] ?? '')}（${time}）`;
    }
    case 'permission.decided':
      return `- 🔐 权限决策：${String(payload['decision'] ?? '')}（${time}）`;
    case 'todo.updated': {
      const items = Array.isArray(payload['items']) ? payload['items'] : [];
      const done = items.filter((item) => asRecord(item)['status'] === 'completed').length;
      return `- ☑ 待办 ${done}/${items.length}（${time}）`;
    }
    case 'error.occurred':
      return `- ⚠️ 错误 \`${String(payload['code'] ?? '')}\`：${clip(String(payload['message'] ?? ''), 300)}`;
    case 'cost.cap.exceeded':
      return `- 💰 费用上限熔断：${String(payload['reason'] ?? '')}`;
    case 'budget.exceeded':
      return `- 💰 预算超限：${String(payload['action'] ?? '')}`;
    default:
      return '';
  }
}

function partsText(parts: MessagePart[] | undefined): string {
  if (!parts) return '';
  return parts
    .map((part) => {
      if (part.type === 'text' && typeof part.text === 'string') return part.text;
      if (part.type === 'image') return `[图片 ${part.mimeType ?? ''}]`;
      return '';
    })
    .filter((s) => s.length > 0)
    .join('\n');
}

/**
 * §remote-strip-think — 有些模型（如 DeepSeek 思考模式）把推理直接写进正文（不是
 *   reasoning_delta），形态包括  thinking…<｜end▁of▁thinking｜>、<thinking>…</thinking>、
 *   <|begin_of_thought|>…<|end_of_thought|>、｜begin▁of▁thinking｜…｜end▁of▁thinking｜。
 *   飞书卡片 / .md 文件都不应该带这段：这里把完整块抽出来（可选展示），正文只留回答。
 */
const THINK_CLOSED: Array<{ re: RegExp; inner: number }> = [
  { re: /<\s*(think|thinking|reasoning)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/gi, inner: 2 },
  { re: /<\|begin_of_thought\|>([\s\S]*?)<\|end_of_thought\|>/gi, inner: 1 },
  { re: /<｜begin▁of▁thinking｜>([\s\S]*?)<｜end▁of▁thinking｜>/gi, inner: 1 },
];
const THINK_OPENERS = [
  /<\s*(think|thinking|reasoning)\s*>/i,
  /<\|begin_of_thought\|>/i,
  /<｜begin▁of▁thinking｜>/i,
];

export function splitThinking(text: string): { text: string; thinking: string } {
  const blocks: string[] = [];
  let out = text;
  for (const { re, inner } of THINK_CLOSED) {
    out = out.replace(re, (...args: unknown[]) => {
      const value = args[inner];
      if (typeof value === 'string' && value.trim().length > 0) blocks.push(value.trim());
      return '';
    });
  }
  // 未闭合的思考块（流式被截断）：从开标签起到末尾都算思考
  for (const opener of THINK_OPENERS) {
    const m = opener.exec(out);
    if (m !== null && m.index >= 0) {
      const rest = out.slice(m.index + m[0].length).trim();
      if (rest.length > 0) blocks.push(rest);
      out = out.slice(0, m.index);
      break;
    }
  }
  return { text: out.trim(), thinking: blocks.join('\n').trim() };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function safeJson(value: unknown): string {
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function formatTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(5, 16).replace('T', ' ');
}
