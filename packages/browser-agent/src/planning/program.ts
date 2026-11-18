import { z } from 'zod';
import { findOperation } from '../memory/graph.ts';
import type { StateMachineMemory } from '../memory/types.ts';
import { BrowserAgentError } from '../util/errors.ts';
import { shortHash } from '../util/hash.ts';

const targetShape = {
  ref: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  name: z.string().optional(),
  selector: z.string().optional(),
};

const actionTargetBase = z.object({
  op: z.literal('invoke'),
  ...targetShape,
  opId: z.string().min(1).optional(),
  description: z.string().optional(),
});

export const programStepSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('ensureState'),
    targetState: z.string().min(1),
  }),
  actionTargetBase,
  z.object({
    op: z.literal('fill'),
    ...targetShape,
    opId: z.string().min(1).optional(),
    description: z.string().optional(),
    text: z.string().optional(),
    secretRef: z.string().min(1).optional(),
    submitKey: z.string().min(1).optional(),
    clear: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('select'),
    ...targetShape,
    opId: z.string().min(1).optional(),
    description: z.string().optional(),
    value: z.string(),
  }),
  z.object({
    op: z.literal('press'),
    key: z.string().min(1),
  }),
  z.object({
    op: z.literal('scroll'),
    deltaY: z.number(),
    deltaX: z.number().optional(),
  }),
  z.object({
    op: z.literal('wait'),
    ms: z.number().nonnegative().optional(),
    state: z.string().min(1).optional(),
    timeoutMs: z.number().positive().optional(),
  }),
  z.object({
    op: z.literal('branch'),
    condition: z
      .object({
        state: z.string().min(1).optional(),
        urlIncludes: z.string().min(1).optional(),
        refExists: z.string().min(1).optional(),
      })
      .refine(
        (value) =>
          value.state !== undefined ||
          value.urlIncludes !== undefined ||
          value.refExists !== undefined,
        { message: 'branch.condition 至少需要 state / urlIncludes / refExists 之一' },
      ),
    onFalse: z.enum(['continue', 'repair']).optional(),
    description: z.string().optional(),
  }),
  z.object({
    op: z.literal('assertState'),
    targetState: z.string().min(1),
    description: z.string().optional(),
  }),
  z.object({
    op: z.literal('assertNode'),
    ...targetShape,
    nameIncludes: z.string().min(1).optional(),
    exists: z.boolean().optional(),
    checked: z.boolean().optional(),
    hasValue: z.boolean().optional(),
    visible: z.boolean().optional(),
    minMatches: z.number().int().nonnegative().optional(),
    maxMatches: z.number().int().nonnegative().optional(),
    soft: z.boolean().optional(),
    description: z.string().optional(),
  }),
  z.object({
    op: z.literal('assertUrl'),
    includes: z.string().min(1).optional(),
    equals: z.string().optional(),
    soft: z.boolean().optional(),
    description: z.string().optional(),
  }),
]);

export type ProgramStep = z.infer<typeof programStepSchema>;

export const programSchema = z
  .object({
    programId: z.string().min(1),
    origin: z.string().min(1),
    taskSignature: z.string().min(1).optional(),
    notes: z.string().optional(),
    steps: z.array(programStepSchema).min(1).max(200),
  })
  .strict();

export type Program = z.infer<typeof programSchema>;

export interface ProgramValidationOptions {
  memory: StateMachineMemory | null;
  maxSteps: number;
}

export interface ProgramValidationResult {
  program: Program;
  warnings: string[];
}

/** 归一化任务描述：去掉参数值/URL/数字，只保留操作意图，作为缓存键的一部分。 */
export function taskSignatureOf(description: string): string {
  const normalized = description
    .toLowerCase()
    .replace(/https?:\/\/\S+/gu, '<url>')
    .replace(/["'“”‘’][^"'“”‘’]*["'“”‘’]/gu, '<quoted>')
    .replace(/\b\d+\b/gu, '<n>')
    .replace(/\s+/gu, ' ')
    .trim();
  return shortHash(`task:${normalized}`, 16);
}

export function parseProgram(
  raw: unknown,
  options: ProgramValidationOptions,
): ProgramValidationResult {
  const parsed = programSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BrowserAgentError(
      'PROGRAM_INVALID',
      '程序 IR 结构非法（op 只能是 ensureState|invoke|fill|select|press|scroll|wait|branch|assertState|assertNode|assertUrl；导航请用 browser_navigate，IR 无 navigate 步骤）',
      {
        details: {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
          })),
        },
      },
    );
  }

  const program = parsed.data;
  if (program.steps.length > options.maxSteps) {
    throw new BrowserAgentError(
      'PROGRAM_INVALID',
      `程序步数 ${program.steps.length} 超过上限 ${options.maxSteps}，请拆分任务或补全记忆`,
      { details: { steps: program.steps.length, maxSteps: options.maxSteps } },
    );
  }

  const warnings: string[] = [];
  for (const [index, step] of program.steps.entries()) {
    validateStep(step, index, options, warnings);
  }
  return { program, warnings };
}

