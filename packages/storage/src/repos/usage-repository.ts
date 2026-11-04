// SPEC §12.1 / §16.2 / §19 M5-19 — UsageRepository（usage_record 聚合查询）
//   只读聚合：按时间窗口（本日/本月）汇总 cost_usd，供 GlobalCostCap 决策。
//   §3.2 DI：被 kernel/orchestrator 通过 UsageRepository 句柄注入；
//   不写日志、不发事件，零副作用。
//
// 表结构（§12.1 / 001_init.ts）：
//   usage_record(id / session_id / run_id / at / provider_id / model_id /
//                role / purpose / prompt_tokens / completion_tokens /
//                cached_tokens / cost_usd / latency_ms / ttft_ms /
//                attempt / status / error_code)

import type { IsoTimestamp, Usd } from '@shanhai/contracts';
import { Repository } from './repository.ts';

// §Cache-diag / P4：断链判定阈值。
//   命中量 < 上一条请求 prompt 的 20% → 视为「断链」：
//   请求前缀在**早期**就与已缓存内容分叉了（而不是「内容变多」造成的自然下降）。
const CHAIN_BREAK_RATIO = 0.2;

// ─── 1. 行结构 ─────────────────────────────────────
export interface UsageRow extends Record<string, unknown> {
  id: number;
  session_id: string | null;
  run_id: string | null;
  at: string;
  provider_id: string;
  model_id: string;
  role: string;
  purpose: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  cost_usd: number;
  latency_ms: number | null;
  ttft_ms: number | null;
  attempt: number;
  status: string;
  error_code: string | null;
}

export interface UsageAggregate {
  totalCostUsd: Usd;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  recordCount: number;
  windowStart: IsoTimestamp;
  windowEnd: IsoTimestamp;
}

export interface DailyCostSummary {
  date: string; // YYYY-MM-DD（UTC）
  totalCostUsd: Usd;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  recordCount: number;
}

export interface MonthlyCostSummary {
  month: string; // YYYY-MM（UTC）
  totalCostUsd: Usd;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  recordCount: number;
}

// §19 M5-18 / §14.2.2：仪表盘 v2 — 按 role 堆叠柱状
//   GROUP BY role + 排序（按 totalCostUsd DESC，最大花费在前）。
export interface UsageByRoleRow {
  role: string;
  totalCostUsd: Usd;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  callCount: number;
}

// §19 M5-18 / §14.2.2：仪表盘 v2 — 按模型分组（（provider_id, model_id）复合主键，
//   同一 provider 不同 model 必须分行不合并）。
export interface UsageByModelRow {
  providerId: string;
  modelId: string;
  totalCostUsd: Usd;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  callCount: number;
}

// §19 M5-18 / §14.2.2：仪表盘 v2 — 缓存命中率折线（§15.3 gauge：cached/prompt）。
//   按 UTC 日聚合 + 按时间升序；prompt=0 的日期直接跳过（避免除零且业务上不算入）。
export interface CacheHitPoint {
  date: string; // YYYY-MM-DD（UTC）
  totalPromptTokens: number;
  totalCachedTokens: number;
  hitRatio: number; // [0, 1]
}

// §C-rightpane-session-agg：右栏「本会话」视图所需 session 级聚合。
//   - sessionAggregate：跨 run 累计 prompt/completion/cached/cost
//   - sessionCacheHit：本会话缓存命中率（cached/prompt）；无记录返 null
//   两条都基于 usage_record.session_id 索引（001_init.ts idx_usage_session）。
//   renderer 在「pnpm dev 重启 → 点 sidebar 历史会话」时并行调用，O(log n)。
//   IPC 端 shanhai.usage.sessionAggregate / sessionCacheHit 路由转发到这两个方法。
export interface SessionAggregate {
  /** 累计 prompt token */
  promptTokens: number;
  /** 累计 completion token */
  completionTokens: number;
  /** 累计 cached token（命中部分） */
  cachedTokens: number;
  /** 累计 cost（USD） */
  totalCostUsd: number;
  /** 记录条数（usage_record 行数） */
  recordCount: number;
  /** 最近一次 LLM 调用的 provider/model；用于 renderer 解析 contextWindow */
  lastModel: { providerId: string; modelId: string } | null;
  /**
   * §C-rightpane-context-correct：最近一次 LLM 调用的 prompt_tokens（不是累计）。
   *   - 上次 run.completed 投递的 prompt 大小；用于"上下文占用 = lastPromptTokens / window"
   *   - 用户期望的口径：观察 context 是否逼近临界值
   *   - 持久化在 usage_record.prompt_tokens，对该 sid 的最新一行
   *   - recordCount=0 时为 null（没有数据，避免和 0 混淆）
   */
  lastPromptTokens: number | null;
}

