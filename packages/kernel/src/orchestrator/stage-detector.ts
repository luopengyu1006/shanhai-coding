// SPEC §10.7 / ADR-0004 StageDetector：
// 启发式为默认必做（§10.7.1 七条规则 + 粘滞性 + implement/verify 复合态）
// classifier 为可选增强且默认关闭（mode=heuristic, classifierEnabled=false）
// 强制粘滞性：stickyTurns 内不可切走；implement+verify 可复合
// 状态入事件流（不只存内存）
// 构造「改—测—改」循环断言 stage.switch_count == 0 且 cachePrefixHash 不变
// classifier 失败四类降级（超时/解析失败/熔断/预算压力）→ 锁定本 run

import type { AgentStage, StageEvidence, StageVote } from '@shanhai/contracts';

export type DetectionMode = 'heuristic' | 'classifier' | 'hybrid';

export interface StageDetectorOptions {
  mode: DetectionMode;
  classifierEnabled: boolean;
  stickyTurns: number;
  classifierFn?: (evidence: StageEvidence) => Promise<{ stage: AgentStage; confidence: number }>;
  classifierTimeoutMs?: number;
  onError?: (kind: ClassifierErrorKind) => void;
}

export type ClassifierErrorKind = 'timeout' | 'parse_failed' | 'circuit_open' | 'budget_pressure';

export const HEURISTIC_RULES = [
  'has_user_task_description',
  'asked_for_plan',
  'has_file_modifications',
  'has_test_run',
  'all_tests_passing',
  'asked_for_review',
  'cleanup_phrase_detected',
] as const;

export type HeuristicRule = (typeof HEURISTIC_RULES)[number];

export interface StageDetectionState {
  currentStage: AgentStage;
  compoundStages: AgentStage[];
  switchCount: number;
  lastSwitchTurn: number;
  lockedClassifier: boolean;
}

export function initialState(current: AgentStage = 'explore'): StageDetectionState {
  return {
    currentStage: current,
    compoundStages: [],
    switchCount: 0,
    lastSwitchTurn: 0,
    lockedClassifier: false,
  };
}

interface HeuristicContext {
  evidence: StageEvidence;
  ts: NonNullable<StageEvidence['toolSignals']>;
  intents: readonly string[];
  turns: number;
}

interface HeuristicStageCheck {
  stage: AgentStage;
  /** true → compound 取 evidence.compoundPreference ?? []；false → compound 恒为 [] */
  withCompoundPreference: boolean;
  test: (ctx: HeuristicContext) => boolean;
}

// §10.7.1 七条规则按优先级排列；首个命中的规则决定 stage
const HEURISTIC_STAGE_CHECKS: HeuristicStageCheck[] = [
  {
    stage: 'cleanup',
    withCompoundPreference: true,
    test: ({ evidence, ts, intents }) =>
      hasRule(intents, 'cleanup_phrase_detected') ||
      Boolean(evidence.taskComplete && !ts.hasWriteTool && !ts.hasTestRun),
  },
  {
    stage: 'review',
    withCompoundPreference: true,
    test: ({ evidence, ts, intents }) =>
      hasRule(intents, 'asked_for_review') ||
      Boolean(evidence.lastTestStatus === 'passed' && ts.hasReadTool && !ts.hasWriteTool),
  },
  // §10.7.1 规则 2：最近轮次出现测试 / lint / typecheck 运行即判 verify，
  //   不要求同一轮还有写操作（「改—测—改」循环里的测试轮同样属于 verify 信号）
  {
    stage: 'verify',
    withCompoundPreference: true,
    test: ({ ts, intents }) => hasRule(intents, 'all_tests_passing') || Boolean(ts.hasTestRun),
  },
  {
    stage: 'implement',
    withCompoundPreference: true,
    test: ({ ts, intents }) =>
      hasRule(intents, 'has_file_modifications') || Boolean(ts.hasWriteTool || ts.hasEditTool),
  },
  {
    stage: 'plan',
    withCompoundPreference: false,
    test: ({ intents }) =>
      hasRule(intents, 'asked_for_plan') || hasRule(intents, 'has_user_task_description'),
  },
  {
    stage: 'explore',
    withCompoundPreference: false,
    test: ({ ts, turns }) => turns > 0 && Boolean(ts.hasReadTool),
  },
];

