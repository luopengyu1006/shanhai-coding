// F-2 / ADR-0026：bootstrapRuntime 已迁到 `@shanhai/kernel/src/runtime/bootstrap-runtime.ts`。
//   Desktop 改为薄壳重新导出以保持既有 import 路径（`./runtime-bootstrap.ts`）可用；
//   实际装配逻辑（SQLite / SnapshotSelector / MemoryService / Orchestrator / Guard / retrieval / tools）
//   全部从 kernel 进。
// 历史：runtime-bootstrap.ts 2026-09-24 之前一直在 desktop；CLI headless 路径需要它但不能依赖 desktop
//   （desktop 装 electron），故迁到 kernel（§3.2 已扩 `retrieval` 一格）。desktop 此后只剩薄壳
//   负责 Electron 进程生命周期、window/IPC、utilityProcess 切换（M1-19/M1-21 后续卡）。

export {
  adapterToKernelSnapshotPort,
  bootstrapRuntime,
  heartbeat,
  type RuntimeBootstrapOptions,
  type RuntimeHandle,
  type RuntimeState,
} from '@shanhai/kernel';
