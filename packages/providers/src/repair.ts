// §5.7 五级修复策略：
//   1) 直接 JSON.parse
//   2) 去除 Markdown 围栏（```json ... ```）
//   3) 截断修复（补齐未闭合的 " { [ 与转义）
//   4) 返回失败 + 原始片段（让模型自纠正，最多 2 次）
//   5) 第三次失败 → 触发 LoopGuard（由调用方负责）

import { ModelToolArgsInvalidError, ok, type Result } from '@shanhai/contracts';

type RepairError = InstanceType<typeof ModelToolArgsInvalidError>;
type RepairResult = Result<unknown, RepairError>;

const FENCE_RE = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/m;

export function stripFences(raw: string): string {
  const trimmed = raw.trim();
  const m = FENCE_RE.exec(trimmed);
  if (m?.[1]) return m[1];
  if (trimmed.startsWith('```')) {
    const withoutStart = trimmed.replace(/^```(?:json)?\s*\n?/, '');
    const withoutEnd = withoutStart.replace(/\n?```\s*$/, '');
    return withoutEnd.trim();
  }
  return trimmed;
}

export function tryDirectParse(raw: string): RepairResult {
  try {
    return ok(JSON.parse(raw));
  } catch (e) {
    return {
      ok: false,
      error: new ModelToolArgsInvalidError({ message: 'direct JSON.parse failed', cause: e }),
    };
  }
}

export function tryFencedParse(raw: string): RepairResult {
  const stripped = stripFences(raw);
  if (stripped === raw) {
    return { ok: false, error: new ModelToolArgsInvalidError({ message: 'no fence to strip' }) };
  }
  return tryDirectParse(stripped);
}

export function tryTruncatedRepair(raw: string): RepairResult {
  const cleaned = stripFences(raw);
  const repaired = repairUnbalanced(cleaned);
  if (repaired === cleaned) {
    return {
      ok: false,
      error: new ModelToolArgsInvalidError({ message: 'truncation repair made no changes' }),
    };
  }
  try {
    return ok(JSON.parse(repaired));
  } catch (e) {
    return {
      ok: false,
      error: new ModelToolArgsInvalidError({
        message: 'truncation repair did not yield valid JSON',
        cause: e,
        details: { repaired },
      }),
    };
  }
}

interface RepairState {
  out: string;
  stack: string[];
  quote: '"' | "'" | null;
  escape: boolean;
}

function repairUnbalanced(input: string): string {
  const s: RepairState = { out: '', stack: [], quote: null, escape: false };
  for (let i = 0; i < input.length; i += 1) {
    stepRepair(input, i, s);
  }
  closeOpenStructures(s);
  return s.out;
}

function stepRepair(input: string, i: number, s: RepairState): void {
  const ch = input[i] ?? '';
  if (s.quote !== null) {
    updateStringState(s, ch);
    s.out += ch;
    return;
  }
  if (ch === '"' || ch === "'") {
    s.quote = ch;
    s.out += ch;
    return;
  }
  if (ch === '{' || ch === '[') {
    s.stack.push(ch === '{' ? '}' : ']');
    s.out += ch;
    return;
  }
  if (ch === '}' || ch === ']') {
    s.stack.pop();
    s.out += ch;
    return;
  }
  // 尾逗号清理：JSON 不允许 `,}` / `,]` / 以逗号结尾，直接丢弃该逗号
  if (ch === ',' && isTrailingComma(input, i)) return;
  s.out += ch;
}

function updateStringState(s: RepairState, ch: string): void {
  if (s.escape) {
    s.escape = false;
    return;
  }
  if (ch === '\\') {
    s.escape = true;
    return;
  }
  if (ch === s.quote) s.quote = null;
}

function closeOpenStructures(s: RepairState): void {
  while (s.stack.length > 0) {
    const closer = s.stack.pop();
    if (closer) s.out += closer;
  }
  if (s.quote !== null) s.out += s.quote;
}

// 判定 input[index] 处的逗号是否为「尾逗号」：跳过其后的空白即遇闭合符或输入结束
function isTrailingComma(input: string, index: number): boolean {
  let j = index + 1;
  while (j < input.length) {
    const gap = input[j] ?? '';
    if (gap !== ' ' && gap !== '\t' && gap !== '\n' && gap !== '\r') break;
    j += 1;
  }
  const next = input[j] ?? '';
  return next === '}' || next === ']' || next === '';
}

export type RepairLevel = 'direct' | 'fenced' | 'truncated';

export function repairJsonArgs(raw: string): Result<unknown> {
  const r1 = tryDirectParse(raw);
  if (r1.ok) return r1;
  const r2 = tryFencedParse(raw);
  if (r2.ok) return r2;
  const r3 = tryTruncatedRepair(raw);
  if (r3.ok) return r3;
  return r1;
}

export interface RepairFeedback {
  raw: string;
  attempts: RepairLevel[];
  finalError: ModelToolArgsInvalidErrorType;
}

type ModelToolArgsInvalidErrorType = InstanceType<typeof ModelToolArgsInvalidError>;

export function buildRepairFeedback(raw: string): RepairFeedback {
  const attempts: RepairLevel[] = [];
  let lastErr: InstanceType<typeof ModelToolArgsInvalidError> = new ModelToolArgsInvalidError({
    message: 'no attempt',
  });
  const r1 = tryDirectParse(raw);
  attempts.push('direct');
  if (r1.ok) return { raw, attempts, finalError: lastErr };
  if (!r1.ok) lastErr = r1.error;
  const r2 = tryFencedParse(raw);
  attempts.push('fenced');
  if (r2.ok) return { raw, attempts, finalError: lastErr };
  if (!r2.ok) lastErr = r2.error;
  const r3 = tryTruncatedRepair(raw);
  attempts.push('truncated');
  if (r3.ok) return { raw, attempts, finalError: lastErr };
  if (!r3.ok) lastErr = r3.error;
  return { raw, attempts, finalError: lastErr };
}
