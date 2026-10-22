// P4 — 触发式记忆（§7.5）
//
//   语义召回解决「相关」，触发器解决「必须想起来」：
//     * command          用户输入 / 命令前缀命中 → 注入对应操作规范
//     * error_signature  工具失败输出命中 → 注入踩坑记录
//     * file_glob        即将操作的文件命中 → 注入该文件/目录的约定
//
//   约束：只注入 1–3 条、≤200 tokens；确定性排序（utility → id），
//   保证同一输入渲染字节相同，便于缓存与测试。

import type { MemoryEntry, MemoryTrigger } from '@shanhai/contracts';
import { estimateCharsToTokens } from '@shanhai/providers';

// 触发器上限：防止一条坏数据把匹配/渲染拖垮
export const MAX_COMMAND_LENGTH = 100;
export const MAX_GLOB_LENGTH = 200;
export const MAX_ERROR_PATTERN_LENGTH = 200;
// errorText 只匹配前 8KB：长日志尾部对签名判定没有增量信息
export const MAX_ERROR_TEXT_LENGTH = 8 * 1024;

export type TriggerValidation = { ok: true } | { ok: false; reason: string };

/**
 * 写入 / 更新时的触发器校验。
 *   - command / file_glob：非空 + 长度上限
 *   - error_signature：正则可编译 + 无灾难性回溯风险
 */
export function validateMemoryTrigger(trigger: MemoryTrigger): TriggerValidation {
  if (trigger.type === 'command') {
    const cmd = trigger.command.trim();
    if (cmd.length === 0) return { ok: false, reason: 'command_empty' };
    if (cmd.length > MAX_COMMAND_LENGTH) return { ok: false, reason: 'command_too_long' };
    return { ok: true };
  }
  if (trigger.type === 'file_glob') {
    const glob = trigger.glob.trim();
    if (glob.length === 0) return { ok: false, reason: 'glob_empty' };
    if (glob.length > MAX_GLOB_LENGTH) return { ok: false, reason: 'glob_too_long' };
    return { ok: true };
  }
  if (!compileSafeErrorRegex(trigger.pattern)) return { ok: false, reason: 'unsafe_regex' };
  return { ok: true };
}

/**
 * 编译 error_signature 正则：长度受限 + 拒绝嵌套量词（ReDoS）。
 * 返回 null 表示这条触发器永不命中。
 */
