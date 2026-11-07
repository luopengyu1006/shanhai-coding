// SPEC §11.4 续 — 工作区绑定与敏感操作契约
//
// 设计目标：
//   1) 「选择一个目录」后得到一个不可变的 WorkspaceBinding，后续所有路径判定
//      都以 binding.root 为唯一基准，避免各工具各自 resolve 导致边界漂移。
//   2) 敏感操作（执行工作区外脚本 / 提权 / 破坏性命令等）必须产出结构化
//      SensitiveFinding，供上层强制转人工审核，且不可被 YOLO / allow 规则绕过。

import type { IsoTimestamp } from './ids.ts';

/** 目录绑定的来源：用户显式选择 vs 进程 cwd 兜底 */
export type WorkspaceBindingSource = 'user_selected' | 'process_cwd';

export interface WorkspaceBinding {
  /** 规范化后的绝对根目录（Windows 下已 realpath + 小写） */
  root: string;
  /** 额外允许的根目录（如只读依赖仓库） */
  additionalRoots: string[];
  source: WorkspaceBindingSource;
  boundAt: IsoTimestamp;
}

export type SensitivityKind =
  | 'outside_workspace'
  | 'external_script'
  | 'inline_interpreter'
  | 'privilege_escalation'
  | 'destructive_command'
  | 'secret_access'
  | 'remote_code_pipe';

/**
 * elevated：可弱提醒 / 可按类别记住（如工作区内常规写入、越界只读）
 * critical：必须 modal 打断。Guard 再按 kind 细分两类：
 *   - 行为危险（提权 / 破坏性 / 凭据 / 远程代码）：不可记忆，每次人工确认；
 *   - 边界越界（outside_workspace / external_script）：可记忆，但授权绑定越界根目录。
 */
export type SensitivitySeverity = 'elevated' | 'critical';

export interface SensitiveFinding {
  kind: SensitivityKind;
  severity: SensitivitySeverity;
  /** 面向人的短描述 */
  detail: string;
  /** 触发判定的具体对象（路径 / 命令片段） */
  subject?: string;
}
