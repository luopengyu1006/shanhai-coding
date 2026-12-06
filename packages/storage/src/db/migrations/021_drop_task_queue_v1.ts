// §10.6 v1 下线（2026-12-06）：DROP 旧 TaskQueue 两张表
//
//   v2（scheduled_task / scheduled_task_run，migration 020）已完整覆盖 v1 能力；
//   v1 的 UI / CLI / IPC 入口先期已全部不可达（桌面回调 noop、CLI 骨架返空、
//   生产无 task.list 事件推送），删除前 dev 库与打包库实测均为 0 行。
//
//   DROP 顺序：先子表 task_run（FK 引用 task_schedule）再父表，
//   不触发 CASCADE 检查，无需 foreignKeysOff。

export const MIGRATION_021_DROP_TASK_QUEUE_V1_SQL = `
DROP INDEX IF EXISTS idx_taskrun_task;
DROP TABLE IF EXISTS task_run;
DROP TABLE IF EXISTS task_schedule;
`;
