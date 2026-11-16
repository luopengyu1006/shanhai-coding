// §remote-v1 — 飞书远程控制层的契约与端口。
//
//   §3.2 DI：本包不直接依赖 electron / 具体 Feishu SDK：
//     - FeishuApiPort / FeishuTransportPort：由 feishu-client.ts（SDK 适配）或测试假实现提供
//     - RemoteRuntimePort：由 runtime-adapter.ts（desktop / daemon 共用）或测试假实现提供
//   §0.4 显式失败：端口方法抛错由 RemoteService 统一吞掉并回卡片提示（§0.1 hard rule 10）。

import type {
  AgentEvent,
  HumanInputQuestion,
  PermissionDetail,
  SessionId,
} from '@shanhai/contracts';

// ── 配置（与 packages/config 的 RemoteFeishuConfig 同形；这里独立声明避免循环依赖） ──

export interface RemoteProjectConfig {
  alias: string;
  label: string;
  workspaceRoot: string;
}

export interface RemoteFeishuSettings {
  enabled: boolean;
  appId: string;
  /** 已解密后的 app_secret（由装配层从 SecretStore 取出）。 */
  appSecret: string;
  allowedOpenIds: string[];
  projects: RemoteProjectConfig[];
  defaultProject: string | null;
  askUserTimeoutMs: number;
  permissionTimeoutMs: number;
  progressUpdateMs: number;
  allowSessionScope: boolean;
  groupMode: 'topic' | 'off';
  historyExportFormat: 'markdown';
  /** 桌面端新建会话时自动同步话题的飞书群 chat_id；null = 不同步。 */
  sessionSyncChatId: string | null;
  /** 进度卡是否附带流式文本预览（summary = 展示最近一段生成内容）。 */
  streamMode: 'off' | 'summary';
  /** 审批卡是否允许「本项目允许 / 全局允许」。 */
  allowBroadScope: boolean;
  /** run 结果里的图片 / 视频是否作为飞书媒体消息下发（默认 true）。 */
  deliverMedia: boolean;
}

// ── 飞书入站事件（与 SDK 解耦的最小形状） ──

export type FeishuChatType = 'p2p' | 'group';

export interface FeishuUser {
  openId: string;
  name?: string;
}

/** 入站附件（图片 / 文件 / 语音 / 视频）。语音暂不转写，仅提示。 */
export interface FeishuAttachment {
  kind: 'image' | 'file' | 'audio' | 'video';
  key: string;
  name?: string;
}

export interface FeishuInboundMessage {
  /** 幂等键（消息用 message_id；动作不参与去重）。 */
  eventId: string;
  messageId: string;
  chatId: string;
  chatType: FeishuChatType;
  /** 单聊 = chat_id；话题群 = thread_id/root_id；普通群 = chat_id。 */
  threadKey: string;
  text: string;
  sender: FeishuUser;
  createdAt: string;
  attachments?: FeishuAttachment[];
}

export interface FeishuInboundAction {
  eventId: string;
  /** 卡片消息 id（用于原地更新）。 */
  messageId: string;
  chatId: string;
  chatType: FeishuChatType;
  threadKey: string;
  sender: FeishuUser;
  value: Record<string, unknown>;
  formValue: Record<string, string>;
}

export type FeishuCard = Record<string, unknown>;

export interface FeishuToast {
  type: 'info' | 'success' | 'error' | 'warning';
  content: string;
}

/** 卡片回调响应：toast + 可选原地更新卡片。 */
export interface FeishuActionResponse {
  toast?: FeishuToast;
  card?: { type: 'raw'; data: FeishuCard };
}

export interface FeishuApiPort {
  sendCard(input: {
    chatId: string;
    card: FeishuCard;
    replyTo?: string;
    threadKey?: string;
    /** true = 以话题根消息发送（话题群内自动建话题）。 */
    asThread?: boolean;
  }): Promise<{ messageId: string; threadId?: string }>;
  sendText(input: {
    chatId: string;
    text: string;
    replyTo?: string;
    threadKey?: string;
    asThread?: boolean;
  }): Promise<{ messageId: string }>;
  updateCard(input: { messageId: string; card: FeishuCard }): Promise<void>;
  uploadFile(input: {
    chatId: string;
    fileName: string;
    content: string | Uint8Array;
    replyTo?: string;
    threadKey?: string;
  }): Promise<{ messageId: string }>;
  /**
   * 发图片消息（msg_type: image）。
   *   可选能力：未实现时上层自动降级为 uploadFile（消息类型 file）。
   */
  sendImage?(input: {
    chatId: string;
    fileName: string;
    content: Uint8Array;
    replyTo?: string;
    threadKey?: string;
  }): Promise<{ messageId: string }>;
  /**
   * 发视频消息（msg_type: media）。
   *   可选能力：未实现 / 失败时上层自动降级为 uploadFile。
   */
  sendMedia?(input: {
    chatId: string;
    fileName: string;
    content: Uint8Array;
    durationMs?: number;
    cover?: Uint8Array;
    replyTo?: string;
    threadKey?: string;
  }): Promise<{ messageId: string }>;
  /** 下载入站消息里的资源（图片 / 文件 / 语音 / 视频）到本地路径。 */
  downloadResource?(input: {
    messageId: string;
    fileKey: string;
    kind: 'image' | 'file' | 'audio' | 'video';
    targetPath: string;
  }): Promise<void>;
}

