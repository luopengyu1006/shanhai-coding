/**
 * §34.4.2 Phase 4 P0 L5.2 — workspaceRoot → ProjectKeyId
 *
 *   跨平台归一化 → sha256 前 16 hex。归一化规则见 normalizeWorkspaceRoot。
 *
 * 为什么放在 contracts/utils 子路径：
 *   desktop 的 IPC 层需要派生 projectKey，但不该为此 import 整个 kernel
 *   （kernel barrel 会拉起 bootstrap-runtime → storage → 原生 sqlite 模块）。
 *   kernel/session/project-key.ts 复用本实现，保持单一算法来源。
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { ProjectKeyId } from '../types/ids.ts';

/** hash 截断长度（hex chars）。16 = 64-bit 熵。 */
const PROJECT_KEY_HASH_HEX_LEN = 16;

/**
 * 跨平台归一化 workspaceRoot：
 *   - path.resolve → 绝对路径
 *   - `\` → `/`
 *   - Windows：全小写（FS 大小写不敏感）
 *   - POSIX：保留大小写
 *   - 去掉末尾 `/`
 */
export function normalizeWorkspaceRoot(workspaceRoot: string): string {
  const absolute = path.resolve(workspaceRoot);
  const unified = absolute.replace(/\\/g, '/');
  const trimmed = unified.length > 1 && unified.endsWith('/') ? unified.slice(0, -1) : unified;
  if (process.platform === 'win32') {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

/** 同一物理目录（跨进程 / 同 OS）→ 同一 projectKey */
export function deriveProjectKeyId(workspaceRoot: string): ProjectKeyId {
  const normalized = normalizeWorkspaceRoot(workspaceRoot);
  const hex = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return hex.slice(0, PROJECT_KEY_HASH_HEX_LEN) as ProjectKeyId;
}
