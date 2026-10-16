/**
 * §Budget-synth-pure — §AppPropsBootstrap 用的合成 budget.update 纯函数。
 *
 * 设计目标：
 *   - 无 React / IPC 依赖 → 可在 Node.js 单测里跑
 *   - 纯输入 → 纯输出（BudgetReport）
 *   - 输入 shape 与 session-store / dashboard-v2-store 对齐：
 *       * SessionState：messagesBySession / runsBySession 都是 Record<id, T[]> 形态
 *       * DashboardV2State：cacheHitSeries 是 CacheHitPointView[]（全局聚合）
 *
 * §为什么还保留 fingerprint 比较：
 *   - 调用方 AppPropsBootstrap 会多 effect 触发（activeId 切换 / msg 长度变化 / dashboard 数据落地）
 *   - 如果两次 fingerprint 完全相同，应该跳过 dispatch 直接 return
 *   - 即"react 引用 / 文本变化但 token 数相同" → 不浪费 reducer dispatch
 *
 * §默认值 120000 上下文窗口：
 *   - gpt-4o=128k / DeepSeek=64k / Claude=200k 不一
 *   - 120k 是安全下限；将来 model registry 引入后按 modelId 查表
 */
import type { BudgetReport, CacheHitPointView, RunId, TokenCount } from '@shanhai/contracts';
import { estimateMessagesTokens } from '@shanhai/contracts';

/** 默认上下文窗口 token 数（与 orchestrator DEFAULT_WINDOW 对齐的安全下限） */
export const DEFAULT_WINDOW_TOKENS = 120_000;

/** 字符桶大小：每 N 个字符的 token 变化才算 fingerprint 不同 */
const CHAR_BUCKET = 50;

/** 比例分桶精度：usageRatio 量化到 0.5%（避免浮点抖动） */
const USAGE_RATIO_BUCKET = 200;
/** 缓存命中率分桶精度：cacheHitRatio 量化到 0.1% */
const CACHE_HIT_BUCKET = 1000;

/**
 * 调用方传入的最小数据切片（store-agnostic）。
 * AppPropsBootstrap 用 useSyncExternalStore 投影成这个 shape；
 * 测试里直接写死即可。
 */
export interface SyntheticBudgetInputs {
  /** sessionId（仅用作 fingerprint 命名空间，不参与运算） */
  sessionId: string;
  /** 当前 session 的 StoreMessage[] */
  messages: ReadonlyArray<{ text?: string }>;
  /** 当前 session 的 RunRecord[]（取 text 字段做 assistant 文本估算） */
  runs: ReadonlyArray<{ text?: string }>;
  /** Dashboard v2 的全局 cacheHitSeries（共享，与 sessionId 无关） */
  cacheHitSeries: ReadonlyArray<CacheHitPointView>;
  /** 上下文窗口 tokens（默认 120_000） */
  contextWindow?: number;
}

export interface ComputeSyntheticBudgetResult {
  /** 是否与上次对比有变化；true 表示调用方应该 dispatch */
  changed: boolean;
  /** 新的 fingerprint key（用于下次比较） */
  fingerprint: string;
  /** 计算得到的 BudgetReport（changed=true 时才有意义） */
  report: BudgetReport;
}

/**
 * 构造 fingerprint key —— 输入 shape 一致 ⇒ key 一致；
 * 字符量按 50 字符一桶聚合，避免每输入一个字符就触发 dispatch。
 */
export function computeBudgetFingerprint(inputs: SyntheticBudgetInputs): string {
  const ctxWin = inputs.contextWindow ?? DEFAULT_WINDOW_TOKENS;
  const msgs = inputs.messages;
  const runs = inputs.runs;
  const series = inputs.cacheHitSeries;
  const msgLen = msgs.length;
  const cacheLen = series.length;
  let totalChars = 0;
  for (const m of msgs) totalChars += m.text?.length ?? 0;
  for (const r of runs) totalChars += r.text?.length ?? 0;
  const charBucket = Math.floor(totalChars / CHAR_BUCKET);
  return [inputs.sessionId, msgLen, cacheLen, charBucket, `w${ctxWin}`].join('|');
}

/**
 * 主入口：把当前 store 状态转成 BudgetReport。
 *   - usageRatio     = estimateMessagesTokens / contextWindow
 *   - cacheHitRatio  = 仅用于「合成 budget.update」中间通道（GUI 显示由 SessionDashboardStore 提供真值）
 *   - bySection.history = used（其余 0）
 *
 * @param prevFingerprint 上次调用得到的 fingerprint；用于判断 changed
 * @returns changed=false 时 report 是上一次的值（不应被使用）
 */
export function computeSyntheticBudget(
  inputs: SyntheticBudgetInputs,
  prevFingerprint: string | null,
): ComputeSyntheticBudgetResult {
  const ctxWin = inputs.contextWindow ?? DEFAULT_WINDOW_TOKENS;
  const allMsgLike: ReadonlyArray<{ content?: unknown }> = [
    ...inputs.messages.map((m) => ({ content: m.text })),
    ...inputs.runs.map((r) => ({ content: r.text ?? '' })),
  ];
  const usedTokens = estimateMessagesTokens(allMsgLike);
  const usageRatio = Math.min(1, usedTokens / ctxWin);
  // §C-rightpane-session-agg：cacheHitRatio 不再从 cacheHitSeries[last] 取
  //   （那是全局聚合，不是当前会话 —— 已经由 SessionDashboardStore.sessionCacheHit 提供）。
  //   本函数的 cacheHitRatio 仅服务于 orchestrator 不 emit budget.update 期间的兜底通道。
  //   这里固定用 0 占位 + fingerprint 仍参与去重（命中时也不影响 UI —— 真值在 SessionDashboardStore）。
  const cacheHitRatio = 0;

  const fpKey = computeBudgetFingerprint(inputs);
  const ratioBucket = Math.floor(usageRatio * USAGE_RATIO_BUCKET);
  const fullKey = `${fpKey}|r${ratioBucket}`;

  const report: BudgetReport = {
    window: ctxWin as TokenCount,
    used: usedTokens as TokenCount,
    usageRatio,
    bySection: {
      systemCore: 0,
      systemProject: 0,
      systemMemory: 0,
      tools: 0,
      history: usedTokens as TokenCount,
      currentTurn: 0,
      outputReserve: 0,
      safetyMargin: 0,
    },
    cachePrefixHash: '',
    cacheHitRatio,
    actions: [],
  };

  return {
    changed: fullKey !== prevFingerprint,
    fingerprint: fullKey,
    report,
  };
}

/**
 * 合成 budget.update 时如果没有具体 runId（message.added 等无 run 上下文），
 *   用一个固定前缀 + 时间戳的 fallback id。reducer 端不关心 runId 唯一性
 *   （只用作事件溯源 tag）。
 */
export function syntheticBudgetRunIdFallback(now: number = Date.now()): RunId {
  return ('r_synth_' + now.toString(36)) as RunId;
}
