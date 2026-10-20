/**
 * §34.4.2 Phase 4 P0 L5.2 — projectKey 来源
 *
 *   workspaceRoot → 跨平台归一化 → sha256 前 16 hex → ProjectKeyId
 *
 * 算法实现已下沉到 `@shanhai/contracts/utils/project-key`（desktop IPC 层
 * 需要派生 projectKey 但不能 import 整个 kernel barrel）；本文件保留原有
 * 导出路径，CLI / kernel 内部消费方无需改动。
 *
 * 设计要点（详见 contracts/utils/project-key.ts）：
 *   1) path.resolve 消除 `..` / `.` 与相对段
 *   2) 分隔符统一为 `/`（Windows 的 `\` 会让同一目录哈希不一致）
 *   3) Windows 全小写（FS 大小写不敏感）
 *   4) 16 hex ≈ 64-bit 熵
 */

export { deriveProjectKeyId, normalizeWorkspaceRoot } from '@shanhai/contracts/utils/project-key';
