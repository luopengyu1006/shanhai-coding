/**
 * 权限决策审计（JSONL）。
 *
 * 目的：回答「到底哪些操作在反复打断我」。
 *   - 每次 Guard 判定（allow / ask / deny）落一行
 *   - 每次人工决策再落一行（phase=human），带用户选择
 *   - summary() 按 classKey 聚合，给出「批准率 ≥ 90% 且出现 ≥2 次」的类别，
 *     这些就是下一批应该沉淀为确定性规则 / 白名单的候选
 *
 * 失败不抛（§0.1 hard rule 10）：审计损坏不能阻断工具执行。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GuardDecisionEvent } from '@shanhai/guard';

export interface PermissionAuditSummaryRow {
  classKey: string;
  toolName: string;
  asks: number;
  notices: number;
  allows: number;
  denies: number;
  userAllows: number;
  userDenies: number;
  lastSeenAt: string;
}

export interface PermissionAuditSummary {
  total: number;
  rows: PermissionAuditSummaryRow[];
  /** 候选规则：asks ≥ 2 且人工批准率 ≥ 0.9 */
  ruleCandidates: Array<{
    classKey: string;
    toolName: string;
    approvalRate: number;
    approvals: number;
  }>;
}

export interface HumanDecisionRecord {
  at: string;
  sessionId?: string;
  runId?: string;
  toolName: string;
  classKey?: string;
  effect: 'allow' | 'deny';
  scope: string;
  requiresReview?: boolean;
}

export class PermissionAuditLog {
  private readonly rows = new Map<string, PermissionAuditSummaryRow>();
  private total = 0;

  constructor(private readonly filePath: string) {}

  record(event: GuardDecisionEvent): void {
    this.total += 1;
    const row = this.rowFor(event.classKey ?? `${event.toolName}|${event.tier}`, event.toolName);
    row.lastSeenAt = event.at;
    if (event.outcome === 'allow') row.allows += 1;
    else if (event.outcome === 'deny') row.denies += 1;
    else if (event.promptLevel === 'notice') row.notices += 1;
    else row.asks += 1;
    this.append({ phase: 'guard', ...event });
  }

  recordHuman(input: HumanDecisionRecord): void {
    this.total += 1;
    const row = this.rowFor(input.classKey ?? input.toolName, input.toolName);
    row.lastSeenAt = input.at;
    if (input.effect === 'allow') row.userAllows += 1;
    else row.userDenies += 1;
    this.append({ phase: 'human', ...input });
  }

  summary(): PermissionAuditSummary {
    const rows = [...this.rows.values()].map((r) => ({ ...r }));
    const ruleCandidates = rows
      .filter((r) => r.asks >= 2 && r.userAllows + r.userDenies > 0)
      .map((r) => {
        const decisions = r.userAllows + r.userDenies;
        const approvals = r.userAllows;
        return {
          classKey: r.classKey,
          toolName: r.toolName,
          approvalRate: decisions === 0 ? 0 : approvals / decisions,
          approvals,
        };
      })
      .filter((c) => c.approvalRate >= 0.9)
      .sort((a, b) => b.approvals - a.approvals);
    return { total: this.total, rows, ruleCandidates };
  }

  private rowFor(classKey: string, toolName: string): PermissionAuditSummaryRow {
    const existing = this.rows.get(classKey);
    if (existing !== undefined) return existing;
    const created: PermissionAuditSummaryRow = {
      classKey,
      toolName,
      asks: 0,
      notices: 0,
      allows: 0,
      denies: 0,
      userAllows: 0,
      userDenies: 0,
      lastSeenAt: '',
    };
    this.rows.set(classKey, created);
    return created;
  }

  private append(entry: Record<string, unknown>): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      // 审计落盘失败不阻断执行
    }
  }
}