export function detectHeuristic(evidence: StageEvidence): StageVote {
  const ts = evidence.toolSignals ?? {};
  const intents = evidence.intentTags ?? [];
  const turns = evidence.turnIndex ?? 0;

  const baseSwitchCount = evidence.switchCount ?? 0;
  const ctx: HeuristicContext = { evidence, ts, intents, turns };

  for (const check of HEURISTIC_STAGE_CHECKS) {
    if (check.test(ctx)) {
      return {
        stage: check.stage,
        compound: check.withCompoundPreference ? (evidence.compoundPreference ?? []) : [],
        effective: check.stage,
        switchCount: baseSwitchCount,
        classifierEnabled: false,
      };
    }
  }
  return {
    stage: 'explore',
    compound: [],
    effective: 'explore',
    switchCount: baseSwitchCount,
    classifierEnabled: false,
  };
}

function hasRule(tags: readonly string[], rule: string): boolean {
  return tags.includes(rule);
}

export class StageDetector {
  private state: StageDetectionState;
  private readonly opts: StageDetectorOptions;

  constructor(opts: StageDetectorOptions) {
    this.opts = opts;
    this.state = initialState();
  }

  getState(): StageDetectionState {
    return this.state;
  }

  // J-1 / ADR-0033 · L1.4：assembleContext 闭包取当前 stage（不开新 turn
  //   detection，避免在 prompt 装配阶段引入额外 LLM 调用）
  getCurrentStage(): AgentStage {
    return this.state.currentStage;
  }

  async detect(evidence: StageEvidence): Promise<StageVote> {
    const turnIndex = evidence.turnIndex ?? 0;
    if (this.opts.stickyTurns > 0 && this.state.switchCount > 0) {
      const turnsSinceSwitch = turnIndex - this.state.lastSwitchTurn;
      if (turnsSinceSwitch < this.opts.stickyTurns) {
        return {
          stage: this.state.currentStage,
          compound: this.state.compoundStages,
          effective: this.state.currentStage,
          switchCount: this.state.switchCount,
          classifierEnabled: this.opts.classifierEnabled && !this.state.lockedClassifier,
        };
      }
    }

    let vote: StageVote;
    if (
      this.opts.mode === 'heuristic' ||
      !this.opts.classifierEnabled ||
      this.state.lockedClassifier
    ) {
      vote = detectHeuristic(evidence);
    } else {
      vote = await this.runClassifier(evidence);
    }

    // §10.7.2 规则 2：implement ↔ verify 复合态。
    //   「改代码 → 跑测试 → 再改」是正常高频模式，verify 判定不覆盖 implement（反之亦然），
    //   只标记 compound=['implement','verify'] 让 §9.2 取工具并集：
    //   该循环内不产生任何 stage 切换，cachePrefixHash 与 prompt 缓存前缀保持稳定。
    const current = this.state.currentStage;
    if (
      (current === 'implement' && vote.stage === 'verify') ||
      (current === 'verify' && vote.stage === 'implement')
    ) {
      const compound = [
        ...new Set<AgentStage>([...this.state.compoundStages, 'implement', 'verify']),
      ];
      this.state = { ...this.state, compoundStages: compound };
      return {
        ...vote,
        stage: current,
        compound,
        effective: current,
        switchCount: this.state.switchCount,
      };
    }

    if (vote.stage !== this.state.currentStage) {
      this.state = {
        ...this.state,
        currentStage: vote.stage,
        compoundStages: vote.compound ?? [],
        switchCount: this.state.switchCount + 1,
        lastSwitchTurn: turnIndex,
      };
      vote.switchCount = this.state.switchCount;
    }
    return vote;
  }

  recordClassifierFailure(kind: ClassifierErrorKind): void {
    if (this.opts.onError) this.opts.onError(kind);
    this.state = { ...this.state, lockedClassifier: true };
  }

  private async runClassifier(evidence: StageEvidence): Promise<StageVote> {
    if (!this.opts.classifierFn) return detectHeuristic(evidence);
    const timeoutMs = this.opts.classifierTimeoutMs ?? 1000;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const out = await Promise.race([
        this.opts.classifierFn(evidence),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('classifier_timeout')), timeoutMs);
        }),
      ]);
      if (typeof out?.stage !== 'string') {
        this.recordClassifierFailure('parse_failed');
        return detectHeuristic(evidence);
      }
      return {
        stage: out.stage,
        compound: evidence.compoundPreference ?? [],
        effective: out.stage,
        switchCount: evidence.switchCount ?? 0,
        classifierEnabled: true,
      };
    } catch (e) {
      const msg = (e as Error).message ?? '';
      if (msg === 'classifier_timeout') this.recordClassifierFailure('timeout');
      else if (msg === 'circuit_open') this.recordClassifierFailure('circuit_open');
      else this.recordClassifierFailure('parse_failed');
      return detectHeuristic(evidence);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