export function compileSafeErrorRegex(pattern: string): RegExp | null {
  if (pattern.length === 0 || pattern.length > MAX_ERROR_PATTERN_LENGTH) return null;
  if (hasNestedQuantifier(pattern)) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

function hasNestedQuantifier(pattern: string): boolean {
  // (a+)+ / (a*)* / (a|b)+{2}：括号内含量词，括号本身又被量词修饰
  if (/\((?:\?:)?[^()]*[*+][^()]*\)\s*[*+{]/.test(pattern)) return true;
  // a+* / a** / a{2,}+：叠加量词
  if (/[*+]\s*[*+]|\{[0-9,]+\}\s*[*+]/.test(pattern)) return true;
  return false;
}

export interface TriggerContext {
  // 当前用户消息 / 即将执行的命令
  text?: string;
  // 最近一次工具失败输出（仅匹配 error_signature）
  errorText?: string;
  // 即将读写的文件路径（仅匹配 file_glob）
  filePath?: string;
}

export interface TriggerMatch {
  entry: MemoryEntry;
  reason: 'command' | 'error_signature' | 'file_glob';
}

export function matchMemoryTriggers(
  entries: readonly MemoryEntry[],
  ctx: TriggerContext,
): TriggerMatch[] {
  const out: TriggerMatch[] = [];
  const text = (ctx.text ?? '').toLowerCase();
  // 截断后再匹配：避免超长日志在错误正则上耗时
  const errorText = (ctx.errorText ?? '').slice(0, MAX_ERROR_TEXT_LENGTH);
  const filePath = (ctx.filePath ?? '').replace(/\\/g, '/');

  for (const entry of entries) {
    const trigger = entry.trigger;
    if (!trigger) continue;
    if (trigger.type === 'command') {
      const cmd = trigger.command.trim();
      if (commandMatches(text, cmd)) out.push({ entry, reason: 'command' });
      continue;
    }
    if (trigger.type === 'error_signature') {
      if (errorText.length === 0) continue;
      const regex = compileSafeErrorRegex(trigger.pattern);
      if (regex?.test(errorText)) out.push({ entry, reason: 'error_signature' });
      continue;
    }
    if (trigger.type === 'file_glob') {
      if (filePath.length === 0) continue;
      if (globToRegExp(trigger.glob).test(filePath)) out.push({ entry, reason: 'file_glob' });
    }
  }
  return out;
}

/**
 * command 匹配要求词边界：`npm` 不能命中 `pnpm`。
 * 只有首尾是 [\w-] 时才加边界断言（以标点结尾的命令如 `git commit -m` 不受影响）。
 */
function commandMatches(text: string, command: string): boolean {
  const cmd = command.trim().toLowerCase();
  if (cmd.length === 0) return false;
  const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const head = /^[\w-]/.test(cmd) ? '(?<![\\w-])' : '';
  const tail = /[\w-]$/.test(cmd) ? '(?![\\w-])' : '';
  try {
    return new RegExp(`${head}${escaped}${tail}`).test(text);
  } catch {
    return false;
  }
}

export function renderTriggerHints(
  matches: readonly TriggerMatch[],
  opts: { maxItems?: number; maxTokens?: number } = {},
): { block: string; entries: MemoryEntry[] } {
  const maxItems = opts.maxItems ?? 3;
  const maxTokens = opts.maxTokens ?? 200;
  const sorted = [...matches].sort((a, b) => {
    const ua = a.entry.utility ?? 0.5;
    const ub = b.entry.utility ?? 0.5;
    if (ua !== ub) return ub - ua;
    return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
  });

  const picked: Array<{ entry: MemoryEntry; line: string }> = [];
  let used = 0;
  for (const m of sorted) {
    if (picked.length >= maxItems) break;
    // 预算必须计入 detail（渲染时会输出 detail）
    const full = renderTriggerLine(m.entry);
    const cost = estimateCharsToTokens(full) + 6;
    if (used + cost > maxTokens) {
      // 第一条就超预算时截断，保证「必须想起来」的记忆至少能进一部分
      if (picked.length > 0) break;
      const line = truncateToTokens(full, Math.max(0, maxTokens - 6));
      if (line.length === 0) break;
      picked.push({ entry: m.entry, line });
      used = estimateCharsToTokens(line) + 6;
      continue;
    }
    picked.push({ entry: m.entry, line: full });
    used += cost;
  }
  if (picked.length === 0) return { block: '', entries: [] };

  const lines = picked.map((p) => p.line);
  return {
    block: `<memory_trigger>\n${lines.join('\n')}\n</memory_trigger>`,
    entries: picked.map((p) => p.entry),
  };
}

function renderTriggerLine(entry: MemoryEntry): string {
  const detail = entry.detail ? ` — ${escapeTriggerText(entry.detail)}` : '';
  return `- [${entry.kind}] ${escapeTriggerText(entry.content)}${detail}`;
}

function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) return '';
  if (estimateCharsToTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateCharsToTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  if (lo >= text.length) return text;
  return `${text.slice(0, Math.max(0, lo - 1))}…`;
}

// 最小 glob：* / ** / ?，大小写不敏感；其余字符转义
//   `**/` 匹配「零层或多层目录」：src/**/*.ts 同时命中 src/a.ts 与 src/x/a.ts
export function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').trim();
  let re = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const c = normalized.charAt(i);
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        i += 1;
        if (normalized[i + 1] === '/') {
          re += '(?:.*/)?';
          i += 1;
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, 'i');
}

function escapeTriggerText(text: string): string {
  return text
    .replace(/\r?\n/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