function validateStep(
  step: ProgramStep,
  index: number,
  options: ProgramValidationOptions,
  warnings: string[],
): void {
  if (step.op === 'fill') {
    if (step.text === undefined && step.secretRef === undefined) {
      throw new BrowserAgentError('PROGRAM_INVALID', `step ${index} fill 需要 text 或 secretRef`);
    }
    if (step.text !== undefined && step.secretRef !== undefined) {
      throw new BrowserAgentError(
        'PROGRAM_INVALID',
        `step ${index} fill 不能同时提供 text 与 secretRef`,
      );
    }
    if (step.secretRef !== undefined) normalizeSecretRef(step.secretRef, index);
  }

  if (step.op === 'invoke' || step.op === 'fill' || step.op === 'select') {
    const hasTarget =
      step.opId !== undefined ||
      step.ref !== undefined ||
      (step.role !== undefined && step.name !== undefined);
    if (!hasTarget) {
      throw new BrowserAgentError(
        'PROGRAM_INVALID',
        `step ${index} ${step.op} 需要 opId / ref / role+name 中的一种目标（首次访问：先 browser_navigate + browser_snapshot，用快照里的 role+name 定位）`,
      );
    }
    if (step.opId !== undefined && options.memory !== null) {
      if (findOperation(options.memory, step.opId) === null) {
        throw new BrowserAgentError(
          'PROGRAM_INVALID',
          `step ${index} 引用了记忆里不存在的 opId：${step.opId}`,
          {
            details: { opId: step.opId, hint: '先运行 browser_learn 或使用 role+name/ref' },
          },
        );
      }
    }
    if (step.opId === undefined && options.memory !== null) {
      const hint =
        options.memory.states !== undefined && Object.keys(options.memory.states).length >= 1
          ? '首次任务可直接用 role+name；后续同任务建议用 opId 锚点提升回放稳定性'
          : '';
      // 首跑没有记忆是正常路径，不再劝导性告警；仅在有记忆时提示可升级为锚点。
      if (hint.length > 0) warnings.push(`step ${index} ${hint}`);
    }
    if (step.ref !== undefined) {
      warnings.push(
        `step ${index} 使用 ref 定位（仅本次会话有效，跨会话回放会失效）；建议改用 role+name 建立稳定目标`,
      );
    }
  }

  if (step.op === 'assertNode') {
    const hasTarget = step.ref !== undefined || step.role !== undefined;
    if (!hasTarget) {
      throw new BrowserAgentError(
        'PROGRAM_INVALID',
        `step ${index} assertNode 需要 ref 或 role 作为目标`,
      );
    }
    const min = step.minMatches ?? (step.exists === false ? 0 : 1);
    const max = step.maxMatches ?? (step.exists === false ? 0 : Number.POSITIVE_INFINITY);
    if (min > max) {
      throw new BrowserAgentError(
        'PROGRAM_INVALID',
        `step ${index} assertNode 的匹配数区间无效（min ${min} > max ${max}）`,
      );
    }
    if (step.exists === false && step.minMatches !== undefined && step.minMatches > 0) {
      throw new BrowserAgentError(
        'PROGRAM_INVALID',
        `step ${index} assertNode exists=false 与 minMatches>0 互斥`,
      );
    }
  }

  if (step.op === 'assertUrl' && step.includes === undefined && step.equals === undefined) {
    throw new BrowserAgentError(
      'PROGRAM_INVALID',
      `step ${index} assertUrl 需要 includes 或 equals`,
    );
  }

  if (step.op === 'ensureState' || step.op === 'assertState') {
    if (options.memory === null || options.memory.states[step.targetState] === undefined) {
      throw new BrowserAgentError(
        'PROGRAM_INVALID',
        `step ${index} 引用了记忆里不存在的目标状态：${step.targetState}（首次任务不要引用 stateId，改用 role+name 步骤；或先 browser_learn 建立状态记忆）`,
        { details: { targetState: step.targetState } },
      );
    }
  }

  if (step.op === 'branch') {
    if (step.condition.state !== undefined) {
      if (options.memory === null || options.memory.states[step.condition.state] === undefined) {
        warnings.push(`step ${index} branch 引用了未知状态 ${step.condition.state}`);
      }
    }
  }

  if (step.op === 'wait' && step.ms === undefined && step.state === undefined) {
    throw new BrowserAgentError('PROGRAM_INVALID', `step ${index} wait 需要 ms 或 state`);
  }
}

export function normalizeSecretRef(raw: string, stepIndex?: number): string {
  const stripped = raw.trim().replace(/^\{\{/u, '').replace(/\}\}$/u, '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/u.test(stripped)) {
    throw new BrowserAgentError(
      'PROGRAM_INVALID',
      `${stepIndex === undefined ? '' : `step ${stepIndex} `}secretRef 只能是 Vault 变量名（如 {{PASSWORD}}）`,
    );
  }
  return stripped;
}
