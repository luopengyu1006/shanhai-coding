// W1 mission 层：规格驱动的任务书数据模型
//   定位：把 AgentHub 类文档（唯一真相源 + 裁决 + 变更流水）编译成机器可读 backlog。
//   约束：本模块只做纯解析与哈希，不读数据库、不启动 run、不写工作区文件。

export const MISSION_SCHEMA_VERSION = '1' as const;
export type MissionSchemaVersion = typeof MISSION_SCHEMA_VERSION;

/** DoD 级别（对应 AgentHub.md §16.3 分级严格度） */
export type DodLevel = 'S' | 'M' | 'L';

/** 任务状态：由 CHANGELOG 流水推导（W1 只区分已交付/未交付） */
export type MissionTaskStatus = 'done' | 'pending';

/** CHANGELOG 中该任务的验收留痕 */
export interface TaskEvidence {
  date: string;
  acceptance: string;
  result: string;
  note: string;
}

export interface SpecTask {
  id: string;
  /** 阶段字母 A–G */
  phase: string;
  phaseTitle: string;
  /** 依赖的任务 id（已去重，保持文档顺序） */
  deps: string[];
  /** 交付列的原始文本（未拆解） */
  deliverablesRaw: string;
  deliverables: string[];
  /** 验收列的原始文本 */
  acceptanceRaw: string;
  /** 从验收列反引号中提取的可执行命令 */
  acceptanceCommands: string[];
  dodLevel: DodLevel;
  status: MissionTaskStatus;
  evidence?: TaskEvidence;
  /** 任务行在规格文件中的 1-based 行号 */
  specLine: number;
}

export interface MissionPhase {
  id: string;
  title: string;
  tasks: string[];
}

/** §17 端到端验收场景 */
export interface SpecScenario {
  id: number;
  title: string;
}

/** DECISIONS §3 中待确认的裁决问题 */
export interface OpenQuestion {
  id: string;
  question: string;
  blockingTasks: string[];
}

export interface MissionStats {
  total: number;
  done: number;
  pending: number;
  byPhase: Record<string, number>;
}

export interface MissionBacklog {
  schemaVersion: MissionSchemaVersion;
  generatedAt: string;
  spec: { file: string; version: string; hash: string };
  decisions: { file: string; hash: string } | null;
  changelog: { file: string; hash: string } | null;
  phases: MissionPhase[];
  tasks: SpecTask[];
  scenarios: SpecScenario[];
  openQuestions: OpenQuestion[];
  stats: MissionStats;
}

export interface LockedSection {
  /** 小节号，如 "3" / "16.3" */
  id: string;
  title: string;
  hash: string;
}

/**
 * 契约锁：用于检测「规格/验收被静默改动」。
 *   - spec.sections：锁定小节的全文哈希
 *   - tasks：每个任务的 deps + 交付 + 验收 哈希
 */
export interface MissionSpecLock {
  schemaVersion: MissionSchemaVersion;
  spec: {
    file: string;
    version: string;
    hash: string;
    sections: LockedSection[];
  };
  decisions: { file: string; hash: string } | null;
  changelog: { file: string; hash: string } | null;
  tasks: Record<string, string>;
}

export type PlanIssueLevel = 'error' | 'warn';

export interface PlanIssue {
  level: PlanIssueLevel;
  code: string;
  message: string;
  taskId?: string;
}

export interface MissionPlan {
  ok: boolean;
  issues: PlanIssue[];
  backlog: MissionBacklog;
  lock: MissionSpecLock;
}

export interface SpecLockDrift {
  hasDrift: boolean;
  specHashChanged: boolean;
  sectionChanges: {
    changed: string[];
    added: string[];
    removed: string[];
  };
  taskChanges: {
    changed: string[];
    added: string[];
    removed: string[];
  };
}

export interface CompileMissionInput {
  specText: string;
  specFile: string;
  decisionsText?: string;
  decisionsFile?: string;
  changelogText?: string;
  changelogFile?: string;
  /** 需要锁定的规格小节号；缺省为 3–8（AgentHub 的冻结项） */
  lockedSectionIds?: string[];
  /** 注入时间源，便于测试确定性 */
  now?: Date;
}
