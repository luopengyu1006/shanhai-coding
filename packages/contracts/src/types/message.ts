import type { ResourceRef } from '../utils/resource.ts';
import type { AttachmentKind, AttachmentStatus } from './attachment.ts';
import type {
  ArtifactId,
  Bytes,
  IsoTimestamp,
  MessageId,
  RunId,
  TokenCount,
  ToolCallId,
} from './ids.ts';
import type { CompactionLevel, MemoryLayer } from './memory.ts';
import type { ModelRole } from './model.ts';
import type { ViewEnvelope } from './view.ts';

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export type ImageSource = 'user_upload' | 'screenshot' | 'clipboard' | 'browser_preview';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string; source: ImageSource }
  | { type: 'audio'; mimeType: string; data: string; transcript?: string }
  | {
      type: 'artifact_ref';
      artifactId: ArtifactId;
      summary: string;
      bytes: Bytes;
      preview: string;
    }
  /**
   * 用户附件元数据（正文不进消息文本）。
   * history 回放据此渲染附件胶囊；LLM 侧由 history 投影转成一行 manifest。
   */
  | {
      type: 'attachment_ref';
      attachmentId: string;
      name: string;
      mimeType: string;
      kind: AttachmentKind;
      bytes: Bytes;
      status: AttachmentStatus;
      artifactId?: ArtifactId;
      artifactAlias?: string;
      tokens?: TokenCount;
      sections?: number;
      media?: number;
    }
  | {
      type: 'resource_ref';
      /**
       * 用户可见文件 / 媒体的结构化引用。
       *   - 视觉信息由正文里的 resource 围栏块表达；本 part 只做「稳定标识」，
       *     便于压缩 / 导出 / 未来插件直接消费；
       *   - 不进 prompt（prompt-builder 序列化为空串）。
       */
      ref: ResourceRef;
    }
  | { type: 'tool_use'; id: ToolCallId; name: string; input: unknown }
  | {
      type: 'tool_result';
      toolCallId: ToolCallId;
      content: ToolResultContent;
      isError: boolean;
    }
  | { type: 'reasoning'; text: string; redacted?: boolean };

export type ToolResultContent =
  | { kind: 'inline'; text: string }
  | {
      kind: 'externalized';
      artifactId: ArtifactId;
      summary: string;
      preview: string;
      totalBytes: Bytes;
    }
  | {
      kind: 'view';
      /** 给模型看的文本（受控、可截断）；与 inline 的语义一致。 */
      text: string;
      /** 给人看的结构化视图；不进 prompt。 */
      envelope: ViewEnvelope;
    }
  /**
   * ADR-0091：带图片的工具结果（浏览器截图等）。
   *   - text 与 inline 同语义（模型可见、受截断策略约束），且始终含
   *     `[screenshot <path>]` 标记 —— 关闭图片附件门控时模型仍被告知；
   *   - images 为 base64（无 data: 前缀），由工具源头按上限裁剪；
   *   - path 为落盘路径（artifacts 目录），供 UI 预览 / 人工核查。
   */
  | {
      kind: 'image';
      text: string;
      images: Array<{ mimeType: string; data: string }>;
      path?: string;
    };

export interface MessageMeta {
  modelId?: string;
  role?: ModelRole;
  cacheHit?: boolean;
  subagentRunId?: RunId;
  turnIndex?: number;
  truncated?: boolean;
  injectedFrom?: MemoryInjectionSource[];
  /**
   * §human-input §cross-restart-recovery：role='user_choice' 时填结构化问答数据。
   *   renderer UserChoiceBubble 渲染时读 userChoice.questions / answers / selectedLabels。
   *   与其它 meta 字段互斥语义（LLM 不读 user_choice message）—— 字段冗余存这里便于
   *   history.load 单次 IO 拿到完整卡内容。
   */
  userChoice?: {
    questions: Array<{
      question: string;
      header: string;
      multiSelect: boolean;
      options: Array<{ label: string; description: string }>;
    }>;
    answers: Array<{
      questionIndex: number;
      header: string;
      question: string;
      selectedLabels: string[];
      /** 用户通过「其他（自行输入）」补充的自由文本 */
      custom?: string;
    }>;
    /** 来源 runId —— renderer debug 用（多 session 切换时可定位） */
    runId: RunId;
  };
}

export interface Message {
  id: MessageId;
  role: Role;
  parts: ContentPart[];
  tokens: TokenCount;
  createdAt: IsoTimestamp;
  compactionLevel: CompactionLevel;
  meta: MessageMeta;
}

export interface MemoryInjectionSource {
  // 实际内存层（'working'/'longterm'/'project'）或系统来源（'compact'/'loop_guard'/'skill'/'system'）
  layer: MemoryLayer | 'compact' | 'loop_guard' | 'skill' | 'system';
  memoryId?: string;
  filePath?: string;
  // 非 memory 来源的可读描述（如 nudge 文案、skill 名称）
  description?: string;
}
