// L6.1.a / ADR-0036 §2.4 — provider 三模式 dispatch 单测
//
//   覆盖：
//     1) mode='mock'       → mockFallback()
//     2) mode='recording'  命中 → mockFromScenario(parsed)
//     3) mode='recording'  未命中 → mockFallback() + onRecordingMiss 回调
//     4) mode='live'       完整 config → liveFromConfig(cfg)
//     5) mode='live'       缺 apiKey → EvalConfigError（QQ-0006 不静默降级）
//     6) mode='live'       缺 baseUrl → EvalConfigError
//     7) mode='live'       缺 model → EvalConfigError
//     8) caseStepsToMockSteps 三种 step 形态转换正确
//
//   反向验证（§0.1 硬规则 10）：
//     * mode='recording' MISS 时 onRecordingMiss 被调且 mockFallback 被调
//     * mode='live' 缺 config 时不调任何 factory（无副作用即抛错）

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  caseStepsToMockSteps,
  EvalConfigError,
  type EvalMode,
  type OpenAiLiveConfig,
  selectProviderForCase,
} from './mode.ts';
import type { EvalCase } from './runner.ts';

function fakeProvider(id: string): { id: string; kind: 'mock' } {
  return { id, kind: 'mock' };
}

const baseOpts = {
  caseId: 'general-001.1',
  scenario: { id: 'general-001.1', steps: [] },
  mockFallback: () => fakeProvider('fallback') as never,
  mockFromScenario: (s: { id: string; steps: unknown[] }) =>
    fakeProvider(`fromScenario(${s.id})`) as never,
  liveFromConfig: (cfg: OpenAiLiveConfig) => fakeProvider(`live(${cfg.model})`) as never,
};

