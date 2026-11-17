import type { BrowserPage, TargetSpec } from '../cdp/page.ts';
import type { BrowserAgentConfig } from '../config.ts';
import { actionHash, type LoopGuard } from '../loop/guard.ts';
import { findOperation, findPath, findState } from '../memory/graph.ts';
import type { MemoryLearner } from '../memory/learner.ts';
import type { StateMachineMemory } from '../memory/types.ts';
import { signatureSimilarity } from '../perception/fingerprint.ts';
import type { DiffResult } from '../perception/format.ts';
import type { ProbeNode, ProbeResult } from '../perception/types.ts';
import type { SecretFillPort } from '../planning/ports.ts';
import type { Program, ProgramStep } from '../planning/program.ts';
import {
  BrowserAgentError,
  type BrowserErrorCode,
  errorMessage,
  isBrowserAgentError,
} from '../util/errors.ts';
import { normalizeWhitespace, urlPatternOf } from '../util/hash.ts';
import type { Logger } from '../util/logger.ts';

export interface CurrentPageState {
  probe: ProbeResult;
  urlPattern: string;
  fingerprint: string;
  signature: string[];
  stateId: string | null;
}

export interface StepReport {
  index: number;
  op: ProgramStep['op'];
  ok: boolean;
  stateId: string | null;
  fingerprint: string;
  summary?: string;
  error?: {
    code: BrowserErrorCode;
    message: string;
    recoverable: boolean;
  };
}

export interface RunErrorInfo {
  code: BrowserErrorCode;
  message: string;
  recoverable: boolean;
  details?: Record<string, unknown>;
  suggestion?: string;
}

export interface RunReport {
  ok: boolean;
  programId: string;
  origin: string;
  steps: StepReport[];
  finalState: CurrentPageState | null;
  /** 最近一个已知状态 id；PROGRAM_STUCK 时作为回退目标交给上层。 */
  lastVerifiedStateId: string | null;
  warnings: string[];
  error?: RunErrorInfo;
}

export interface ProgramRunnerOptions {
  page: BrowserPage;
  memory: StateMachineMemory;
  learner: MemoryLearner;
  loopGuard: LoopGuard;
  config: BrowserAgentConfig;
  logger: Logger;
  vault?: SecretFillPort;
}

/**
 * 确定性执行器：逐条把 IR 翻译为 CDP 动作。
 * 主干路径不调用任何 LLM；失败只返回结构化错误，由上层决定修复/补图。
 */
export class ProgramRunner {
  private readonly options: ProgramRunnerOptions;
  private lastVerifiedStateId: string | null = null;

  constructor(options: ProgramRunnerOptions) {
    this.options = options;
    this.options.loopGuard.reset();
  }

