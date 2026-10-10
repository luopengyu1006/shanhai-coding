// L6.1.a / ADR-0036 §2.4 — provider 三模式选择
//   * `mode='mock'`       (默认) —— 现有行为不变：opts.provider ?? new MockProvider
//   * `mode='recording'`  —— 命中 `recordingDir/<caseId>.json` → byte-equal 重放；未命中 → 落 mock + 警告
//   * `mode='live'`       —— 校验 openAiConfig，构造 OpenAiCompatibleProvider；缺配置抛 EvalConfigError
//
// 纪律（§0.1 硬规则 9）：
//   - 不静默降级：mode='live' 缺 config 必抛
//   - 不静默退化：mode='recording' 未命中只打 stderr warn + 走 mock，但 baseline 对比时该 case 不应作为「真值」
//     —— 这是 §0.1 硬规则 10 的边界：警告可见但不让缺录制文件阻碍 CI（用户明确诉求）
//
// 设计（§0.1 硬规则 3：避免循环依赖）：
//   本文件只 dispatch「构造什么」+ 「走哪条回调」。MockProvider / OpenAiCompatibleProvider
//   的构造放在调用方（runner.ts / eval-cli.ts）通过 opts.mockFromScenario 注入，
//   本文件不直接 import @shanhai/providers 的具体类（保持 mode.ts 零硬依赖）。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelProvider } from '@shanhai/contracts';
import type { MockProvider, MockStep } from '@shanhai/providers';

export type EvalMode = 'mock' | 'recording' | 'live';

export interface OpenAiLiveConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
}

/**
 * MockScenario 形状（与 @shanhai/providers/MockProvider.scenario 同型 duck type），
 * 防止 mode.ts 直接依赖 MockProvider。
 */
export interface MockScenarioLike {
  readonly id: string;
  readonly steps: MockStep[];
}

export interface SelectProviderOpts {
  readonly mode: EvalMode;
  readonly recordingDir?: string;
  readonly openAiConfig?: OpenAiLiveConfig;
  /** 默认 mock 构造（mode='mock' 与 mode='recording' 未命中） */
  readonly mockFallback: () => MockProvider;
  /** mode='recording' 命中时用 parsed scenario 构造 MockProvider */
  readonly mockFromScenario: (scenario: MockScenarioLike) => MockProvider;
  /** mode='live' 用 openAiConfig 构造 ModelProvider（OpenAiCompatibleProvider） */
  readonly liveFromConfig: (cfg: OpenAiLiveConfig) => ModelProvider;
  readonly caseId: string;
  readonly scenario: MockScenarioLike;
  /** recording MISS 时由调用方决定如何告警（CLI 走 stderr） */
  readonly onRecordingMiss?: (caseId: string, recordingDir: string) => void;
}

export class EvalConfigError extends Error {
  constructor(
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'EvalConfigError';
  }
}

/**
 * 三模式 dispatch。CLI / 测试共用。
 * - mock       → mockFallback()
 * - recording  → 命中 → mockFromScenario(parsed)；未命中 → mockFallback() + onRecordingMiss 回调
 * - live       → 校验 openAiConfig；liveFromConfig(cfg)
 */
export function selectProviderForCase(opts: SelectProviderOpts): ModelProvider {
  if (opts.mode === 'mock') return opts.mockFallback();

  if (opts.mode === 'recording') {
    const dir = opts.recordingDir ?? 'fixtures/recording';
    const path = join(dir, `${opts.caseId}.json`);
    if (existsSync(path)) {
      const raw = readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw) as MockScenarioLike;
      return opts.mockFromScenario({ id: parsed.id, steps: parsed.steps });
    }
    opts.onRecordingMiss?.(opts.caseId, dir);
    return opts.mockFallback();
  }

  // mode === 'live'
  const cfg = opts.openAiConfig;
  if (
    !cfg ||
    typeof cfg.apiKey !== 'string' ||
    cfg.apiKey.length === 0 ||
    typeof cfg.baseUrl !== 'string' ||
    cfg.baseUrl.length === 0 ||
    typeof cfg.model !== 'string' ||
    cfg.model.length === 0
  ) {
    throw new EvalConfigError(
      `mode='live' requires openAiConfig.apiKey, openAiConfig.baseUrl, openAiConfig.model — got ${JSON.stringify(cfg)}`,
    );
  }
  return opts.liveFromConfig(cfg);
}

/**
 * 把 EvalCase.steps 规范化成 MockStep[]，与 MockProvider.chatStream 期望形状对齐。
 * （mode.ts 提供此 helper 是为 runner.ts 解耦；EvalCase 在 runner.ts 定义，本文件 type-only 引用）
 *
 * 返回值用 MockProvider.scenario.steps 的 text / tool_calls / finish 子集（duck-type 子集 cast），
 * 因为 EvalCase 不生成 malformed_args / length_cutoff 这种「错误恢复」形态。
 */
import type { EvalCase } from './runner.ts';

type MockStepLite =
  | { kind: 'text'; text: string }
  | { kind: 'tool_calls'; calls: Array<{ id: string; name: string; args: unknown }> }
  | { kind: 'finish'; reason: 'success' | 'error' };

export function caseStepsToMockSteps(steps: ReadonlyArray<EvalCase['steps'][number]>): MockStep[] {
  const lite: MockStepLite[] = steps.map((s) => {
    if (s.kind === 'text') return { kind: 'text', text: s.text ?? '' };
    if (s.kind === 'finish') {
      return { kind: 'finish', reason: s.reason ?? 'success' };
    }
    return {
      kind: 'tool_calls',
      calls: (s.calls ?? []).map((c) => ({ id: c.id, name: c.name, args: c.args })),
    };
  });
  // duck-type：EvalRunnerOptions.provider 不接受 malformed_args / length_cutoff 子类型；
  //   caseStepsToMockSteps 只产生 text/tool_calls/finish 三种 lite 形态，故 cast 安全。
  return lite as unknown as MockStep[];
}
