/**
 * §34.4.2 Phase 4 P0 L5.2 — projectKey 来源
 *
 *   workspaceRoot → 跨平台归一化 → sha256 前 16 hex → ProjectKeyId
 *
 * 设计要点：
 *   1) 同一物理目录在 Windows / POSIX / WSL / 容器内 mount 形式不同，
 *      必须归一化才能得到稳定 hash（v1.61 SkillClassifier 等下游消费者
 *      期望 projectKey 是稳定 ID 而不是任意字符串）。
 *   2) path.resolve 消除 `..` / `.` 与相对段，奠定归一化基底。
 *   3) 分隔符统一为 `/`（Windows 默认 `\` 会让 "D:\\a\\b" 与 "D:/a/b"
 *      哈希不一致，违反「同一目录 → 同一 hash」不变量）。
 *   4) Windows 文件系统大小写不敏感 → 全部小写（避免用户写
 *      "C:\\Foo" 与 "c:\\foo" 拿到不同 projectKey）。
 *   5) POSIX 区分大小写 → 保留原大小写（避免把不同目录合并）。
 *   6) 16 hex ≈ 64-bit 熵：碰撞概率 ~10⁻¹⁹ / 1M 项目，远低于 SPEC §0.1
 *      实证门槛；同 hash 不同 workspace 的工程事故可忽略。
 *
 * §0.1 hard rule 9：不实现 workspace 改名检测、不监听 FS 事件、不做
 *   「workspace 嵌套 dedup」（那是 §34.4.2 L5.4 / M5-08 续卡的活）。
 *
 * §0.4 显式失败：输入空字符串 / 非字符串由 TS 类型层拦下；运行时
 *   不抛错（path.resolve 对空串返回 cwd，是合理兜底）。
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { ProjectKeyId } from '@shanhai/contracts';

/** §34.4.2 L5.2 — hash 截断长度（hex chars）。16 = 64-bit 熵。 */
const PROJECT_KEY_HASH_HEX_LEN = 16;

/**
 * 跨平台归一化 workspaceRoot 路径字符串，供 hash 输入。
 *   - path.resolve → 绝对路径
 *   - `\\` → `/`
 *   - Windows：全小写（FS 大小写不敏感）
 *   - POSIX：保留大小写（FS 大小写敏感）
 *   - 去掉末尾 `/`（避免 "D:\\foo\\" 与 "D:\\foo" 哈希不一致）
 *
 * 暴露为独立函数便于单测断言；不依赖 process.platform 副作用。
 */
export function normalizeWorkspaceRoot(workspaceRoot: string): string {
  const absolute = path.resolve(workspaceRoot);
  const unified = absolute.replace(/\\/g, '/');
  // 末尾分隔符（NTFS 目录约定）剥掉，避免 hash 漂移
  const trimmed = unified.length > 1 && unified.endsWith('/') ? unified.slice(0, -1) : unified;
  if (process.platform === 'win32') {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

/**
 * §34.4.2 L5.2 — workspaceRoot → ProjectKeyId。
 *
 * 跨进程 / 跨 OS 同目录 → 同 hash（前提是同一用户在同 FS）；跨平台
 * 真一致性需 FS 抽象层（§34.4.2 Phase 5+，本卡不实现）。
 */
export function deriveProjectKeyId(workspaceRoot: string): ProjectKeyId {
  const normalized = normalizeWorkspaceRoot(workspaceRoot);
  const hex = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return hex.slice(0, PROJECT_KEY_HASH_HEX_LEN) as ProjectKeyId;
}
