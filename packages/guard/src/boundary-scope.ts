// 越界作用域与脚本固定：边界类授权的作用域计算。
//
//   1) boundaryRootsOf：一次调用涉及的所有越界根目录（不只是第一个）；
//      classKey 收录全部根，避免「授权 A 目录」被 B 目录的调用复用。
//   2) boundaryDigestOf：命令实际执行的脚本文件内容摘要。
//      摘要进入 classKey → 脚本被修改后旧授权自然失效（不需要额外的规则字段）。
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import { tokenize } from './command-analyzer.ts';
import type { ExecutionPlan } from './execution-plan.ts';
import { normalizePath } from './paths.ts';
import { SCRIPT_EXT } from './sensitive-operation.ts';
import type { WorkspaceBinder } from './workspace.ts';

/** 单个脚本的固定上限：超过则跳过（仍会由路径边界审核兜底） */
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
/** 一条命令涉及多个脚本时的总量上限 */
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

/**
 * 本次调用涉及的全部越界根目录（已归一化、排序、去重）。
 *   cwd / cd 本身就是目录；其它路径取其所在目录。
 */
export function boundaryRootsOf(plan: ExecutionPlan, binder: WorkspaceBinder): string[] {
  const roots = new Set<string>();
  for (const p of plan.paths) {
    if (binder.contains(p.absolute)) continue;
    const abs = normalizePath(p.absolute);
    roots.add(p.source === 'cwd' || p.source === 'cd' ? abs : normalizePath(dirname(abs)));
  }
  return [...roots].sort();
}

/**
 * 命令实际执行的脚本文件的内容摘要。
 *   脚本不存在 / 超限 / 无权限时不参与摘要；若一个都取不到则返回 null
 *   （此时 classKey 只按目录定界，脚本之后出现会让 classKey 变化并重新审核）。
 */
export function boundaryDigestOf(plan: ExecutionPlan): string | null {
  const files = scriptFilesOf(plan);
  if (files.length === 0) return null;
  const lines: string[] = [];
  let total = 0;
  for (const file of files) {
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) continue;
      const buf = readFileSync(file);
      total += buf.length;
      if (total > MAX_TOTAL_BYTES) break;
      lines.push(`${file}|${buf.length}|${sha256Hex(buf.toString('utf8'))}`);
    } catch {
      // 脚本尚未创建 / 无权限：留给后续调用重新判定
    }
  }
  return lines.length === 0 ? null : sha256Hex(lines.join('\n'));
}

/** 从每条命令段里取第一个脚本参数（跳过可执行体与选项） */
function scriptFilesOf(plan: ExecutionPlan): string[] {
  const files = new Set<string>();
  for (const command of plan.commands) {
    const words = tokenize(command.raw).filter((t) => t.kind === 'word');
    for (let i = 1; i < words.length; i += 1) {
      const raw = words[i]?.value;
      if (raw === undefined) continue;
      const word = stripQuotes(raw);
      if (word === '' || word.startsWith('-')) continue;
      if (!SCRIPT_EXT.test(word)) continue;
      const abs = isAbsolute(word) ? resolve(word) : resolve(command.cwd, word);
      files.add(normalizePath(abs));
      break;
    }
  }
  return [...files].sort();
}

function stripQuotes(s: string): string {
  const first = s[0];
  if ((first === '"' || first === "'") && s.endsWith(first)) return s.slice(1, -1);
  return s;
}
