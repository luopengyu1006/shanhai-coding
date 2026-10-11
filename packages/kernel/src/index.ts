export const VERSION = '0.0.0';

export * from './compactor/l1-compactor.ts';
export * from './context/context-budget.ts';
export * from './cost/global-cost-cap.ts';
export * from './memory/index.ts';
export * from './orchestrator/orchestrator.ts';
export * from './orchestrator/reflect-coordinator.ts';
export * from './prompt/project-knowledge-loader.ts';
export * from './prompt/prompt-builder.ts';
// F-2 / ADR-0026：从 desktop 重构 bootstrapRuntime 到 kernel（headless runtime 装配），
//   CLI `shanhai run` 真接 Orchestrator + Provider 的实现基础。Desktop 改为薄壳重新导出。
export * from './runtime/bootstrap-runtime.ts';
// M5-10：TaskQueue + croner 调度（§10.6 / §19）
export * from './task/index.ts';
export * from './tools/recovery-service.ts';
export * from './tools/snapshot-timing.ts';
export * from './tools/tool-pipeline.ts';
export * from './tools/tool-registry.ts';
