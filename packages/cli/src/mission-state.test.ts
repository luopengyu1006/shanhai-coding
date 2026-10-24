// W4 mission 层：状态持久化单测
//   覆盖：路径稳定性、原子读写往返、损坏文件、预算判定、interrupted 修复、用量累加。

import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addUsage,
  budgetExhausted,
  emptyUsage,
  markInterruptedAttempts,
  newMissionState,
  readMissionState,
  setMissionStatus,
  stateFilePath,
  summarizeState,
  writeMissionState,
} from './mission-state.ts';

async function makeState(overrides: { now?: Date } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'shanhai-mission-state-'));
  const ref = {
    cwd,
    specAbs: join(cwd, 'AgentHub.md'),
    workspace: join(cwd, 'ws'),
    taskId: 'T0.1',
  };
  const state = newMissionState({
    ref,
    spec: { file: 'AgentHub.md', version: '1.2', hash: 'abc' },
    budget: { maxTokensPerTask: 0, maxUsdPerTask: 0, maxWallSecPerTask: 0 },
    humanGate: true,
    baselinePath: null,
    evidenceDir: '.shanhai/mission/runs/T0.1-x',
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
  });
  return { cwd, ref, state };
}

describe('mission state', () => {
  it('状态文件路径对同一 (spec, workspace, task) 稳定，且含任务 ID', async () => {
    const { ref } = await makeState();
    const a = stateFilePath(ref);
    const b = stateFilePath({ ...ref });
    expect(a).toBe(b);
    expect(a).toContain('T0.1-');
    expect(a.endsWith('.json')).toBe(true);
  });

  it('原子写 → 读回结构一致', async () => {
    const { ref, state } = await makeState();
    const path = stateFilePath(ref);
    await writeMissionState(path, state);
    const loaded = await readMissionState(path);
    expect(loaded).toEqual(state);
    const raw = await readFile(path, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
  });

  it('损坏 JSON → null（调用方按「无状态」处理，不崩溃）', async () => {
    const { ref } = await makeState();
    const path = stateFilePath(ref);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '{"schemaVersion":', 'utf8');
    expect(await readMissionState(path)).toBeNull();
  });

  it('预算：0 表示不限；任一维度超限即耗尽', () => {
    const usage = { tokens: 100, costUsd: 1, wallMs: 60_000 };
    expect(
      budgetExhausted(usage, { maxTokensPerTask: 0, maxUsdPerTask: 0, maxWallSecPerTask: 0 }),
    ).toBe(false);
    expect(
      budgetExhausted(usage, { maxTokensPerTask: 100, maxUsdPerTask: 0, maxWallSecPerTask: 0 }),
    ).toBe(true);
    expect(
      budgetExhausted(usage, { maxTokensPerTask: 0, maxUsdPerTask: 0.5, maxWallSecPerTask: 0 }),
    ).toBe(true);
    expect(
      budgetExhausted(usage, { maxTokensPerTask: 0, maxUsdPerTask: 0, maxWallSecPerTask: 60 }),
    ).toBe(true);
  });

  it('resume 把 running attempt 标记为 interrupted', async () => {
    const { state } = await makeState();
    state.task.attempts.push({
      attempt: 0,
      startedAt: '2026-10-24T00:00:00.000Z',
      finishedAt: null,
      outcome: 'running',
      agentStatus: null,
      acceptanceOk: null,
      failedCommands: [],
      signature: null,
      guardViolations: 0,
      usage: emptyUsage(),
    });
    expect(markInterruptedAttempts(state, new Date('2026-10-24T01:00:00.000Z'))).toBe(1);
    expect(state.task.attempts[0]?.outcome).toBe('interrupted');
    expect(state.task.attempts[0]?.finishedAt).toBe('2026-10-24T01:00:00.000Z');
  });

  it('用量累加与状态摘要', async () => {
    const { state } = await makeState();
    addUsage(state, { tokens: 10, costUsd: 0.1, wallMs: 1000 });
    addUsage(state, { tokens: 5, costUsd: 0.2, wallMs: 500 });
    expect(state.usage.tokens).toBe(15);
    expect(state.usage.costUsd).toBeCloseTo(0.3);
    expect(state.usage.wallMs).toBe(1500);
    setMissionStatus(state, 'passed');
    const summary = summarizeState(state);
    expect(summary.status).toBe('passed');
    expect(summary.taskStatus).toBe('passed');
    expect(summary.attempts).toBe(0);
  });
});
