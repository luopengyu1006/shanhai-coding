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

function isStringOpen(open: { quote: '"' | "'" | null }): boolean {
  return open.quote !== null;
}

function repairUnbalanced(input: string): string {
  let out = '';
  let i = 0;
  const stack: string[] = [];
  const stringOpen: { quote: '"' | "'" | null; escape: boolean } = { quote: null, escape: false };
  const len = input.length;

  while (i < len) {
    const ch = input[i] ?? '';
    if (stringOpen.quote) {
      if (stringOpen.escape) {
        stringOpen.escape = false;
      } else if (ch === '\\') {
        stringOpen.escape = true;
      } else if (ch === stringOpen.quote) {
        stringOpen.quote = null;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      stringOpen.quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      stack.push('}');
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '[') {
      stack.push(']');
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      const top = stack.pop();
      if (top !== ch) {
        if (top) {
          out += ch;
        } else {
          out += ch;
        }
      } else {
        out += ch;
      }
      i += 1;
      continue;
    }
    if (ch === ',' && isTrailingComma(input, i)) {
      // 尾逗号清理：JSON 不允许 `,}` / `,]` / 以逗号结尾，直接丢弃该逗号
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  while (stack.length > 0) {
    const closer = stack.pop();
    if (closer) out += closer;
  }
  if (isStringOpen(stringOpen)) {
    out += stringOpen.quote;
  }
  return out;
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
