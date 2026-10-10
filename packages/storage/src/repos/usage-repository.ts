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

// §3.2 DI 句柄（让 kernel 不必依赖 Repository 子类，仅依赖接口）
//
// J-2.8 / ADR-0033 §2 L2.8：扩 addRecord 写入接口（kernel.ConsumeChatStream
//   在收到 chunk.type === 'usage' 时调 addRecord，把 usage_record 真值化）。
//   GlobalCostCap 才能拿到真值 cost / tokens（之前 usageRepo 永远为 0）。
export interface UsageRepositoryHandle {
  aggregate(opts: { from: IsoTimestamp; to: IsoTimestamp }): UsageAggregate;
  dailyCost(dateIso: string): DailyCostSummary;
  monthlyCost(dateIso: string): MonthlyCostSummary;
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

  // J-2.8 / ADR-0033 §2 L2.8：实现 UsageRepositoryHandle.addRecord；
  //   alias of record(input) 保持向后兼容（外部 caller 走 UsageRepository.record）。
  addRecord(input: UsageRecordInput): { changes: number; lastInsertRowid: number | bigint } {
    return this.run(
      `INSERT INTO usage_record
         (session_id, run_id, at, provider_id, model_id, role, purpose,
          prompt_tokens, completion_tokens, cached_tokens, cost_usd,
          latency_ms, ttft_ms, attempt, status, error_code)
       VALUES
         ($session_id, $run_id, $at, $provider_id, $model_id, $role, $purpose,
          $prompt_tokens, $completion_tokens, $cached_tokens, $cost_usd,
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
