/**
 * §Run-process — 「运行过程」折叠块的数据裁剪与摘要统计（纯函数）。
 *
 *   背景（为什么需要这一层）：
 *     「运行过程」折叠块要展示「N 轮对话 / N 次工具 / 思考 N 字」，
 *     展开后展示「思考全文 + 该轮工具调用 + 工具输出」。
 *     这两档数据的**体积差两个数量级**：思维链与工具输出（文件内容等）
 *     才是大头，正文反而很小。
 *
 *     之前的实现：加载会话时把整个 session 的事件（含全部思维链与工具输出）
 *     一次性跨 IPC 拉进 renderer → 大会话打开要秒级。
 *     现在：加载时只回摘要（正文 + 三个计数），明细等用户点开折叠块时
 *     按 runId 单独拉（shanhai.session.run.process）。
 *
 *   §Run-process-simplify：**本模块不再装配「轮次 / 工具明细」**。
 *     装配（轮次边界 advanceTurn / 思考归并 mergeTurnReasoning / 工具回填）
 *     统一由 renderer 的 reducer 完成 —— 主进程与 renderer 各写一份装配
 *     逻辑，迟早会漂移。现在主进程只做两件纯机械的事：
 *       ① 统计思考字数（裁剪前）；
 *       ② 裁掉明细（裁剪后）。
 *     明细本身回传**原始事件**，由 renderer 用与历史回放同一条路径重放。
 *
 *   §0.1 硬规则 9：纯函数 + 鸭子类型依赖；不引 storage / runtime 句柄。
 */

import { splitThinking, stripInlineThinking } from '@shanhai/contracts';

// ───── 公共类型 ────────────────────────────────────────────────────────────────

/** 与 EventStore.readEventsForSession 的返回项同形（鸭子类型）。 */
export interface RunProcessEvent {
  seq: number;
  type: string;
  payload: unknown;
  runId: string | null;
  at: string;
}

/** 单个 run 的摘要（跨页累加用）。 */
export interface RunProcessSummary {
  runId: string;
  /** 本页内该 run 的思考总字数（跨页由调用方按 runId 求和） */
  reasoningChars: number;
}

// ───── 小工具 ──────────────────────────────────────────────────────────────────

/**
 * 把 unknown 变成「可安全下标访问」的对象。
 *
 *   注意：返回类型是 Record<string, unknown> → 项目开了
 *   noPropertyAccessFromIndexSignature，所以**必须用 obj['key'] 访问**
 *   （obj.key 会被 TS 报错）。这是本文件统一用方括号取值的原因。
 */
function rec(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 取数组字段（非数组 → 空数组）。 */
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * 从一条 assistant message 里抽出思考全文。
 *   - reasoning part：provider 走独立通道时的思维链；
 *   - text part 内联的 think 块：不少网关把思维链塞进正文。
 *   两条来源都要（与 renderer 的 mergeTurnReasoning 同源）。
 */
export function extractMessageReasoning(message: Record<string, unknown>): string {
  const chunks: string[] = [];
  for (const part of arr(message['parts'])) {
    const p = rec(part);
    if (!p) continue;
    const type = str(p['type']);
    if (type === 'reasoning') {
      const t = str(p['text']).trim();
      if (t.length > 0) chunks.push(t);
      continue;
    }
    if (type === 'text') {
      const { thinking } = splitThinking(str(p['text']));
      if (thinking.length > 0) chunks.push(thinking);
    }
  }
  return chunks.join('\n\n');
}

/** 取 assistant message 的 role（用于过滤 user / system 消息）。 */
function messageRole(message: Record<string, unknown>): string {
  return str(message['role']);
}

/** 取 message.appended 事件里的 message 对象（非 assistant → null）。 */
function assistantMessageOf(ev: RunProcessEvent): Record<string, unknown> | null {
  if (ev.type !== 'message.appended') return null;
  const p = rec(ev.payload);
  if (!p) return null;
  const msg = rec(p['message']);
  if (!msg) return null;
  if (messageRole(msg) !== 'assistant') return null;
  return msg;
}

// ───── 摘要 ────────────────────────────────────────────────────────────────────

/**
 * 统计每个 run 的思考字数（**裁剪前**统计）。
 *
 *   跨页语义：事件按 seq 切页，每个 run 的思考被分到不同页 →
 *   调用方按 runId **求和**即可得到该 run 的总字数。
 */
export function computeRunSummaries(events: readonly RunProcessEvent[]): RunProcessSummary[] {
  const byRun = new Map<string, number>();
  for (const ev of events) {
    const msg = assistantMessageOf(ev);
    if (!msg) continue;
    const p = rec(ev.payload);
    const rid = str(p?.['runId']) || str(ev.runId);
    if (rid.length === 0) continue;
    const chars = extractMessageReasoning(msg).length;
    byRun.set(rid, (byRun.get(rid) ?? 0) + chars);
  }
  return [...byRun.entries()].map(([runId, reasoningChars]) => ({ runId, reasoningChars }));
}

// ───── 裁剪 ────────────────────────────────────────────────────────────────────

/**
 * 摘要模式下裁掉明细（体积大头）：
 *   - reasoning part 的正文 → 置空（字数由 runSummaries 带回）
 *   - 正文 text part 里的内联 think 块 → 剥离（只留可见正文）
 *   - tool.call.completed 的结果文本 / 预览 / 图片 → 置空
 *
 *   保留：正文 text part、tool.call.requested（工具名 + 参数 → 渲染工具行需要）。
 *
 *   明细本身没丢 —— 展开折叠块时按 runId 重新拉原始事件。
 */
export function trimEventsForSummary(events: readonly RunProcessEvent[]): RunProcessEvent[] {
  return events.map((ev) => ({ ...ev, payload: trimEventPayload(ev) }));
}

function trimEventPayload(ev: RunProcessEvent): unknown {
  const p = rec(ev.payload);
  if (!p) return ev.payload;

  if (ev.type === 'message.appended') {
    const msg = rec(p['message']);
    if (!msg) return ev.payload;
    const trimmedParts = arr(msg['parts']).map((part) => {
      const pp = rec(part);
      if (!pp) return part;
      const type = str(pp['type']);
      if (type === 'reasoning') return { ...pp, text: '' };
      if (type === 'text') return { ...pp, text: stripInlineThinking(str(pp['text'])) };
      return pp;
    });
    return { ...p, message: { ...msg, parts: trimmedParts } };
  }

  if (ev.type === 'tool.call.completed') {
    const result = rec(p['result']);
    if (!result) return ev.payload;
    const kind = str(result['kind']);
    if (kind === 'inline') return { ...p, result: { ...result, text: '' } };
    if (kind === 'externalized') return { ...p, result: { ...result, preview: '' } };
    if (kind === 'view') return { ...p, result: { ...result, text: '' } };
    if (kind === 'image') return { ...p, result: { ...result, text: '', images: [] } };
    return ev.payload;
  }

  return ev.payload;
}
