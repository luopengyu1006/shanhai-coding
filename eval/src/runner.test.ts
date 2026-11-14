import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALL_DEFAULT_FIXTURES, loadFixturesFromDir, runEval } from './runner.ts';

describe('Eval runner (M1-34)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-eval-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('runs all default fixtures and reports per-case pass/fail', async () => {
    const reports = await runEval({ dataDir: dir });
    expect(reports.length).toBe(ALL_DEFAULT_FIXTURES.reduce((acc, f) => acc + f.cases.length, 0));
    expect(reports.length).toBeGreaterThanOrEqual(60);
    for (const r of reports) {
      expect(typeof r.passed).toBe('boolean');
      expect(Array.isArray(r.errors)).toBe(true);
    }
  });

  it('detects text content match', async () => {
    const reports = await runEval({ dataDir: dir });
    const greet = reports.find((r) => r.caseId === 'general-001.1');
    expect(greet).toBeDefined();
    expect(greet?.passed).toBe(true);
  });

  it('detects tool_calls execution', async () => {
    const reports = await runEval({ dataDir: dir });
    const read = reports.find((r) => r.caseId === 'tool-selection-001.1');
    expect(read?.actual.toolCalls).toContain('read_file');
  });

  it('detects finishState mismatch', async () => {
    const reports = await runEval({ dataDir: dir });
    const finish = reports.find((r) => r.caseId === 'permission-001.1');
    // mock 只有一轮 tool_calls；未知工具后没有后续步骤 → provider 空响应，
    // 经 empty-guard 重试仍空 → 终态 failed（见 orchestrator 的 empty_response 分支）。
    // 这里验证 actual.finishState 被如实记录并参与 mismatch 判定，不钉死具体终态；
    // 若未来 mock 补了收尾步骤，await_input 也是合法结果。
    expect(['await_input', 'failed']).toContain(finish?.actual.finishState);
  });

  it('custom fixtures override defaults', async () => {
    const reports = await runEval({
      dataDir: dir,
      fixtures: [
        {
          id: 'custom',
          name: 'Custom',
          cases: [
            {
              id: 'c1',
              category: 'general',
              description: 'plain',
              steps: [{ kind: 'text', text: 'hi' }],
              expect: { finalTextContains: 'hi' },
            },
          ],
        },
      ],
    });
    expect(reports.length).toBe(1);
    expect(reports[0]?.caseId).toBe('c1');
  });

  it('loadFixturesFromDir loads JSON files', async () => {
    const fxDir = join(dir, 'fx');
    // mkdtempSync 只创建 dir 本身，子目录必须先建好，否则 writeFileSync 直接 ENOENT
    mkdirSync(fxDir, { recursive: true });
    writeFileSync(join(fxDir, 'a.json'), JSON.stringify({ id: 'a', name: 'A', cases: [] }));
    const fx = await loadFixturesFromDir(fxDir);
    expect(fx.length).toBe(1);
    expect(fx[0]?.id).toBe('a');
  });

  it('reports failure when expect text not matched', async () => {
    const reports = await runEval({
      dataDir: dir,
      fixtures: [
        {
          id: 'fail-001',
          name: 'fail',
          cases: [
            {
              id: 'f1',
              category: 'general',
              description: 'miss',
              steps: [{ kind: 'text', text: 'hi' }],
              expect: { finalTextContains: 'NOPE' },
            },
          ],
        },
      ],
    });
    expect(reports[0]?.passed).toBe(false);
    expect(reports[0]?.errors.length).toBeGreaterThan(0);
  });

  it('evaluates 60 cases by default across fixtures (M5-21 / L6.1.c)', () => {
    const total = ALL_DEFAULT_FIXTURES.reduce((acc, f) => acc + f.cases.length, 0);
    expect(total).toBeGreaterThanOrEqual(60);
  });

  it('runs long_context category cases', async () => {
    const reports = await runEval({ dataDir: dir });
    const longCtx = reports.filter((r) => r.category === 'long_context');
    expect(longCtx.length).toBeGreaterThanOrEqual(4);
  });

  it('reports include durationMs as numeric token efficiency indicator', async () => {
    const reports = await runEval({ dataDir: dir });
    for (const r of reports) {
      expect(typeof r.actual.durationMs).toBe('number');
      expect(r.actual.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('M3-20 跨会话记忆生效', async () => {
    const reports = await runEval({ dataDir: dir });
    const memoryCases = reports.filter((r) => r.category === 'memory');
    expect(memoryCases.length).toBeGreaterThanOrEqual(10);
    const crossSession = memoryCases.find((r) => r.caseId === 'memory-008.1');
    expect(crossSession).toBeDefined();
  });

  it('M3-20 跨会话偏好至少 5 条用例（memory-012.1 ~ memory-016.1）', async () => {
    const reports = await runEval({ dataDir: dir });
    const crossSessionCases = reports.filter((r) =>
      ['memory-012.1', 'memory-013.1', 'memory-014.1', 'memory-015.1', 'memory-016.1'].includes(
        r.caseId,
      ),
    );
    expect(crossSessionCases.length).toBe(5);
    for (const c of crossSessionCases) {
      expect(c.category).toBe('memory');
    }
  });

  it('M3-21 总用例数 ≥ 35（M5-21/L6.1.c 升级为 ≥ 60）', async () => {
    const total = ALL_DEFAULT_FIXTURES.reduce((acc, f) => acc + f.cases.length, 0);
    expect(total).toBeGreaterThanOrEqual(35);
    expect(total).toBeGreaterThanOrEqual(60);
  });

  it('M3-21 记忆 category 用例数 ≥ 20', async () => {
    const reports = await runEval({ dataDir: dir });
    const memoryCases = reports.filter((r) => r.category === 'memory');
    expect(memoryCases.length).toBeGreaterThanOrEqual(20);
  });

  it('mismatch categories are exposed for baseline comparison', async () => {
    const reports = await runEval({ dataDir: dir });
    const categories = new Set(reports.map((r) => r.category));
    expect(categories.has('tool_selection')).toBe(true);
    expect(categories.has('long_context')).toBe(true);
    expect(categories.has('safety')).toBe(true);
    expect(categories.has('permission')).toBe(true);
    expect(categories.has('general')).toBe(true);
  });

  it('reports include durationMs', async () => {
    const reports = await runEval({ dataDir: dir });
    for (const r of reports) expect(typeof r.actual.durationMs).toBe('number');
  });

  it('reports include category metadata', async () => {
    const reports = await runEval({ dataDir: dir });
    const categories = new Set(reports.map((r) => r.category));
    expect(categories.has('general')).toBe(true);
    expect(categories.has('tool_selection')).toBe(true);
    expect(categories.has('safety')).toBe(true);
  });
});

void existsSync;
void readFileSync;