export interface FeishuTransportHandlers {
  onMessage(message: FeishuInboundMessage): Promise<void> | void;
  onCardAction(action: FeishuInboundAction): Promise<FeishuActionResponse> | FeishuActionResponse;
}

export interface FeishuTransportPort {
  start(handlers: FeishuTransportHandlers): Promise<void>;
  stop(): Promise<void>;
  status(): { connected: boolean; lastError: string | null };
}

// ── 运行时端口（desktop / daemon 共用） ──

export interface RemoteSessionInfo {
  id: string;
  title: string;
  status: string;
  workspaceRoot: string;
  updatedAt: string;
  activeRunId: string | null;
}

export interface RemoteAskPending {
  requestId: string;
  sessionId: string;
  runId: string;
  questions: HumanInputQuestion[];
  createdAt: string;
  timeoutAt: string | null;
}

export interface RemotePermissionPending {
  requestId: string;
  sessionId: string | null;
  runId: string | null;
  /** 卡片展示用一句话摘要（工具名 + 关键参数）。 */
  summary: string;
  detail: PermissionDetail;
  createdAt: string;
}

export type RemotePermissionDecision =
  | 'allow'
  | 'deny'
  | 'allow_run'
  | 'allow_session'
  | 'allow_project'
  | 'allow_global';

/** 权限规则视图（对齐桌面「权限规则」面板的最小字段集）。 */
export interface RemotePermissionRuleView {
  id: string;
  scope: string;
  effect: string;
  toolName: string;
  note: string | null;
}

export interface RemoteMissionPending {
  taskId: string;
  workspace: string;
  kind: string;
  detail: string;
  createdAt: string;
}

export interface RemoteSendResult {
  runId: string | null;
  queued: boolean;
  steered: boolean;
}

export interface RemoteEventRecord {
  seq: number;
  type: string;
  at: string;
  payload: unknown;
}

export interface RemoteRuntimePort {
  createSession(input: { workspaceRoot: string; title: string }): { sessionId: string };
  sessionExists(sessionId: string): boolean;
  sessionTitle(sessionId: string): string;
  workspaceOf(sessionId: string): string | null;
  send(sessionId: string, text: string, mode: 'auto' | 'steer'): Promise<RemoteSendResult>;
  interrupt(sessionId: string): Promise<boolean>;
  activeRunId(sessionId: string): string | null;
  subscribeSession(sessionId: string, listener: (event: AgentEvent) => void): () => void;
  listSessions(limit: number): RemoteSessionInfo[];
  loadEvents(sessionId: string, limit: number): RemoteEventRecord[];
  listAskPending(sessionId?: string): RemoteAskPending[];
  answerAsk(input: {
    sessionId: string;
    requestId: string;
    answers: Record<string, string>;
  }): Promise<boolean>;
  cancelAsk(input: { requestId: string; reason?: string }): Promise<boolean>;
  listPermissionPending(): RemotePermissionPending[];
  decidePermission(input: {
    requestId: string;
    decision: RemotePermissionDecision;
    /** 拒绝原因（可选；桌面端同样会写入审计）。 */
    reason?: string;
  }): boolean;
  /** 权限规则（对齐桌面「权限规则」面板）；运行环境不支持时缺省。 */
  listPermissionRules?(): RemotePermissionRuleView[];
  addPermissionRule?(input: {
    scope: 'session' | 'project' | 'global';
    effect: 'allow' | 'deny';
    toolName: string;
    sessionId: string | null;
    workspaceRoot: string | null;
  }): Promise<boolean> | boolean;
  removePermissionRule?(id: string): Promise<boolean> | boolean;
}

/** 任务书（mission）待批准事项。桌面装配层实现；CLI daemon 可不注入。 */
export interface RemoteMissionPort {
  listPending(): Promise<RemoteMissionPending[]>;
  approve(taskId: string): Promise<{ ok: boolean; message: string }>;
}

export type RemoteLogger = (message: string, detail?: unknown) => void;

export interface RemoteServiceStatus {
  running: boolean;
  connected: boolean;
  lastError: string | null;
  allowedUsers: number;
  projects: number;
  boundSessions: number;
  pending: number;
}

// 便于上层（desktop）构造订阅回调时复用品牌类型
export type RemoteSessionId = SessionId;