export interface SessionCacheHit {
  promptTokens: number;
  cachedTokens: number;
  /** cached/prompt 比例（[0, 1]）；prompt=0 时为 null（让 UI 显示 —） */
  hitRatio: number | null;
  recordCount: number;
}

// §Cache-diag / P1：逐次 LLM 请求的缓存命中明细（会话级）。
//   为什么要逐次而不是只给会话聚合：
//     会话级 Σcached/Σprompt 把**结构上不可缓存**的部分（本轮 user 消息、dynamic 段、
//     tool schema）也算进分母，且第一轮冷启动的 0 命中被摊进整个会话 ——
//     数字天然偏低，且看不出"哪一轮断链"。逐次明细能一眼定位断点。
export interface SessionCacheHitRequestRow {
  /** 会话内第几次 LLM 请求（1-based，稳定序号 —— renderer 用它做 React key） */
  seq: number;
  at: IsoTimestamp;
  runId: string | null;
  promptTokens: number;
  cachedTokens: number;
  /** 本次请求"理论可进缓存前缀"的 token 数（稳定 system 段）；0 = 未知 */
  cacheableTokens: number;
  /** 缓存覆盖率 = cached / prompt（分母含结构性不可缓存部分；prompt=0 → null） */
  coverageRatio: number | null;
  /** 上一条请求的 prompt token（null = 本会话第 1 条）；断链判定的基准 */
  prevPromptTokens: number | null;
  /**
   * 断链：命中量远小于上一条请求的 prompt（< 20%）→ 请求前缀在**早期**就与
   *   已缓存内容分叉了（不是「内容变多」造成的自然下降）。
   *
   *   ⚠️ 不能用 cached / cacheable 判断「前缀命中」：provider 的缓存单元是
   *   **整个请求**（tools + system + history + 当前消息），而 cacheable 只是
   *   我们自设的「稳定 system 段」，两者不是同一个单元 → 比值可以 > 1（实测 485%），
   *   那个口径没有意义（已删除 prefixHitRatio）。
   */
  isChainBreak: boolean;
  /** 是否为该 session 的第 1 次请求（冷启动） */
  isColdStart: boolean;
}

// §3.2 DI 句柄（让 kernel 不必依赖 Repository 子类，仅依赖接口）
//
// J-2.8 / ADR-0033 §2 L2.8：扩 addRecord 写入接口（kernel.ConsumeChatStream
//   在收到 chunk.type === 'usage' 时调 addRecord，把 usage_record 真值化）。
//   GlobalCostCap 才能拿到真值 cost / tokens（之前 usageRepo 永远为 0）。
export interface UsageRepositoryHandle {
  aggregate(opts: { from: IsoTimestamp; to: IsoTimestamp }): UsageAggregate;
  dailyCost(dateIso: string): DailyCostSummary;
  monthlyCost(dateIso: string): MonthlyCostSummary;
  // §19 M5-18 仪表盘 v2：
  byRole(opts: { from: IsoTimestamp; to: IsoTimestamp }): readonly UsageByRoleRow[];
  byModel(opts: { from: IsoTimestamp; to: IsoTimestamp }): readonly UsageByModelRow[];
  cacheHitSeries(opts: { from: IsoTimestamp; to: IsoTimestamp }): readonly CacheHitPoint[];
  // §C-rightpane-session-agg：右栏「本会话」聚合（session 级 SQLite 真值）
  sessionAggregate(sessionId: string): SessionAggregate;
  sessionCacheHit(sessionId: string): SessionCacheHit | null;
  // §Cache-diag / P1：逐次请求的缓存命中明细（定位断链发生在哪一轮）
  sessionCacheHitByRequest(sessionId: string): SessionCacheHitRequestRow[];
  addRecord(input: UsageRecordInput): { changes: number; lastInsertRowid: number | bigint };
}

