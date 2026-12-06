export const VERSION = '0.0.0';

export * from './attachments/attachment-error.ts';
export * from './attachments/attachment-ingest.ts';
export * from './attachments/doc-extract.ts';
export * from './attachments/docx-extract.ts';
export * from './attachments/epub-extract.ts';
export * from './attachments/html-text.ts';
export * from './attachments/xlsx-extract.ts';
export * from './attachments/zip-archive.ts';
export * from './checkpoint/turn-checkpoint-service.ts';
export * from './compactor/l1-compactor.ts';
export * from './compactor/preserved-facts.ts';
export * from './context/context-budget.ts';
export * from './context/context-compactor.ts';
export * from './cost/global-cost-cap.ts';
export * from './memory/index.ts';
// W1 mission 层：规格任务书编译（spec → backlog + 契约锁）
//   与既有 run 路径完全解耦：只做纯解析/哈希，不启动 orchestrator、不写工作区。
export * from './mission/index.ts';
export * from './orchestrator/human-input-bridge.ts';
export * from './orchestrator/human-input-resume-store.ts';
export * from './orchestrator/orchestrator.ts';
export * from './orchestrator/reflect-coordinator.ts';
// §human-input §cross-restart-recovery：SQLite-backed bridge 实现（production 用）。
//   InMemory 版保留在 human-input-bridge.ts 给单测用；runtime 装配走 SQLite 版。
export * from './orchestrator/sqlite-human-input-bridge.ts';
export * from './prompt/project-knowledge-loader.ts';
export * from './prompt/prompt-builder.ts';
// F-2 / ADR-0026：从 desktop 重构 bootstrapRuntime 到 kernel（headless runtime 装配），
//   CLI `shanhai run` 真接 Orchestrator + Provider 的实现基础。Desktop 改为薄壳重新导出。
//
// §19 M5-08 / ADR-0042 Step 1：RuntimePool（多 session 并行）同放 kernel；
//   desktop / CLI 双方消费同一接口，Step 2 接入 utilityProcess 时接口不变。
export * from './runtime/bootstrap-runtime.ts';
// P2.5：AgentHub 控制面租约（只读）—— 避免手动任务与托管任务抢同一工作区
export * from './runtime/control-plane-lease.ts';
export * from './runtime/runtime-pool.ts';
// §Run-process — 「运行过程」折叠块的数据装配（摘要裁剪 + 按 run 拉明细）
export * from './services/run-process.ts';
// §branch — 会话分支（把「截至某个 run 结论」的上下文完整复刻到新会话）
export * from './services/session-branch.ts';
// §19 M5-09 / ADR-0046 — 会话历史管理（搜索 / 标签 / 归档 / 导出）
export * from './services/session-history.ts';
// [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — projectKey 来源
//   workspaceRoot 哈希归一化；导出供 CLI / desktop / storage / retrieval 消费
export * from './session/project-key.ts';
// §10.6 v2：多规则定时任务（原 v1 TaskQueue 已于 2026-12 下线）
export * from './task/index.ts';
export * from './tools/recovery-service.ts';
export * from './tools/snapshot-timing.ts';
export * from './tools/tool-pipeline.ts';
export * from './tools/tool-registry.ts';
