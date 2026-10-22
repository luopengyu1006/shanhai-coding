/**
 * think-tags.ts — 从 LLM 输出文本中分离 `<think>...</think>` 思考块
 *
 * 设计动机：
 *   不少模型（DeepSeek / Qwen-reasoning 等）把推理内容作为 `<think>...</think>`
 *   内联标记塞进普通 text 流里。这些内容不应直接展示给用户，而应折叠到
 *   「思考过程」区块，与 providers 单独 emit 的 reasoning.delta 合并。
 *
 * 行为约定：
 *   1. 提取所有完整闭合的 `<think>...</think>` 块，块内文本拼到 `reasoning`。
 *   2. 未闭合的 `<think>...`（流式中）也归到 `reasoning`，并用 `open=true`
 *      告知渲染层"还在思考" —— 绝不能留在 `content` 里被当成正文渲染，
 *      否则任务执行期间整段思维链会刷满中栏。
 *   3. 剩余正文（含文末裸 `</think>`）归到 `content`。
 *   4. 不区分大小写（`<think>` / `THINK` 都认），允许行首有空白。
 *   5. 块内容按出现顺序拼接（每个块之间用换行分隔，便于可读）。
 *
 * 与 store 的关系：
 *   本工具是无副作用的纯函数，渲染层（RunBubble）调用它把 `text` 拆成
 *   可见 content + 折叠 reasoning；不在 reducer 中改 model 状态，
 *   保留 `text` / `reasoning` 各自的来源清晰。
 */
export interface ThinkTagSplit {
  /** 拼好的 reasoning 文本（多个 think 块按出现顺序以 `\n\n` 分隔） */
  reasoning: string;
  /** 去掉了 think 块之后的正文（保留其余字符原样） */
  content: string;
  /** 是否存在尚未闭合的 think 块（流式进行中） */
  open: boolean;
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

export function splitThinkTags(input: string): ThinkTagSplit {
  if (input.length === 0) return { reasoning: '', content: '', open: false };

  const reasoningParts: string[] = [];
  const contentParts: string[] = [];
  let cursor = 0;
  let open = false;

  while (cursor < input.length) {
    const openIdx = findOpenTag(input, cursor);
    if (openIdx < 0) {
      contentParts.push(input.slice(cursor));
      break;
    }
    // <think> 之前的所有内容（可能含已闭合的尾部 / 普通文本）。
    //   若前面只是空白（前导缩进 / 换行），按"结构缩进"丢掉，避免 content
    //   开头残留一个空格；非空白内容（如尺寸注释 / code fence）则保留。
    if (openIdx > cursor) {
      const preceding = input.slice(cursor, openIdx);
      if (!/^\s*$/.test(preceding)) {
        contentParts.push(preceding);
      }
    }
    const afterOpen = openIdx + THINK_OPEN.length;
    // 闭合标签不要求行首边界（`inline` 之类没有空白的内联写法常见）
    const closeIdx = findCloseTag(input, afterOpen);
    if (closeIdx < 0) {
      // 还没有遇到闭合标记 → 仍在思考：这段是"正在生成"的推理，归 reasoning，
      //   不能当正文渲染（否则流式期间整段思维链会刷满中栏）。
      reasoningParts.push(input.slice(afterOpen));
      open = true;
      break;
    }
    const inner = input.slice(afterOpen, closeIdx);
    reasoningParts.push(inner);
    cursor = closeIdx + THINK_CLOSE.length;
    // 紧跟闭合标记后若直接有换行则吃掉一个，避免前后两行之间留空行
    if (cursor < input.length && input[cursor] === '\n') {
      cursor += 1;
    }
  }

  return {
    reasoning: reasoningParts.join('\n\n').trim(),
    content: contentParts.join('').replace(/^\n+/, ''),
    open,
  };
}

/**
 * 找下一个 <think> 开标签。
 * 要求前面是空白 / 行首 / 常见标点（避免误中 `pre<think>` 之类的单词中嵌入）。
 */
function findOpenTag(input: string, from: number): number {
  const upper = input.toLowerCase();
  const target = THINK_OPEN.toLowerCase();
  let i = from;
  while (i <= input.length - THINK_OPEN.length) {
    const idx = upper.indexOf(target, i);
    if (idx < 0) return -1;
    const prev: string = idx === 0 ? ' ' : (input[idx - 1] ?? '');
    if (
      prev === '\n' ||
      prev === '\r' ||
      prev === ' ' ||
      prev === '\t' ||
      /[([[{,:;!?]/.test(prev)
    ) {
      return idx;
    }
    i = idx + 1;
  }
  return -1;
}

/** 找下一个 </think> 闭标签（不要求边界，紧贴上下文都认）。 */
function findCloseTag(input: string, from: number): number {
  return input.toLowerCase().indexOf(THINK_CLOSE.toLowerCase(), from);
}