// J-2.8 / ADR-0033 §2 L2.8：addRecord 入参形状（与 UsageRepository.record 等价）
//   暴露给 contracts 包以外的 caller（kernel.ConsumeChatStream）。
export interface UsageRecordInput {
  sessionId: string | null;
  runId: string | null;
  at: IsoTimestamp;
  providerId: string;
  modelId: string;
  role: string;
  purpose?: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  /** §Cache-diag / P1：本次请求可进缓存前缀的 token 数（稳定 system 段）；缺省 0 = 未知 */
  cacheableTokens?: number;
  costUsd: number;
  latencyMs?: number | null;
  ttftMs?: number | null;
  attempt?: number;
  status: string;
  errorCode?: string | null;
}

// ─── 2. Repository ─────────────────────────────────
export class UsageRepository extends Repository implements UsageRepositoryHandle {
  // §12.1 / M5-19：聚合 [from, to) 区间的 cost / tokens
  aggregate(opts: { from: IsoTimestamp; to: IsoTimestamp }): UsageAggregate {
    const row = this.get<{
      total_cost: number | null;
      total_prompt: number | null;
      total_completion: number | null;
      record_count: number;
    }>(
      `SELECT
         COALESCE(SUM(cost_usd), 0)        AS total_cost,
         COALESCE(SUM(prompt_tokens), 0)   AS total_prompt,
         COALESCE(SUM(completion_tokens),0) AS total_completion,
         COUNT(*)                            AS record_count
       FROM usage_record
       WHERE at >= $from AND at < $to`,
      { from: opts.from, to: opts.to },
    );
    return {
      totalCostUsd: (row?.total_cost ?? 0) as number as Usd,
      totalPromptTokens: (row?.total_prompt ?? 0) as number,
      totalCompletionTokens: (row?.total_completion ?? 0) as number,
      recordCount: (row?.record_count ?? 0) as number,
      windowStart: opts.from,
      windowEnd: opts.to,
    };
  }

  // §16.2 / M5-19：按 UTC 日聚合
  dailyCost(dateIso: string): DailyCostSummary {
    const day = dateIso.slice(0, 10); // YYYY-MM-DD
    const from = `${day}T00:00:00.000Z` as IsoTimestamp;
    const to = `${day}T23:59:59.999Z` as IsoTimestamp;
    const agg = this.aggregate({ from, to });
    return {
      date: day,
      totalCostUsd: agg.totalCostUsd,
      totalPromptTokens: agg.totalPromptTokens,
      totalCompletionTokens: agg.totalCompletionTokens,
      recordCount: agg.recordCount,
    };
  }

  // §16.2 / M5-19：按 UTC 月聚合
  monthlyCost(dateIso: string): MonthlyCostSummary {
    const month = dateIso.slice(0, 7); // YYYY-MM
    // 月份末日的计算：跳到下月第一天再减 1ms
    const [yyyy, mm] = month.split('-').map((s) => Number(s));
    const nextMonthFirst = new Date(Date.UTC(yyyy ?? 1970, mm ?? 1, 1));
    const lastOfMonth = new Date(nextMonthFirst.getTime() - 1);
    const lastIso = lastOfMonth.toISOString();
    const from = `${month}-01T00:00:00.000Z` as IsoTimestamp;
    const to = lastIso as IsoTimestamp;
    const agg = this.aggregate({ from, to });
    return {
      month,
      totalCostUsd: agg.totalCostUsd,
      totalPromptTokens: agg.totalPromptTokens,
      totalCompletionTokens: agg.totalCompletionTokens,
      recordCount: agg.recordCount,
    };
  }