  async run(program: Program): Promise<RunReport> {
    const steps: StepReport[] = [];
    const warnings: string[] = [];
    let current: CurrentPageState | null = null;
    let failedIndex = -1;
    this.lastVerifiedStateId = null;

    try {
      const initialProbe = await this.options.page.probe();
      current = await this.observe(initialProbe, null, null, false);
      const initialOrigin = new URL(current.probe.url).origin;
      if (initialOrigin !== program.origin) {
        // 程序与页面 origin 不一致 = 在错误站点上执行记忆锚点动作，必须硬失败。
        throw new BrowserAgentError(
          'ORIGIN_MISMATCH',
          `当前页面 origin=${initialOrigin} 与程序 origin=${program.origin} 不一致，拒绝执行`,
          {
            recoverable: true,
            details: {
              currentOrigin: initialOrigin,
              programOrigin: program.origin,
              suggestion:
                '先 browser_navigate 到程序对应站点再执行；或按当前页面重新合成程序（origin 必须与页面一致）。',
            },
          },
        );
      }
      if (current.stateId !== null) this.lastVerifiedStateId = current.stateId;

      for (const [index, step] of program.steps.entries()) {
        failedIndex = index;
        const before = current;
        const outcome = await this.runStepWithStuckGuard(index, step, before, warnings);
        current = outcome.state;
        if (current.stateId !== null) this.lastVerifiedStateId = current.stateId;
        steps.push({
          index,
          op: step.op,
          ok: true,
          stateId: current.stateId,
          fingerprint: current.fingerprint,
          ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
        });
      }

      return {
        ok: true,
        programId: program.programId,
        origin: program.origin,
        steps,
        finalState: current,
        lastVerifiedStateId: this.lastVerifiedStateId,
        warnings,
      };
    } catch (error) {
      const failure = isBrowserAgentError(error)
        ? error
        : new BrowserAgentError('CDP_ERROR', errorMessage(error), { cause: error });
      if (failedIndex >= 0) {
        steps.push({
          index: failedIndex,
          op: program.steps[failedIndex]?.op ?? 'wait',
          ok: false,
          stateId: current?.stateId ?? null,
          fingerprint: current?.fingerprint ?? '',
          error: {
            code: failure.code,
            message: failure.message,
            recoverable: failure.recoverable,
          },
        });
      }
      const suggestion = suggestionFor(failure.code);
      return {
        ok: false,
        programId: program.programId,
        origin: program.origin,
        steps,
        finalState: current,
        lastVerifiedStateId: this.lastVerifiedStateId,
        warnings,
        error: {
          code: failure.code,
          message: failure.message,
          recoverable: failure.recoverable,
          ...(failure.details === undefined ? {} : { details: failure.details }),
          ...(suggestion === undefined ? {} : { suggestion }),
        },
      };
    }
  }

  /**
   * 单步执行的外层包装：接线 LoopGuard.recordStep（方案 §7 / C-08 第三维）。
   * 只有 invoke（点击）参与同一步的有界重试：
   *  - 仅当 opId 能解析到「已知且非 destructive」的记忆操作时才自动重试，防止重复提交；
   *  - 重试期间冻结 stall 维度，避免两个维度互相抢占；
   *  - 连续 programStepStuck 次无进展 → PROGRAM_STUCK，带 lastVerifiedStateId 供上层回退。
   */
  private async runStepWithStuckGuard(
    index: number,
    step: ProgramStep,
    before: CurrentPageState,
    warnings: string[],
  ): Promise<{ state: CurrentPageState; summary: string }> {
    if (step.op !== 'invoke') {
      try {
        const outcome = await this.executeStep(step, before);
        this.options.loopGuard.recordStep(index, true);
        return outcome;
      } catch (error) {
        // 软断言：失败记入报告但不中断，供测试报告汇总（硬断言仍然立即失败）。
        if (
          (step.op === 'assertNode' || step.op === 'assertUrl') &&
          step.soft === true &&
          isBrowserAgentError(error) &&
          error.code === 'ASSERT_FAILED'
        ) {
          const summary = `soft-failed: ${error.message}`;
          warnings.push(`step ${index} ${summary}`);
          this.options.loopGuard.recordStep(index, true);
          return { state: before, summary };
        }
        throw error;
      }
    }

    const known = step.opId === undefined ? null : findOperation(this.options.memory, step.opId);
    const retryable =
      step.opId !== undefined && known !== null && known.operation.destructive !== true;

    let attempt = 0;
    for (;;) {
      attempt += 1;
      const outcome = await this.executeStep(step, before, { trackLoop: attempt === 1 });
      const progressed =
        outcome.state.fingerprint !== before.fingerprint ||
        outcome.state.stateId !== before.stateId;

      if (progressed || !retryable) {
        if (!progressed) {
          warnings.push(
            `step ${index} 点击后页面无可见变化（目标未锚定记忆或标记为 destructive，未自动重试）`,
          );
        }
        this.options.loopGuard.recordStep(index, true);
        return outcome;
      }

      const signal = this.options.loopGuard.recordStep(index, false);
      if (signal !== null) {
        throw new BrowserAgentError('PROGRAM_STUCK', signal.message, {
          recoverable: true,
          details: {
            stepIndex: index,
            stepOp: step.op,
            opId: step.opId,
            attempts: attempt,
            lastVerifiedStateId: this.lastVerifiedStateId,
            suggestion: signal.suggestion,
          },
        });
      }
    }
  }