describe('selectProviderForCase — L6.1.a 三模式 dispatch', () => {
  it("mode='mock' → mockFallback()", () => {
    const result = selectProviderForCase({ ...baseOpts, mode: 'mock' });
    expect((result as unknown as { id: string }).id).toBe('fallback');
  });

  it("mode='recording' 命中 → mockFromScenario(parsed)", () => {
    const dir = mkdtempSync(join(tmpdir(), 'shanhai-mode-'));
    try {
      const caseId = 'general-001.1';
      const recordedScenario = { id: caseId, steps: [{ kind: 'text', text: 'recorded' }] };
      writeFileSync(join(dir, `${caseId}.json`), JSON.stringify(recordedScenario), 'utf-8');
      const result = selectProviderForCase({
        ...baseOpts,
        mode: 'recording',
        recordingDir: dir,
        caseId,
      });
      expect((result as unknown as { id: string }).id).toBe(`fromScenario(${caseId})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mode='recording' 未命中 → mockFallback() + onRecordingMiss 回调", () => {
    const dir = mkdtempSync(join(tmpdir(), 'shanhai-mode-'));
    const onRecordingMiss = vi.fn();
    try {
      const result = selectProviderForCase({
        ...baseOpts,
        mode: 'recording',
        recordingDir: dir,
        caseId: 'no.such.case',
        onRecordingMiss,
      });
      expect((result as unknown as { id: string }).id).toBe('fallback');
      expect(onRecordingMiss).toHaveBeenCalledOnce();
      expect(onRecordingMiss).toHaveBeenCalledWith('no.such.case', dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mode='live' 完整 config → liveFromConfig(cfg)", () => {
    const cfg: OpenAiLiveConfig = { apiKey: 'sk-test', baseUrl: 'https://x', model: 'gpt-4o-mini' };
    const result = selectProviderForCase({ ...baseOpts, mode: 'live', openAiConfig: cfg });
    expect((result as unknown as { id: string }).id).toBe('live(gpt-4o-mini)');
  });

  it("mode='live' 缺 apiKey → EvalConfigError（QQ-0006 不静默降级）", () => {
    expect(() =>
      selectProviderForCase({
        ...baseOpts,
        mode: 'live',
        openAiConfig: { apiKey: '', baseUrl: 'https://x', model: 'gpt-4o-mini' },
      }),
    ).toThrow(EvalConfigError);
  });

  it("mode='live' 缺 baseUrl → EvalConfigError", () => {
    expect(() =>
      selectProviderForCase({
        ...baseOpts,
        mode: 'live',
        openAiConfig: { apiKey: 'sk-test', baseUrl: '', model: 'gpt-4o-mini' },
      }),
    ).toThrow(/requires openAiConfig.apiKey, openAiConfig.baseUrl, openAiConfig.model/);
  });

  it("mode='live' 缺 model → EvalConfigError", () => {
    expect(() =>
      selectProviderForCase({
        ...baseOpts,
        mode: 'live',
        openAiConfig: { apiKey: 'sk-test', baseUrl: 'https://x', model: '' },
      }),
    ).toThrow(EvalConfigError);
  });

  it("mode='live' 完全缺 openAiConfig → EvalConfigError", () => {
    expect(() => selectProviderForCase({ ...baseOpts, mode: 'live' })).toThrow(EvalConfigError);
  });

  it('mode 三值类型契约', () => {
    const modes: EvalMode[] = ['mock', 'recording', 'live'];
    expect(modes).toHaveLength(3);
  });
});

describe('caseStepsToMockSteps — 三种 EvalCase.step 形态转换', () => {
  it('text step → MockStep text', () => {
    const steps: EvalCase['steps'] = [{ kind: 'text', text: 'hello' }];
    const out = caseStepsToMockSteps(steps);
    expect(out[0]).toEqual({ kind: 'text', text: 'hello' });
  });

  it('finish step → MockStep finish (success default)', () => {
    const steps: EvalCase['steps'] = [{ kind: 'finish' }];
    const out = caseStepsToMockSteps(steps);
    expect(out[0]).toEqual({ kind: 'finish', reason: 'success' });
  });

  it('finish step with reason=error → MockStep finish error', () => {
    const steps: EvalCase['steps'] = [{ kind: 'finish', reason: 'error' }];
    const out = caseStepsToMockSteps(steps);
    expect(out[0]).toEqual({ kind: 'finish', reason: 'error' });
  });

  it('tool_calls step → MockStep tool_calls', () => {
    const steps: EvalCase['steps'] = [
      {
        kind: 'tool_calls',
        calls: [{ id: 'c1', name: 'read_file', args: { path: '/x' } }],
      },
    ];
    const out = caseStepsToMockSteps(steps);
    expect(out[0]).toEqual({
      kind: 'tool_calls',
      calls: [{ id: 'c1', name: 'read_file', args: { path: '/x' } }],
    });
  });
});

describe('EvalConfigError — 错误类型契约', () => {
  it('name 是 "EvalConfigError"', () => {
    const e = new EvalConfigError('test');
    expect(e.name).toBe('EvalConfigError');
    expect(e.message).toBe('test');
  });

  it('instanceof EvalConfigError', () => {
    try {
      throw new EvalConfigError('x');
    } catch (e) {
      expect(e instanceof EvalConfigError).toBe(true);
    }
  });
});

// 反向验证（§0.1 硬规则 10）：mode='live' 缺 config 时不应有任何副作用（无 factory 调用）
describe("mode='live' 缺 config — 反向验证（§0.1 硬规则 10）", () => {
  let mockFallback: () => unknown;
  let mockFromScenario: (s: { id: string; steps: unknown[] }) => unknown;
  let liveFromConfig: (cfg: OpenAiLiveConfig) => unknown;

  beforeEach(() => {
    mockFallback = vi.fn(() => fakeProvider('fallback'));
    mockFromScenario = vi.fn((s: { id: string }) => fakeProvider(`s(${s.id})`));
    liveFromConfig = vi.fn((cfg: OpenAiLiveConfig) => fakeProvider(`live(${cfg.model})`));
  });
  afterEach(() => {
    void existsSync;
  });

  it("mode='live' 缺 config 不调任何 factory", () => {
    expect(() =>
      selectProviderForCase({
        mode: 'live',
        caseId: 'x',
        scenario: { id: 'x', steps: [] },
        // cast：mockFallback 的签名是 () => MockProvider，但 spy 实际只断言 call count
        mockFallback: mockFallback as never,
        mockFromScenario: mockFromScenario as never,
        liveFromConfig: liveFromConfig as never,
      }),
    ).toThrow(EvalConfigError);
    expect(mockFallback).not.toHaveBeenCalled();
    expect(mockFromScenario).not.toHaveBeenCalled();
    expect(liveFromConfig).not.toHaveBeenCalled();
  });
});
