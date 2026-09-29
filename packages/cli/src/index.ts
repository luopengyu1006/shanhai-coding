// SPEC §0.1 / §17.1 — shanhai CLI 入口（包导出层）
export type {
  CommandSpec,
  GlobalOptions,
  OutputFormat,
  ParsedCommand,
} from './program.ts';
export {
  EXIT,
  type ExitCode,
  findCommand,
  isExitCode,
  normalizeFormat,
  parse,
  run,
} from './program.ts';
// 真实入口是 main.ts（带 #!/usr/bin/env node shebang）；index.ts 暴露
// 可复用的 program / parse / types 给后续单测与跨包复用。
export * from './version.ts';