  // §12.1：插入单条 usage 记录（M2-05 / provider adapter 写入）
  record(input: UsageRecordInput): { changes: number; lastInsertRowid: number | bigint } {
    return this.addRecord(input);
  }

  // §19 M5-18 仪表盘 v2：GROUP BY role + 按 totalCostUsd DESC
  byRole(opts: { from: IsoTimestamp; to: IsoTimestamp }): UsageByRoleRow[] {
    const rows = this.all<{
      role: string;
      total_cost: number | null;
      total_prompt: number | null;
      total_completion: number | null;
      total_cached: number | null;
      call_count: number;
    }>(
      `SELECT
         role,
         COALESCE(SUM(cost_usd), 0)         AS total_cost,
         COALESCE(SUM(prompt_tokens), 0)    AS total_prompt,
         COALESCE(SUM(completion_tokens),0) AS total_completion,
         COALESCE(SUM(cached_tokens), 0)    AS total_cached,
         COUNT(*)                            AS call_count
       FROM usage_record
       WHERE at >= $from AND at < $to
       GROUP BY role
       ORDER BY total_cost DESC, role ASC`,
      { from: opts.from, to: opts.to },
    );
    return rows.map((r) => ({
      role: r.role,
      totalCostUsd: (r.total_cost ?? 0) as number as Usd,
      totalPromptTokens: r.total_prompt ?? 0,
      totalCompletionTokens: r.total_completion ?? 0,
      totalCachedTokens: r.total_cached ?? 0,
      callCount: r.call_count,
    }));
  }

  // §19 M5-18 仪表盘 v2：GROUP BY (provider_id, model_id) + 按 totalCostUsd DESC
  byModel(opts: { from: IsoTimestamp; to: IsoTimestamp }): UsageByModelRow[] {
    const rows = this.all<{
      provider_id: string;
      model_id: string;
      total_cost: number | null;
      total_prompt: number | null;
      total_completion: number | null;
      total_cached: number | null;
      call_count: number;
    }>(
      `SELECT
         provider_id,
         model_id,
         COALESCE(SUM(cost_usd), 0)         AS total_cost,
         COALESCE(SUM(prompt_tokens), 0)    AS total_prompt,
         COALESCE(SUM(completion_tokens),0) AS total_completion,
         COALESCE(SUM(cached_tokens), 0)    AS total_cached,
         COUNT(*)                            AS call_count
       FROM usage_record
       WHERE at >= $from AND at < $to
       GROUP BY provider_id, model_id
       ORDER BY total_cost DESC, provider_id ASC, model_id ASC`,
      { from: opts.from, to: opts.to },
    );
    return rows.map((r) => ({
      providerId: r.provider_id,
      modelId: r.model_id,
      totalCostUsd: (r.total_cost ?? 0) as number as Usd,
      totalPromptTokens: r.total_prompt ?? 0,
      totalCompletionTokens: r.total_completion ?? 0,
      totalCachedTokens: r.total_cached ?? 0,
      callCount: r.call_count,
    }));
  }

  // §19 M5-18 仪表盘 v2：按 UTC 日聚合 cache hit ratio（cached/prompt）；
  //   跳过 prompt=0 的日（防除零 + 业务上不算入）
  cacheHitSeries(opts: { from: IsoTimestamp; to: IsoTimestamp }): CacheHitPoint[] {
    const rows = this.all<{
      day: string;
      total_prompt: number | null;
      total_cached: number | null;
    }>(
      `SELECT
         strftime('%Y-%m-%d', at) AS day,
         COALESCE(SUM(prompt_tokens), 0) AS total_prompt,
         COALESCE(SUM(cached_tokens), 0) AS total_cached
       FROM usage_record
       WHERE at >= $from AND at < $to
       GROUP BY day
       ORDER BY day ASC`,
      { from: opts.from, to: opts.to },
    );
    const points: CacheHitPoint[] = [];
    for (const r of rows) {
      const prompt = r.total_prompt ?? 0;
      const cached = r.total_cached ?? 0;
      if (prompt <= 0) continue; // 跳过 prompt=0 的日（避免除零；非业务口径）
      points.push({
        date: r.day,
        totalPromptTokens: prompt,
        totalCachedTokens: cached,
        hitRatio: cached / prompt,
      });
    }
    return points;
  }

