import { z } from 'zod';

export const IsoTimestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/);

export const SessionIdSchema = z.string().min(1).max(64);
export const MessageIdSchema = z.string().min(1).max(64);
export const EventIdSchema = z.string().min(1).max(64);
export const ToolCallIdSchema = z.string().min(1).max(64);
export const ArtifactIdSchema = z.string().min(1).max(64);
export const CheckpointIdSchema = z.string().min(1).max(64);
export const MemoryIdSchema = z.string().min(1).max(64);
export const RunIdSchema = z.string().min(1).max(64);
export const ProviderIdSchema = z.string().min(1).max(64);
export const ProfileIdSchema = z.string().min(1).max(64);
export const PluginIdSchema = z.string().min(1).max(64);
export const IpcRequestIdSchema = z.string().min(1).max(64);