  private async executeStep(
    step: ProgramStep,
    before: CurrentPageState,
    options: { trackLoop?: boolean } = {},
  ): Promise<{ state: CurrentPageState; summary: string }> {
    const trackLoop = options.trackLoop ?? true;
    switch (step.op) {
      case 'ensureState':
        return this.executeEnsureState(step.targetState, before);
      case 'invoke':
        return this.executeInvoke(step, before, trackLoop);
      case 'fill':
        return this.executeFill(step, before);
      case 'select':
        return this.executeSelect(step, before, trackLoop);
      case 'press': {
        const result = await this.options.page.press(step.key);
        const state = await this.observe(result.probe, before.stateId, null, trackLoop);
        return { state, summary: diffSummary(result.diff) };
      }
      case 'scroll': {
        const result = await this.options.page.scroll(step.deltaX ?? 0, step.deltaY);
        const state = await this.observe(result.probe, before.stateId, null, trackLoop);
        return { state, summary: diffSummary(result.diff) };
      }
      case 'wait':
        return this.executeWait(step, before);
      case 'branch':
        return this.executeBranch(step, before);
      case 'assertNode':
        return this.executeAssertNode(step, before);
      case 'assertUrl':
        return this.executeAssertUrl(step, before);
      case 'assertState': {
        if (before.stateId !== step.targetState) {
          throw new BrowserAgentError(
            'TRANSITION_MISMATCH',
            `期望状态 ${step.targetState}，实际 ${before.stateId ?? 'unknown'}`,
            {
              recoverable: true,
              details: {
                expected: step.targetState,
                actual: before.stateId,
                fingerprint: before.fingerprint,
              },
            },
          );
        }
        return { state: before, summary: `asserted ${step.targetState}` };
      }
      default:
        throw new BrowserAgentError('PROGRAM_INVALID', '未知的程序步骤');
    }
  }

  private executeAssertNode(
    step: Extract<ProgramStep, { op: 'assertNode' }>,
    before: CurrentPageState,
  ): { state: CurrentPageState; summary: string } {
    const matches = matchAssertNodes(step, this.options.page.currentRefs, before.probe.nodes);
    const exists = step.exists ?? true;
    const min = step.minMatches ?? (exists ? 1 : 0);
    const max = step.maxMatches ?? (exists ? Number.POSITIVE_INFINITY : 0);

    const countOk = matches.length >= min && matches.length <= max;
    const problems: string[] = [];
    if (!countOk) {
      const expected =
        min === max ? String(min) : `${min}..${max === Number.POSITIVE_INFINITY ? '∞' : max}`;
      problems.push(`匹配数 ${matches.length}（期望 ${expected}）`);
    }
    for (const node of matches) {
      if (step.nameIncludes !== undefined && !node.name.includes(step.nameIncludes)) {
        problems.push(`${node.role} "${node.name}" 不包含 "${step.nameIncludes}"`);
      }
      if (step.checked !== undefined && (node.attrs['checked'] === true) !== step.checked) {
        problems.push(
          `${node.role} "${node.name}" checked=${node.attrs['checked'] === true}，期望 ${step.checked}`,
        );
      }
      if (step.hasValue !== undefined && (node.attrs['hasValue'] === true) !== step.hasValue) {
        problems.push(
          `${node.role} "${node.name}" hasValue=${node.attrs['hasValue'] === true}，期望 ${step.hasValue}`,
        );
      }
      if (step.visible !== undefined && (node.viewport !== 'outside') !== step.visible) {
        problems.push(`${node.role} "${node.name}" viewport=${node.viewport}`);
      }
    }

    if (problems.length > 0) {
      throw new BrowserAgentError(
        'ASSERT_FAILED',
        `assertNode 失败：${describeTarget(step)} — ${problems.join('；')}`,
        {
          recoverable: true,
          details: {
            target: { ref: step.ref ?? null, role: step.role ?? null, name: step.name ?? null },
            matched: matches.length,
            problems,
          },
        },
      );
    }
    return {
      state: before,
      summary: `assertNode ok: ${step.description ?? describeTarget(step)} ×${matches.length}`,
    };
  }

