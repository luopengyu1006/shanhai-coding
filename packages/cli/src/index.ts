// SPEC §0.1 / §17.1 — shanhai CLI 入口（包导出层）

// §3.2 layering 旁路：把 profile + env 合并层（loadConfig / mergeEnvOverrides /
//   resolveEffectiveProfile + ProfileConfig 类型）暴露给 desktop，让 desktop 与 CLI
//   共用同一份 ~/.shanhai/config.json + OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL
//   env override。desktop 自身不重写 env 解析（避免双实现 drift）。
export {
  loadConfig,
  mergeEnvOverrides,
  type ProfileConfig,
  resolveEffectiveProfile,
  type ShanhaiConfig,
} from './config.ts';
// Mission（规格驱动开发）：desktop 主进程复用同一套执行器 / 状态机 / 配置，
//   避免 CLI 与 GUI 双实现 drift。
export {
  displayPath,
  type LoadedMissionPlan,
  loadMissionPlan,
  type MissionDocsInput,
  type MissionPlanCommandInput,
  MissionPlanError,
  type MissionPlanReport,
  parseLockedSectionIds,
  runMissionPlan,
} from './mission.ts';
export {
  type BatchTaskResult,
  type MissionBatchExecution,
  type MissionBatchInput,
  type MissionBatchReport,
  runMissionBatch,
} from './mission-batch.ts';
export {
  DEFAULT_MISSION_CONFIG,
  loadMissionConfig,
  type MissionConfig,
  MissionConfigError,
  type MissionGuardConfig,
  type MissionModels,
  missionConfigPath,
} from './mission-config.ts';
export {
  createMissionEventSink,
  emitMissionEvent,
  formatMissionEvent,
  type MissionEvent,
  type MissionEventListener,
  type MissionEventMode,
} from './mission-events.ts';
export {
  type MissionReportExecution,
  type MissionReportInput,
  runMissionReport,
} from './mission-report.ts';
export type {
  AgentRunner,
  AgentRunRequest,
  AgentRunResult,
  MissionFinal,
  MissionRunAttempt,
  MissionRunExecution,
  MissionRunInput,
  MissionRunReport,
  MissionStatusReport,
  PhaseGateReport,
} from './mission-run.ts';
export {
  approveMissionTask,
  MissionRunError,
  readMissionStatus,
  runMissionTask,
} from './mission-run.ts';
export {
  type MissionBudget,
  type MissionState,
  type MissionStatus,
  type MissionUsage,
  newMissionState,
  readMissionState,
  stateFilePath,
  summarizeState,
  writeMissionState,
} from './mission-state.ts';
export type {
  CommandSpec,
  GlobalOptions,
  OutputFormat,
  ParsedCommand,
} from './program.ts';
export {
  clearCurrentInFlightAbort,
  clearInterruptRequested,
  EXIT,
  type ExitCode,
  findCommand,
  getCurrentInFlightAbort,
  isExitCode,
  normalizeFormat,
  parse,
  run,
  setInterruptRequested,
  wasInterruptRequested,
} from './program.ts';
// 真实入口是 main.ts（带 #!/usr/bin/env node shebang）；index.ts 暴露
// 可复用的 program / parse / types 给后续单测与跨包复用。
export * from './version.ts';
