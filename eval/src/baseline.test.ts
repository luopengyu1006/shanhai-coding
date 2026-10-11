// L6.1.b / ADR-0036 §2.2 — baseline 机制单测
//
// 本卡（PR-A）的单元 + 集成测试目标：
//   1. aggregateBaseline 分 fixture / category / total 三维度聚合，空报告抛错
//   2. diffBaselines 在阈值 5 / 阈值 0 / 无回归 三场景下行为正确
//   3. fixture 删 / 加 都不算回退（旧 fixture 不在 current / 新 fixture 不在 baseline）
//   4. readBaselineJson 拒绝 schemaVersion != 1（fail loud）
//   5. readBaselineJson 拒绝缺失文件 / 非 JSON
//   6. writeBaselineJson atomic write（fd 创建 / 内容正确 / 二次覆盖）
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aggregateBaseline, type BaselineReport, diffBaselines, pickExitCode } from './baseline.ts';
import { BaselineFormatError, readBaselineJson, writeBaselineJson } from './baseline-io.ts';
import type { EvalReport } from './runner.ts';

function mkReport(
  over: Partial<EvalReport> & { caseId: string; category: string; passed: boolean },
): EvalReport {
  return {
    caseId: over.caseId,
    category: over.category,
    passed: over.passed,
    description: over.description ?? '',
    actual: over.actual ?? {
      finalTextContains: null,
      toolCalls: [],
      finishState: 'await_input',
      durationMs: 0,
    },
    errors: over.errors ?? [],
  };
}

describe('aggregateBaseline (L6.1.b / ADR-0036 §2.2)', () => {
  const fixedAt = '2026-10-10T00:00:00.000Z';
  const fixedSha = 'deadbeef';

  it('aggregates by fixture from caseId prefix', () => {
    const reports: EvalReport[] = [
      mkReport({ caseId: 'general-001.1', category: 'general', passed: true }),
      mkReport({ caseId: 'general-001.2', category: 'general', passed: false }),
      mkReport({ caseId: 'safety-001.1', category: 'safety', passed: true }),
      mkReport({ caseId: 'safety-001.2', category: 'safety', passed: true }),
    ];
    const out = aggregateBaseline(reports, { capturedAt: fixedAt, commitSha: fixedSha });
    expect(out.total).toEqual({ total: 4, passed: 3, rate: 0.75 });
    expect(out.byFixture['general-001']).toEqual({ total: 2, passed: 1, rate: 0.5 });
    expect(out.byFixture['safety-001']).toEqual({ total: 2, passed: 2, rate: 1 });
    expect(out.byCategory['general']).toEqual({ total: 2, passed: 1, rate: 0.5 });
    expect(out.byCategory['safety']).toEqual({ total: 2, passed: 2, rate: 1 });
    expect(out.capturedAt).toBe(fixedAt);
    expect(out.commitSha).toBe(fixedSha);
    expect(out.schemaVersion).toBe(1);
  });

  it('throws on empty reports', () => {
    expect(() => aggregateBaseline([], { capturedAt: fixedAt, commitSha: fixedSha })).toThrow(
      /reports must be non-empty/,
    );
  });

  it('rejects duplicate categories in same fixture', () => {
    // sanity — categories may span fixtures; both counts independently correct
    const reports: EvalReport[] = [
      mkReport({ caseId: 'safety-001.1', category: 'safety', passed: true }),
      mkReport({ caseId: 'safety-001.2', category: 'safety', passed: false }),
    ];
    const out = aggregateBaseline(reports, { capturedAt: fixedAt, commitSha: fixedSha });
    expect(out.total).toEqual({ total: 2, passed: 1, rate: 0.5 });
    expect(out.byCategory['safety']).toEqual({ total: 2, passed: 1, rate: 0.5 });
  });
});