  // §C-rightpane-session-agg：右栏 session 级聚合（基于 idx_usage_session 索引）
  //   - prompt/completion/cached/cost SUM：该 session 跨 run 的累计真值
  //   - lastModel / lastPromptTokens：取最近一条 usage_record；
  //     lastPromptTokens 用于"上下文占用"显示（语义：单 run 实际投递的 prompt 大小）
  sessionAggregate(sessionId: string): SessionAggregate {
    const sumRow = this.get<{
      prompt_sum: number | null;
      completion_sum: number | null;
      cached_sum: number | null;
      cost_sum: number | null;
      record_count: number;
    }>(
      `SELECT
         COALESCE(SUM(prompt_tokens), 0)     AS prompt_sum,
         COALESCE(SUM(completion_tokens), 0) AS completion_sum,
         COALESCE(SUM(cached_tokens), 0)     AS cached_sum,
         COALESCE(SUM(cost_usd), 0)          AS cost_sum,
         COUNT(*)                             AS record_count
       FROM usage_record
       WHERE session_id = $sid`,
      { sid: sessionId },
    );
    const lastRow = this.get<{
      provider_id: string;
      model_id: string;
      prompt_tokens: number | null;
    }>(
      `SELECT provider_id, model_id, prompt_tokens
       FROM usage_record
       WHERE session_id = $sid
       ORDER BY at DESC
       LIMIT 1`,
      { sid: sessionId },
    );
    const recordCount = sumRow?.record_count ?? 0;
    return {
      promptTokens: sumRow?.prompt_sum ?? 0,
      completionTokens: sumRow?.completion_sum ?? 0,
      cachedTokens: sumRow?.cached_sum ?? 0,
      totalCostUsd: sumRow?.cost_sum ?? 0,
      recordCount,
      lastModel: lastRow ? { providerId: lastRow.provider_id, modelId: lastRow.model_id } : null,
      // §C-rightpane-context-correct：recordCount=0 → null（无数据）；否则取最新一条
      lastPromptTokens: recordCount > 0 && lastRow ? (lastRow.prompt_tokens ?? 0) : null,
    };
  }

  // §C-rightpane-session-agg：本会话缓存命中率 = cached/prompt
  //   无记录或 prompt=0 → 返 null（renderer 把 hitRatio 显示成「—」）
  sessionCacheHit(sessionId: string): SessionCacheHit | null {
    const row = this.get<{
      prompt_sum: number | null;
      cached_sum: number | null;
      record_count: number;
    }>(
      `SELECT
         COALESCE(SUM(prompt_tokens), 0) AS prompt_sum,
         COALESCE(SUM(cached_tokens), 0) AS cached_sum,
         COUNT(*)                        AS record_count
       FROM usage_record
       WHERE session_id = $sid`,
      { sid: sessionId },
    );
    const prompt = row?.prompt_sum ?? 0;
    const cached = row?.cached_sum ?? 0;
    const count = row?.record_count ?? 0;
    if (count === 0) return null;
    return {
      promptTokens: prompt,
      cachedTokens: cached,
      hitRatio: prompt > 0 ? cached / prompt : null,
      recordCount: count,
    };
  }