  private executeAssertUrl(
    step: Extract<ProgramStep, { op: 'assertUrl' }>,
    before: CurrentPageState,
  ): { state: CurrentPageState; summary: string } {
    const url = before.probe.url;
    if (step.equals !== undefined && url !== step.equals) {
      throw new BrowserAgentError(
        'ASSERT_FAILED',
        `assertUrl 失败：期望等于 ${step.equals}，实际 ${url}`,
        { recoverable: true, details: { expected: step.equals, actual: url } },
      );
    }
    if (step.includes !== undefined && !url.includes(step.includes)) {
      throw new BrowserAgentError(
        'ASSERT_FAILED',
        `assertUrl 失败：期望包含 ${step.includes}，实际 ${url}`,
        { recoverable: true, details: { expectedIncludes: step.includes, actual: url } },
      );
    }
    return { state: before, summary: `assertUrl ok: ${step.equals ?? step.includes}` };
  }

  private async executeEnsureState(
    targetState: string,
    before: CurrentPageState,
  ): Promise<{ state: CurrentPageState; summary: string }> {
    if (before.stateId === targetState) {
      return { state: before, summary: `already at ${targetState}` };
    }
    if (before.stateId === null) {
      throw new BrowserAgentError(
        'NO_KNOWN_PATH',
        `当前页面状态未在记忆中，无法 ensureState ${targetState}`,
        {
          recoverable: true,
          details: {
            urlPattern: before.urlPattern,
            fingerprint: before.fingerprint,
            suggestion: '先通过 browser_learn 或显式 ref 动作补充记忆',
          },
        },
      );
    }
    const path = findPath(this.options.memory, before.stateId, targetState);
    if (path === null) {
      throw new BrowserAgentError(
        'NO_KNOWN_PATH',
        `状态图中没有 ${before.stateId} → ${targetState} 的已知路径`,
        {
          recoverable: true,
          details: {
            from: before.stateId,
            to: targetState,
            suggestion: '运行 browser_learn 做局部补图，或改用显式 ref/role 步骤',
          },
        },
      );
    }

    let state = before;
    const traversed: string[] = [];
    for (const edge of path) {
      const operation = findOperation(this.options.memory, edge.opId, edge.from);
      if (operation === null) {
        throw new BrowserAgentError('NO_KNOWN_PATH', `转移边引用了不存在的 opId：${edge.opId}`, {
          recoverable: true,
          details: { edge },
        });
      }
      const guard = this.guardAction('click', edge.opId);
      if (guard !== null) throw guard;
      const target = targetFromOperation(operation.operation.target);
      const result = await this.options.page.click(target);
      state = await this.observe(result.probe, state.stateId, edge.opId);
      traversed.push(edge.opId);

      if (state.stateId !== edge.to) {
        const expected = this.options.memory.states[edge.to];
        const score =
          expected?.signature === undefined
            ? 0
            : signatureSimilarity(state.signature, expected.signature);
        throw new BrowserAgentError(
          'TRANSITION_MISMATCH',
          `执行 ${edge.opId} 后到达 ${state.stateId ?? 'unknown'}，未到达预期 ${edge.to}`,
          {
            recoverable: true,
            details: {
              opId: edge.opId,
              expected: edge.to,
              actual: state.stateId,
              similarityHint: Number(score.toFixed(3)),
            },
          },
        );
      }
    }

    if (state.stateId !== targetState) {
      throw new BrowserAgentError(
        'TRANSITION_MISMATCH',
        `ensureState 结束于 ${state.stateId ?? 'unknown'}，预期 ${targetState}`,
        { recoverable: true, details: { traversed } },
      );
    }
    return { state, summary: `ensureState via ${traversed.join(' → ')}` };
  }