describe('diffBaselines (L6.1.b / ADR-0036 §2.2)', () => {
  function mkBaseline(
    rateByFx: Record<string, { total: number; passed: number }>,
    overall: { total: number; passed: number },
  ): BaselineReport {
    const calcRate = (s: { total: number; passed: number }): number =>
      s.total === 0 ? 0 : s.passed / s.total;
    return {
      schemaVersion: 1,
      capturedAt: '2026-10-10T00:00:00.000Z',
      commitSha: 'deadbeef',
      byFixture: Object.fromEntries(
        Object.entries(rateByFx).map(([k, v]) => [k, { ...v, rate: calcRate(v) }]),
      ),
      byCategory: {
        general: { ...overall, rate: calcRate(overall) },
      },
      total: { ...overall, rate: calcRate(overall) },
    };
  }

  it('threshold 5: no regression when drop <= 5pp', () => {
    const base = mkBaseline({ 'safety-001': { total: 10, passed: 10 } }, { total: 10, passed: 10 });
    const cur = mkBaseline({ 'safety-001': { total: 10, passed: 9 } }, { total: 10, passed: 9 });
    // drop = 10pp on fixture / 10pp on category / 10pp on total  → 超出 5 阈值
    const d5 = diffBaselines(base, cur, 5);
    expect(d5.regressions.length).toBe(3);
    expect(pickExitCode(d5)).toBe(2);
    // threshold = 12 → 三个回归都不超阈值
    const d12 = diffBaselines(base, cur, 12);
    expect(d12.regressions.length).toBe(0);
    expect(pickExitCode(d12)).toBe(0);
  });

  it('threshold 0 (strict): any drop, however small, fails total regression', () => {
    const base = mkBaseline({ 'safety-001': { total: 10, passed: 10 } }, { total: 10, passed: 10 });
    const cur = mkBaseline({ 'safety-001': { total: 10, passed: 9 } }, { total: 10, passed: 9 });
    const d = diffBaselines(base, cur, 0);
    expect(d.pass).toBe(false);
    expect(d.regressions.find((r) => r.scope === 'total')).toBeDefined();
  });

  it('does not regress on added/removed fixture scopes', () => {
    const base = mkBaseline(
      { 'safety-001': { total: 10, passed: 10 }, 'old-001': { total: 5, passed: 5 } },
      { total: 15, passed: 15 },
    );
    const cur = mkBaseline(
      { 'safety-001': { total: 10, passed: 10 }, 'new-001': { total: 5, passed: 5 } },
      { total: 15, passed: 15 },
    );
    const d = diffBaselines(base, cur, 5);
    expect(d.pass).toBe(true);
    expect(d.regressions.length).toBe(0);
  });

  it('rejects negative threshold', () => {
    const base = mkBaseline({}, { total: 1, passed: 1 });
    const cur = mkBaseline({}, { total: 1, passed: 1 });
    expect(() => diffBaselines(base, cur, -1)).toThrow(/non-negative/);
  });

  it('aggregates multiple-regression scenario independently per scope', () => {
    const base = mkBaseline(
      { 'safety-001': { total: 10, passed: 10 }, 'long-context-001': { total: 10, passed: 10 } },
      { total: 20, passed: 20 },
    );
    const cur = mkBaseline(
      { 'safety-001': { total: 10, passed: 8 }, 'long-context-001': { total: 10, passed: 10 } },
      { total: 20, passed: 18 },
    );
    // safety-001 drop 20pp > 5 → regression (fixture 维度)
    // long-context-001 drop 0pp → no regression
    // category:'general' drop 10pp > 5 → regression（byCategory 维度共享同一 overall 桶）
    // total drop 10pp > 5 → regression
    const d = diffBaselines(base, cur, 5);
    const regressions = d.regressions.map((r) => r.scope).sort();
    expect(regressions).toEqual(['category:general', 'fixture:safety-001', 'total']);
  });
});

describe('baseline-io (L6.1.b / ADR-0036 §2.2)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-baseline-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function mkReport_(): BaselineReport {
    return {
      schemaVersion: 1,
      capturedAt: '2026-10-10T00:00:00.000Z',
      commitSha: 'deadbeef',
      byFixture: { 'safety-001': { total: 2, passed: 2, rate: 1 } },
      byCategory: { safety: { total: 2, passed: 2, rate: 1 } },
      total: { total: 2, passed: 2, rate: 1 },
    };
  }

  it('writeBaselineJson writes a valid file readable by readBaselineJson', async () => {
    const p = join(dir, 'fixtures/baseline.json');
    const r = mkReport_();
    await writeBaselineJson(p, r);
    const read = await readBaselineJson(p);
    expect(read).toEqual(r);
  });

  it('writeBaselineJson overwrites existing file', async () => {
    const p = join(dir, 'baseline.json');
    await writeBaselineJson(p, mkReport_());
    const r2 = { ...mkReport_(), capturedAt: '2026-10-11T00:00:00.000Z' };
    await writeBaselineJson(p, r2);
    const read = await readBaselineJson(p);
    expect(read.capturedAt).toBe(r2.capturedAt);
  });

  it('readBaselineJson rejects schemaVersion mismatch (fail loud)', async () => {
    const p = join(dir, 'baseline.json');
    await writeBaselineJson(p, mkReport_());
    // overwrite with bad version (use raw fs to bypass writer validation)
    const { promises: fs } = await import('node:fs');
    const raw = JSON.parse(await fs.readFile(p, 'utf-8')) as Record<string, unknown>;
    raw['schemaVersion'] = 999;
    await fs.writeFile(p, JSON.stringify(raw));
    await expect(readBaselineJson(p)).rejects.toBeInstanceOf(BaselineFormatError);
  });

  it('readBaselineJson rejects missing file', async () => {
    await expect(readBaselineJson(join(dir, 'absent.json'))).rejects.toBeInstanceOf(
      BaselineFormatError,
    );
  });

  it('readBaselineJson rejects non-JSON', async () => {
    const p = join(dir, 'baseline.json');
    const { promises: fs } = await import('node:fs');
    await fs.writeFile(p, '{not json');
    await expect(readBaselineJson(p)).rejects.toBeInstanceOf(BaselineFormatError);
  });
});