  // §Cache-diag / P1：逐次请求的缓存命中明细。
  //   一行 usage_record = 一次 LLM 请求（见 kernel recordUsageChunk），
  //   所以按 at 升序即是"会话内的请求顺序"，可直接看出冷启动 / 断链发生在第几次。
  sessionCacheHitByRequest(sessionId: string): SessionCacheHitRequestRow[] {
    const rows = this.all<{
      at: string;
      run_id: string | null;
      prompt_tokens: number | null;
      cached_tokens: number | null;
      cacheable_tokens: number | null;
    }>(
      `SELECT at, run_id, prompt_tokens, cached_tokens, cacheable_tokens
       FROM usage_record
       WHERE session_id = $sid
       ORDER BY at ASC, id ASC`,
      { sid: sessionId },
    );
    return rows.map((r, idx) => {
      const prompt = r.prompt_tokens ?? 0;
      const cached = r.cached_tokens ?? 0;
      const cacheable = r.cacheable_tokens ?? 0;
      // 上一条请求的 prompt（断链判定的基准）。
      const prevPrompt = idx === 0 ? null : (rows[idx - 1]?.prompt_tokens ?? 0);
      const isChainBreak =
        prevPrompt !== null && prevPrompt > 0 && cached < prevPrompt * CHAIN_BREAK_RATIO;
      return {
        seq: idx + 1,
        at: r.at as IsoTimestamp,
        runId: r.run_id,
        promptTokens: prompt,
        cachedTokens: cached,
        cacheableTokens: cacheable,
        coverageRatio: prompt > 0 ? cached / prompt : null,
        prevPromptTokens: prevPrompt,
        isChainBreak,
        isColdStart: idx === 0,
      };
    });
  }

  // J-2.8 / ADR-0033 §2 L2.8：实现 UsageRepositoryHandle.addRecord；
  //   alias of record(input) 保持向后兼容（外部 caller 走 UsageRepository.record）。
  addRecord(input: UsageRecordInput): { changes: number; lastInsertRowid: number | bigint } {
    return this.run(
      `INSERT INTO usage_record
         (session_id, run_id, at, provider_id, model_id, role, purpose,
          prompt_tokens, completion_tokens, cached_tokens, cacheable_tokens, cost_usd,
          latency_ms, ttft_ms, attempt, status, error_code)
       VALUES
         ($session_id, $run_id, $at, $provider_id, $model_id, $role, $purpose,
          $prompt_tokens, $completion_tokens, $cached_tokens, $cacheable_tokens, $cost_usd,
          $latency_ms, $ttft_ms, $attempt, $status, $error_code)`,
      {
        session_id: input.sessionId,
        run_id: input.runId,
        at: input.at,
        provider_id: input.providerId,
        model_id: input.modelId,
        role: input.role,
        purpose: input.purpose ?? null,
        prompt_tokens: input.promptTokens,
        completion_tokens: input.completionTokens,
        cached_tokens: input.cachedTokens ?? 0,
        cacheable_tokens: input.cacheableTokens ?? 0,
        cost_usd: input.costUsd,
        latency_ms: input.latencyMs ?? null,
        ttft_ms: input.ttftMs ?? null,
        attempt: input.attempt ?? 1,
        status: input.status,
        error_code: input.errorCode ?? null,
      },
    );
  }
}

// ─── 3. 时间窗口 helpers（UTC 日 / 月边界）────────────
export function startOfUtcDay(dateIso: string): IsoTimestamp {
  const day = dateIso.slice(0, 10);
  return `${day}T00:00:00.000Z` as IsoTimestamp;
}

export function endOfUtcDay(dateIso: string): IsoTimestamp {
  const day = dateIso.slice(0, 10);
  return `${day}T23:59:59.999Z` as IsoTimestamp;
}

export function startOfUtcMonth(dateIso: string): IsoTimestamp {
  const month = dateIso.slice(0, 7);
  return `${month}-01T00:00:00.000Z` as IsoTimestamp;
}

export function endOfUtcMonth(dateIso: string): IsoTimestamp {
  const [yyyy, mm] = dateIso
    .slice(0, 7)
    .split('-')
    .map((s) => Number(s));
  const nextMonthFirst = new Date(Date.UTC(yyyy ?? 1970, mm ?? 1, 1));
  return new Date(nextMonthFirst.getTime() - 1).toISOString() as IsoTimestamp;
}