  private async executeInvoke(
    step: Extract<ProgramStep, { op: 'invoke' }>,
    before: CurrentPageState,
    trackLoop: boolean,
  ): Promise<{ state: CurrentPageState; summary: string }> {
    const { target, opId } = this.resolveTarget(step, before.stateId);
    const guard = this.guardAction('click', opId ?? `${target.role ?? ''}:${target.name ?? ''}`);
    if (guard !== null) throw guard;
    const result = await this.options.page.click(target);
    const state = await this.observe(result.probe, before.stateId, opId, trackLoop);
    return { state, summary: diffSummary(result.diff) };
  }

  private async executeFill(
    step: Extract<ProgramStep, { op: 'fill' }>,
    before: CurrentPageState,
  ): Promise<{ state: CurrentPageState; summary: string }> {
    const { target, opId } = this.resolveTarget(step, before.stateId);
    const guard = this.guardAction(
      'type',
      opId ?? `${target.role ?? ''}:${target.name ?? ''}`,
      step.text,
    );
    if (guard !== null) throw guard;

    if (step.secretRef !== undefined) {
      const vault = this.options.vault;
      if (vault === undefined) {
        throw new BrowserAgentError('PROGRAM_INVALID', '程序包含 secretRef，但 Vault 未启用');
      }
      const origin = new URL(before.probe.url).origin;
      await vault.fillSecret(this.options.page, target, step.secretRef, origin);
      const probe = await this.options.page.probe();
      // fill 不改页面结构指纹（输入值不进签名），不参与 stall 维度；带 submitKey 的提交动作除外。
      const state = await this.observe(probe, before.stateId, opId, step.submitKey !== undefined);
      return { state, summary: 'secret filled (value not exposed)' };
    }

    const result = await this.options.page.type(target, step.text ?? '', {
      ...(step.clear === undefined ? {} : { clear: step.clear }),
      ...(step.submitKey === undefined ? {} : { submitKey: step.submitKey }),
    });
    const state = await this.observe(
      result.probe,
      before.stateId,
      opId,
      step.submitKey !== undefined,
    );
    return { state, summary: diffSummary(result.diff) };
  }

  private async executeSelect(
    step: Extract<ProgramStep, { op: 'select' }>,
    before: CurrentPageState,
    trackLoop: boolean,
  ): Promise<{ state: CurrentPageState; summary: string }> {
    const { target, opId } = this.resolveTarget(step, before.stateId);
    const guard = this.guardAction(
      'select',
      opId ?? `${target.role ?? ''}:${target.name ?? ''}`,
      step.value,
    );
    if (guard !== null) throw guard;
    const result = await this.options.page.select(target, step.value);
    const state = await this.observe(result.probe, before.stateId, opId, trackLoop);
    return { state, summary: diffSummary(result.diff) };
  }

  private async executeWait(
    step: Extract<ProgramStep, { op: 'wait' }>,
    before: CurrentPageState,
  ): Promise<{ state: CurrentPageState; summary: string }> {
    if (step.ms !== undefined && step.state === undefined) {
      await delay(step.ms);
      return { state: before, summary: `waited ${step.ms}ms` };
    }
    const timeoutMs = step.timeoutMs ?? 5_000;
    if (step.state !== undefined) {
      const targetState = step.state;
      const result = await this.options.page.waitForState(
        (probe) => this.matchesState(probe, targetState),
        timeoutMs,
      );
      if (!result.matched) {
        throw new BrowserAgentError(
          'ACTION_TIMEOUT',
          `等待状态 ${targetState} 超时（${timeoutMs}ms）`,
          { recoverable: true, details: { targetState, timeoutMs } },
        );
      }
      const state = await this.observe(result.probe, before.stateId, null);
      return { state, summary: `state ${targetState} reached` };
    }
    return { state: before, summary: 'no-op wait' };
  }

