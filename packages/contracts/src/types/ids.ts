export type SessionId = string & { readonly __brand: 'SessionId' };
export type MessageId = string & { readonly __brand: 'MessageId' };
export type EventId = string & { readonly __brand: 'EventId' };
export type ToolCallId = string & { readonly __brand: 'ToolCallId' };
export type ArtifactId = string & { readonly __brand: 'ArtifactId' };
export type CheckpointId = string & { readonly __brand: 'CheckpointId' };
export type MemoryId = string & { readonly __brand: 'MemoryId' };
export type RunId = string & { readonly __brand: 'RunId' };
export type ProviderId = string & { readonly __brand: 'ProviderId' };
export type ProfileId = string & { readonly __brand: 'ProfileId' };
export type PluginId = string & { readonly __brand: 'PluginId' };
// §10.6 v2 定时任务（原 v1 TaskQueue 的品牌类型，v2 ScheduleService 继续使用）
export type TaskId = string & { readonly __brand: 'TaskId' };
export type TaskRunId = string & { readonly __brand: 'TaskRunId' };

/** ID 工厂：任意 string → TaskId（原 task.ts，§10.6 v2 唯一存活部分） */
export function asTaskId(raw: string): TaskId {
  return raw as TaskId;
}
export function asTaskRunId(raw: string): TaskRunId {
  return raw as TaskRunId;
}
// [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — projectKeyId brand；
//   workspaceRoot 哈希归一化后 16 字符 hex（sha256 前缀）
export type ProjectKeyId = string & { readonly __brand: 'ProjectKeyId' };

export type IsoTimestamp = string;
export type TokenCount = number;
export type Bytes = number;
export type Milliseconds = number;
export type Usd = number;
