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
