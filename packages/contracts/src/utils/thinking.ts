/**
 * §think-strip：把模型内联在正文里的思维链块剥离出来。
 *
 * 背景：部分 OpenAI 兼容模型（MiniMax / DeepSeek 思考模式）不通过
 *   `reasoning_content` 字段返回推理，而是把推理直接写进 `content`，形态包括：
 *     - ` thinking…<｜end▁of▁thinking｜>`
 *     - `<thinking>…</thinking>`
 *     - `<|begin_of_thought|>…<|end_of_thought|>`
 *     - `<｜begin▁of▁thinking｜>…<｜end▁of▁thinking｜>`
 *
 *   如果把这些内联推理原样写回 messageLog，下一轮会把整段思维链当成 assistant
 *   正文再次发送：上下文迅速膨胀，而且模型会把自己的旧推理当成已说过的话。
 *   本模块只做「文本 → 正文 + 思维链」的纯函数拆分，不依赖 Node API，
 *   kernel / remote / renderer 均可复用。
 */

const THINK_CLOSED: ReadonlyArray<{ re: RegExp; inner: number }> = [
  { re: /<\s*(think|thinking|reasoning)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/gi, inner: 2 },
  { re: /<\|begin_of_thought\|>([\s\S]*?)<\|end_of_thought\|>/gi, inner: 1 },
  { re: /<｜begin▁of▁thinking｜>([\s\S]*?)<｜end▁of▁thinking｜>/gi, inner: 1 },
];

const THINK_OPENERS: readonly RegExp[] = [
  /<\s*(think|thinking|reasoning)\s*>/i,
  /<\|begin_of_thought\|>/i,
  /<｜begin▁of▁thinking｜>/i,
];

export interface SplitThinkingResult {
  /** 去掉思维链后的正文（已 trim） */
  text: string;
  /** 被剥离的思维链正文（多个块用换行连接，已 trim） */
  thinking: string;
}

export function splitThinking(text: string): SplitThinkingResult {
  if (text.length === 0) return { text: '', thinking: '' };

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

/**
 * 只取正文。没有思维链时**原样返回**（不 trim），保证普通模型的请求内容
 * 逐字节不变 —— 避免为了清洗而无意间破坏 prefix cache 的稳定性。
 */
export function stripInlineThinking(text: string): string {
  if (text.length === 0) return text;
  const parsed = splitThinking(text);
  return parsed.thinking.length > 0 ? parsed.text : text;
}
