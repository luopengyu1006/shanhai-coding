import { v7 as uuidv7 } from 'uuid';
// §human-input：brand 类型声明在 types/human-input.ts（单一来源），这里只提供
//   cast helper 跟其他 asXxx 对齐。与 ids.ts 的纯 brand 不同 —— brand 是 string 类型，
//   duck-type 模式 cast 即可。
import type { HumanInputRequestId } from './../types/human-input.ts';
import type {
  ArtifactId,
  CheckpointId,
  EventId,
  IsoTimestamp,
  MemoryId,
  MessageId,
  PluginId,
  ProfileId,
  ProjectKeyId,
  ProviderId,
  RunId,
  SessionId,
  TokenCount,
  ToolCallId,
} from './../types/ids.ts';

export function newUuidV7(): string {
  return uuidv7();
}

export function asSessionId(value: string): SessionId {
  return value as SessionId;
}
export function asMessageId(value: string): MessageId {
  return value as MessageId;
}
export function asEventId(value: string): EventId {
  return value as EventId;
}
export function asToolCallId(value: string): ToolCallId {
  return value as ToolCallId;
}
export function asArtifactId(value: string): ArtifactId {
  return value as ArtifactId;
}
export function asCheckpointId(value: string): CheckpointId {
  return value as CheckpointId;
}
export function asMemoryId(value: string): MemoryId {
  return value as MemoryId;
}
export function asRunId(value: string): RunId {
  return value as RunId;
}
export function asProviderId(value: string): ProviderId {
  return value as ProviderId;
}
export function asProfileId(value: string): ProfileId {
  return value as ProfileId;
}
export function asPluginId(value: string): PluginId {
  return value as PluginId;
}
export function asProjectKeyId(value: string): ProjectKeyId {
  return value as ProjectKeyId;
}
// §19 M5+ / v1.92+ Models-rescue：branded type helpers（与 asProviderId 同型）
export function asTokenCount(value: number): TokenCount {
  return value as TokenCount;
}
export function asIsoTimestamp(value: string): IsoTimestamp {
  return value as IsoTimestamp;
}
// §human-input：bridge 生成 requestId 时的 brand cast helper（与其它 asXxx 同型）。
export function asHumanInputRequestId(value: string): HumanInputRequestId {
  return value as HumanInputRequestId;
}

export function newSessionId(): SessionId {
  return asSessionId(newUuidV7());
}
export function newMessageId(): MessageId {
  return asMessageId(newUuidV7());
}
export function newEventId(): EventId {
  return asEventId(newUuidV7());
}
export function newToolCallId(): ToolCallId {
  return asToolCallId(newUuidV7());
}
export function newArtifactId(): ArtifactId {
  return asArtifactId(newUuidV7());
}
export function newCheckpointId(): CheckpointId {
  return asCheckpointId(newUuidV7());
}
export function newMemoryId(): MemoryId {
  return asMemoryId(newUuidV7());
}
export function newRunId(): RunId {
  return asRunId(newUuidV7());
}