  private async executeBranch(
    step: Extract<ProgramStep, { op: 'branch' }>,
    before: CurrentPageState,
  ): Promise<{ state: CurrentPageState; summary: string }> {
    const matched = this.evaluateCondition(step.condition, before);
    if (matched) return { state: before, summary: 'branch taken' };
    if (step.onFalse === 'continue') return { state: before, summary: 'branch false → continue' };
    throw new BrowserAgentError(
      'REPAIR_REQUIRED',
      'branch 条件不满足，按 onFalse=repair 请求修复',
      {
        recoverable: true,
        details: { condition: step.condition, stateId: before.stateId },
      },
    );
  }

  private evaluateCondition(
    condition: {
      state?: string | undefined;
      urlIncludes?: string | undefined;
      refExists?: string | undefined;
    },
    state: CurrentPageState,
  ): boolean {
    if (condition.state !== undefined && state.stateId !== condition.state) return false;
    if (condition.urlIncludes !== undefined && !state.probe.url.includes(condition.urlIncludes)) {
      return false;
    }
    if (
      condition.refExists !== undefined &&
      !this.options.page.currentRefs.has(condition.refExists)
    ) {
      return false;
    }
    return true;
  }

  private matchesState(probe: ProbeResult, targetState: string): boolean {
    const urlPattern = urlPatternOf(probe.url);
    const { fingerprint, signature } = this.options.page.fingerprint(probe);
    const matched = findState(this.options.memory, { urlPattern, fingerprint, signature });
    return matched?.id === targetState;
  }

  private resolveTarget(
    step: Extract<ProgramStep, { op: 'invoke' } | { op: 'fill' } | { op: 'select' }>,
    currentStateId: string | null,
  ): { target: TargetSpec; opId: string | null } {
    if (step.opId !== undefined) {
      const found =
        currentStateId === null
          ? findOperation(this.options.memory, step.opId)
          : (findOperation(this.options.memory, step.opId, currentStateId) ??
            findOperation(this.options.memory, step.opId));
      if (found === null) {
        throw new BrowserAgentError('TARGET_NOT_FOUND', `记忆中没有 opId ${step.opId}`, {
          recoverable: true,
          details: { opId: step.opId },
        });
      }
      return { target: targetFromOperation(found.operation.target), opId: step.opId };
    }

    const target: TargetSpec = {};
    if (step.ref !== undefined) target.ref = step.ref;
    if (step.role !== undefined) target.role = step.role;
    if (step.name !== undefined) target.name = step.name;
    if (step.selector !== undefined) target.selector = step.selector;
    return { target, opId: null };
  }

  private guardAction(kind: string, target: string, text?: string): BrowserAgentError | null {
    const hash = actionHash(kind, target, text);
    const signal = this.options.loopGuard.recordAction(hash);
    if (signal === null) return null;
    if (signal.severity === 'warn') {
      this.options.logger.warn(signal.message, {
        kind: signal.kind,
        suggestion: signal.suggestion,
      });
      return null;
    }
    return new BrowserAgentError('LOOP_ABORTED', signal.message, {
      recoverable: signal.recoverable,
      details: { kind: signal.kind, suggestion: signal.suggestion },
    });
  }

