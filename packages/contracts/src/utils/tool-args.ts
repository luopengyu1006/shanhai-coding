/**
 * 工具调用参数的流式归一化与容错解析（纯 JS，可被 renderer / Node 共用）。
 *
 * 背景（真实故障）：
 *   部分 OpenAI 兼容网关在 tool_calls 模式下，每个 SSE delta 都重发「截至当前的完整
 *   arguments 快照」，而不是标准协议里的增量片段。调用方如果仍按增量拼接，就会得到
 *   `{"command":"a{"command":"ab{"command":"abc"}` 这种嵌套串，最终所有工具都
 *   validate 失败（真实日志：169/170 次 run_command 报 command required）。
 *
 * 这里提供两层能力：
 *   1) appendToolArgsFragment：同时兼容「增量」与「累积快照」两种分片语义；
 *   2) parseToolArgsText：JSON.parse → 最后一个完整 JSON 对象 → 失败。
 *      parseToolArgsText 的兜底不能依赖「字符串感知」的花括号扫描：累积快照在
 *      分片边界可能把引号截断，字符串状态会错位；实测按「最后一个能 parse 的
 *      { ... }」恢复，169/169 个真实坏样本全部成功。
 */

const RAW_ARG_KEYS: ReadonlySet<string> = new Set(['__raw', '_raw', 'raw', '_args', 'argsRaw']);

export interface ToolArgsFragmentStep {
  /** 拼接后的完整 buffer，用于下一次归并 / 最终解析。 */
  next: string;
  /** 本片真正新增的内容，可直接作为 LlmStreamChunk.argsJsonFragment 下发。 */
  emitted: string;
}

/**
 * 归并一个 arguments 片段。
 *
 * - 标准增量（prev=`{"a"`, incoming=`":1}`）→ 追加；
 * - 累积快照（prev=`{"a"`, incoming=`{"a":1}`）→ 用 incoming 替换；
 * - 重复快照（incoming === prev）→ 不新增。
 */
export function appendToolArgsFragment(previous: string, incoming: string): ToolArgsFragmentStep {
  if (incoming.length === 0) return { next: previous, emitted: '' };
  if (previous.length === 0) return { next: incoming, emitted: incoming };
  if (incoming === previous) return { next: previous, emitted: '' };
  if (incoming.startsWith(previous)) {
    return { next: incoming, emitted: incoming.slice(previous.length) };
  }
  return { next: previous + incoming, emitted: incoming };
}

export type ParsedToolArgs = { ok: true; value: unknown } | { ok: false };

/**
 * 解析完整的 tool arguments 文本。
 *
 * 空串按 `{}` 处理（无参数工具）；整体 JSON 失败时尝试抽取「最后一个完整 JSON
 * 对象」，这是累积快照损坏后最可靠的恢复方式。
 */
export function parseToolArgsText(raw: string): ParsedToolArgs {
  const text = raw.trim();
  if (text.length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    const extracted = extractCompleteJsonObject(text);
    if (extracted.ok) return extracted;
    // 流在最后一个 `}` 之前被截断：补上缺失的闭合花括号再试（最多 4 个）。
    return appendMissingClosingBraces(text);
  }
}

function appendMissingClosingBraces(text: string): ParsedToolArgs {
  let open = 0;
  let close = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') open += 1;
    else if (ch === '}') close += 1;
  }
  const missing = open - close;
  if (missing <= 0 || missing > 4) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(`${text}${'}'.repeat(missing)}`) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * 从可能损坏的文本里抽取最后一个完整的 JSON 对象。
 *
 * 实现刻意不做字符串感知：累积快照的引号在分片边界可能不配对，字符串感知扫描会
 * 把后面的 `{` 全部当成字符串内容而漏掉真正的完整对象。这里按「end 越靠后越优先，
 * 同 end 取最长」选择候选，JSON.parse 负责过滤伪候选。
 */
export function extractCompleteJsonObject(raw: string): ParsedToolArgs {
  let text = raw;
  // 多层信封可能连续转义（{\"__raw\": \"{\\\"command\\\"...\"}），逐层还原再扫。
  for (let depth = 0; depth < 4; depth += 1) {
    const scanned = scanCompleteJsonObject(text);
    if (scanned.ok) return scanned;
    const unescaped = text.replace(/\\"/g, '"');
    if (unescaped === text) break;
    text = unescaped;
  }
  return { ok: false };
}

function scanCompleteJsonObject(raw: string): ParsedToolArgs {
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '{') starts.push(i);
    else if (ch === '}') ends.push(i);
  }
  if (starts.length === 0 || ends.length === 0) return { ok: false };

  // 参数 JSON 通常 < 10KB；最多回溯 512 个花括号，避免恶意超长输入导致 O(n²)。
  const startWindow = starts.slice(-512);
  for (let ei = ends.length - 1; ei >= 0; ei -= 1) {
    const end = ends[ei];
    if (end === undefined) continue;
    let best: { value: unknown; length: number } | null = null;
    for (const start of startWindow) {
      if (start >= end) continue;
      const slice = raw.slice(start, end + 1);
      // 分片边界可能多出一个闭合引号（...\"}"），折叠后再试一次。
      const collapsed = slice.replace(/"{2,}\}$/, '"}');
      for (const candidate of collapsed === slice ? [slice] : [slice, collapsed]) {
        try {
          const value = JSON.parse(candidate) as unknown;
          if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
          const length = end - start + 1;
          if (best === null || length > best.length) best = { value, length };
        } catch {
          // 不是合法对象，继续找更靠后的 start
        }
      }
    }
    if (best) return { ok: true, value: best.value };
  }
  return { ok: false };
}

/**
 * 把 `{ "__raw": "<真实 args JSON>" }` 还原为真实 args。
 *
 * 顶层已带业务字段时，业务字段优先（模型偶尔同时塞 raw 和正确字段）。
 * 不是对象 / 没有 raw 字段 / raw 解析不出来 → 原样返回，保持 fail-loud。
 */
export function unpackRawArgs(input: unknown): unknown {
  let current = input;
  // 实测存在多层信封：{__raw: "{\"__raw\": \"{\\\"command\\\":...\"}"}。
  //   最多剥 4 层，避免病态输入无限递归。
  for (let depth = 0; depth < 4; depth += 1) {
    const next = unpackRawArgsOnce(current);
    if (next === current) return current;
    current = next;
  }
  return current;
}

function unpackRawArgsOnce(input: unknown): unknown {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return input;
  const obj = input as Record<string, unknown>;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!RAW_ARG_KEYS.has(key)) rest[key] = value;
  }

  for (const key of RAW_ARG_KEYS) {
    const value = obj[key];
    // 嵌套信封：{__raw: {__raw: "..."}} —— 递归剥开对象形态。
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const inner = unpackRawArgsOnce(value);
      if (inner !== value && inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
        return { ...(inner as Record<string, unknown>), ...rest };
      }
      continue;
    }
    if (typeof value !== 'string' || value.trim().length === 0) continue;

    const parsed = parseToolArgsText(value);
    if (!parsed.ok) continue;
    const parsedObj = parsed.value;
    if (parsedObj === null || typeof parsedObj !== 'object' || Array.isArray(parsedObj)) continue;
    return Object.keys(rest).length > 0
      ? { ...(parsedObj as Record<string, unknown>), ...rest }
      : parsedObj;
  }
  return input;
}
