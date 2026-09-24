import type { AgentEvent } from './agent-event.ts';
import type { IsoTimestamp, ProfileId, RunId, SessionId } from './ids.ts';
import type { UserQuestion } from './permission.ts';

export type IpcRequestId = string & { readonly __brand: 'IpcRequestId' };

export type IpcChannel =
  | 'shanhai.session.list'
  | 'shanhai.session.create'
  | 'shanhai.session.open'
  | 'shanhai.session.send'
  | 'shanhai.session.interrupt'
  | 'shanhai.permission.decide'
  | 'shanhai.question.answer'
  | 'shanhai.config.get'
  | 'shanhai.config.set'
  | 'shanhai.memory.list'
  | 'shanhai.memory.update'
  | 'shanhai.artifact.read'
  | 'shanhai.tool.invoke';

export interface IpcRequestEnvelope<TParams = unknown> {
  channel: IpcChannel;
  requestId: IpcRequestId;
  params: TParams;
  at: IsoTimestamp;
}

export interface IpcResponseEnvelope<TResult = unknown, TError = unknown> {
  channel: IpcChannel;
  requestId: IpcRequestId;
  ok: boolean;
  result?: TResult;
  error?: { code: string; userMessage: string; retryable: boolean; details?: TError };
  at: IsoTimestamp;
}

export interface IpcEventEnvelope<_TPayload = unknown> {
  channel: 'shanhai.event';
  sessionId: SessionId;
  event: AgentEvent;
  at: IsoTimestamp;
}

export interface SessionCreateParams {
  workspaceRoot: string;
  title?: string;
  profileId: ProfileId;
}

export interface SessionSendParams {
  sessionId: SessionId;
  text: string;
  attachments?: Array<{ kind: 'image' | 'audio' | 'file'; mimeType: string; data: string }>;
}

export interface PermissionDecideParams {
  requestId: string;
  decision: 'allow' | 'deny' | 'allow_session' | 'allow_project' | 'allow_global';
  reason?: string;
}

export interface QuestionAnswerParams {
  requestId: string;
  answers: Record<string, string>;
}

export interface ConfigSetParams {
  path: string;
  value: unknown;
}

export interface MemoryUpdateParams {
  memoryId: string;
  patch: {
    content?: string;
    status?: 'active' | 'pinned' | 'archived' | 'rejected';
    tags?: string[];
  };
}

export interface ArtifactReadParams {
  artifactId: string;
  offset?: number;
  limit?: number;
}

export interface ToolInvokeParams {
  sessionId: SessionId;
  toolName: string;
  args: unknown;
}

export interface SessionSendResult {
  runId: RunId;
  messageId: string;
}

export interface QuestionAskedResult {
  questions: UserQuestion[];
}

export interface WhitelistedChannel {
  name: IpcChannel;
  params?: string;
  result?: string;
}

export const IPC_WHITELIST: readonly IpcChannel[] = [
  'shanhai.session.list',
  'shanhai.session.create',
  'shanhai.session.open',
  'shanhai.session.send',
  'shanhai.session.interrupt',
  'shanhai.permission.decide',
  'shanhai.question.answer',
  'shanhai.config.get',
  'shanhai.config.set',
  'shanhai.memory.list',
  'shanhai.memory.update',
  'shanhai.artifact.read',
  'shanhai.tool.invoke',
];
