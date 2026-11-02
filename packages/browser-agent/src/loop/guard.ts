import { normalizeWhitespace, shortHash } from '../util/hash.ts';

export interface LoopGuardConfig {
  repeatActionWarn: number;
  repeatActionAbort: number;
  stallSnapshotCount: number;
  programStepStuck: number;
}

export type LoopSignalKind = 'action-repeat' | 'page-stalled' | 'program-stuck';

export interface LoopSignal {
  kind: LoopSignalKind;
  severity: 'warn' | 'abort';
  message: string;
  recoverable: boolean;
  suggestion: string;
}

export interface LoopGuardSnapshot {
  actionHash: string | null;
  actionRepeatCount: number;
  fingerprint: string | null;
  stallCount: number;
  stepIndex: number | null;
  stepAttempts: number;
}

/** 动作哈希归一化：不把 ref / 时间戳 / 完整输入文本纳入，避免同一动作被判成不同动作。 */
export function actionHash(kind: string, target: string, text?: string): string {
  const normalizedTarget = normalizeWhitespace(target).toLowerCase();
  const prefix = text === undefined ? '' : normalizeWhitespace(text).slice(0, 24).toLowerCase();
  const stripped = `${kind}|${normalizedTarget}|${prefix}`
    .replace(/\d{4}-\d{2}-\d{2}t[\d:.]+z?/giu, '')
    .replace(/\s+/gu, ' ');
  return shortHash(stripped, 16);
}

/**
 * 三维度循环检测（方案 §7 / C-08）：
 *   1) 动作哈希：完全重复的动作；
 *   2) 语义指纹：动作后页面无实质变化；
 *   3) 程序步进度：同一 step 反复执行仍不推进。
 */
export class LoopGuard {
  private readonly config: LoopGuardConfig;
  private lastAction: string | null = null;
  private repeatCount = 0;
  private lastFingerprint: string | null = null;
  private stallCount = 0;
  private currentStep: number | null = null;
  private stepAttempts = 0;

  constructor(config: LoopGuardConfig) {
    this.config = config;
  }

  recordAction(hash: string): LoopSignal | null {
    if (hash === this.lastAction) {
      this.repeatCount += 1;
    } else {
      this.lastAction = hash;
      this.repeatCount = 1;
    }

    if (this.repeatCount >= this.config.repeatActionAbort) {
      return {
        kind: 'action-repeat',
        severity: 'abort',
        message: `同一动作连续执行 ${this.repeatCount} 次`,
        recoverable: true,
        suggestion:
          '先感知当前页面状态，确认动作是否真的生效；检查是否有 modal 遮挡、按钮是否 disabled，再决定是否回退到上一个已验证状态。',
      };
    }
    if (this.repeatCount === this.config.repeatActionWarn) {
      return {
        kind: 'action-repeat',
        severity: 'warn',
        message: `同一动作连续执行 ${this.repeatCount} 次`,
        recoverable: true,
        suggestion: '动作可能未生效。建议先感知页面增量，再决定是否重试。',
      };
    }
    return null;
  }

  recordFingerprint(fingerprint: string): LoopSignal | null {
    if (fingerprint === this.lastFingerprint) {
      this.stallCount += 1;
    } else {
      this.lastFingerprint = fingerprint;
      this.stallCount = 1;
    }
    if (this.stallCount >= this.config.stallSnapshotCount) {
      return {
        kind: 'page-stalled',
        severity: 'abort',
        message: `连续 ${this.stallCount} 次动作后语义指纹未变化`,
        recoverable: true,
        suggestion:
          '页面可能未发生实质变化。请检查是否有验证错误、加载中遮罩或提交按钮未激活；建议重新感知当前状态后再继续。',
      };
    }
    return null;
  }

  recordStep(index: number, progressed: boolean): LoopSignal | null {
    if (progressed) {
      this.currentStep = null;
      this.stepAttempts = 0;
      return null;
    }
    if (this.currentStep === index) {
      this.stepAttempts += 1;
    } else {
      this.currentStep = index;
      this.stepAttempts = 1;
    }
    if (this.stepAttempts >= this.config.programStepStuck) {
      return {
        kind: 'program-stuck',
        severity: 'abort',
        message: `step ${index} 连续 ${this.stepAttempts} 次执行后未推进`,
        recoverable: true,
        suggestion:
          '检查是否有验证错误提示、提交按钮是否 disabled、是否有 modal 遮挡。建议先感知当前状态，再决定是否回退到该 step 之前的最后一个已验证状态。',
      };
    }
    return null;
  }

  reset(): void {
    this.lastAction = null;
    this.repeatCount = 0;
    this.lastFingerprint = null;
    this.stallCount = 0;
    this.currentStep = null;
    this.stepAttempts = 0;
  }

  snapshot(): LoopGuardSnapshot {
    return {
      actionHash: this.lastAction,
      actionRepeatCount: this.repeatCount,
      fingerprint: this.lastFingerprint,
      stallCount: this.stallCount,
      stepIndex: this.currentStep,
      stepAttempts: this.stepAttempts,
    };
  }
}