  private async observe(
    probe: ProbeResult,
    previousStateId: string | null,
    actionOpId: string | null,
    trackLoop = true,
  ): Promise<CurrentPageState> {
    const urlPattern = urlPatternOf(probe.url);
    const { fingerprint, signature } = this.options.page.fingerprint(probe);
    const observed = await this.options.learner.observe({
      probe,
      urlPattern,
      fingerprint,
      signature,
      previousStateId,
      actionOpId,
    });

    if (trackLoop) {
      const stall = this.options.loopGuard.recordFingerprint(fingerprint);
      if (stall !== null && stall.severity === 'abort') {
        throw new BrowserAgentError('PAGE_STALLED', stall.message, {
          recoverable: stall.recoverable,
          details: { suggestion: stall.suggestion },
        });
      }
    }

    return {
      probe,
      urlPattern,
      fingerprint,
      signature,
      stateId: observed.state.id,
    };
  }
}

function targetFromOperation(target: {
  role: string;
  name: string;
  fallbackSelectors: string[];
}): TargetSpec {
  const spec: TargetSpec = { role: target.role, name: target.name };
  const selector = target.fallbackSelectors[0];
  if (selector !== undefined) spec.selector = selector;
  return spec;
}

function diffSummary(diff: DiffResult): string {
  return `Δ+${diff.added} -${diff.removed} ~${diff.modified}`;
}

/** assertNode 的目标匹配：ref 走会话 refs 表，否则按 role+name 在最新探针里筛。 */
function matchAssertNodes(
  step: Extract<ProgramStep, { op: 'assertNode' }>,
  refs: Map<string, ProbeNode>,
  nodes: readonly ProbeNode[],
): ProbeNode[] {
  if (step.ref !== undefined) {
    const node = refs.get(step.ref);
    return node === undefined ? [] : [node];
  }
  const role = step.role?.toLowerCase();
  const name = step.name === undefined ? undefined : normalizeWhitespace(step.name).toLowerCase();
  return nodes.filter((node) => {
    if (role !== undefined && node.role.toLowerCase() !== role) return false;
    if (name !== undefined && normalizeWhitespace(node.name).toLowerCase() !== name) {
      return false;
    }
    return true;
  });
}

function describeTarget(target: {
  ref?: string | undefined;
  role?: string | undefined;
  name?: string | undefined;
}): string {
  if (target.ref !== undefined) return `ref ${target.ref}`;
  return `${target.role ?? '?'}${target.name === undefined ? '' : ` "${target.name}"`}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function suggestionFor(code: BrowserErrorCode): string | undefined {
  switch (code) {
    case 'NO_KNOWN_PATH':
      return '运行 browser_learn 做局部补图，或把 ensureState 换成显式 ref/role 动作。';
    case 'TARGET_NOT_FOUND':
    case 'AMBIGUOUS_TARGET':
      return '先 browser_snapshot 获取最新 ref；若页面结构已变化，用 role+name 或 selector 重新定位。';
    case 'NOT_ACTIONABLE':
      return '检查元素是否被遮挡、disabled 或在视口外；可先 scroll/wait，再重试。';
    case 'PROGRAM_STUCK':
      return '同一步连续多次点击后页面无变化，已中止。请感知当前页面（校验错误/遮罩/按钮状态），从 details.lastVerifiedStateId 回退后重新合成该步。';
    case 'ORIGIN_MISMATCH':
      return '先 browser_navigate 到程序对应站点；程序 origin 必须与当前页面一致。';
    case 'PAGE_STALLED':
      return '页面语义未变化。请检查验证错误、loading 遮罩或按钮状态，再决定是否继续。';
    case 'LOOP_ABORTED':
      return '同一动作重复过多次，已中止。请重新感知页面并回退到上一个已验证状态。';
    case 'TRANSITION_MISMATCH':
      return '实际到达状态与记忆不一致，记忆可能已漂移；建议局部补图或更新 opId 定位。';
    case 'ASSERT_FAILED':
      return '断言失败：页面与预期不符。检查定位条件（role/name/flags），或先 snapshot 确认实际页面；软断言（soft:true）只记入报告不中断。';
    default:
      return undefined;
  }
}
