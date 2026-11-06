/**
 * 附件（输入框 / IPC / 历史回放）共享契约。
 *
 * 设计要点：
 *   - 正文永远不随消息文本一起持久化；主体落在 ArtifactStore / 附件目录，
 *     消息里只保存 `attachment_ref` 元数据（见 message.ts）。
 *   - `AttachmentSummary` 是 renderer 与 main 的轻量视图（不含正文）。
 */

import type { ArtifactId, Bytes, TokenCount } from './ids.ts';

/** 附件解析状态。unsupported / failed 必须显式呈现，禁止静默丢弃。 */
export type AttachmentStatus = 'ready' | 'needs_decision' | 'unsupported' | 'failed';

/** 附件类别：text = 文本文件；document = 结构化文档（docx 等）；file = 未解析二进制。 */
export type AttachmentKind = 'text' | 'document' | 'file';

/** 附件处理后的轻量摘要（renderer 气泡 / IPC 返回 / 提示词清单共用）。 */
export interface AttachmentSummary {
  /** sha256 派生的稳定 id，用于去重 / 日志。 */
  attachmentId: string;
  name: string;
  kind: AttachmentKind;
  mimeType: string;
  bytes: Bytes;
  status: AttachmentStatus;
  /** true = 需要先让用户确认处理方式（大文件 / 不支持 / 扫描件等）。 */
  needsDecision?: boolean;
  /** 正文 artifact（若已成功外置）。 */
  artifactId?: ArtifactId;
  /** 短别名（artifact_read 可直接用）。 */
  artifactAlias?: string;
  tokens?: TokenCount;
  /** section 数量（目录条目数）。 */
  sections?: number;
  /** 目录名（最多 ~12 个，供提示词使用）。 */
  sectionNames?: string[];
  /** 文档内图片数量（仅登记，未转文字）。 */
  media?: number;
  /** 表格数量。 */
  tables?: number;
  /** 原始文件落盘路径（仅 main 使用；renderer 一般不需要）。 */
  originalPath?: string;
  warnings?: string[];
  error?: { code: string; message: string };
}

/**
 * renderer → main 的附件载荷。
 *   - image：data 为纯 base64（不含 `data:` 前缀），沿用旧协议；
 *   - text：文本文件 / 粘贴长文本，正文走 `text` 字段（有大小上限）；
 *   - file：二进制文件，优先给 `path`（main 直接读盘），否则给 base64 `data`。
 */
export type SessionSendDocument = Extract<SessionSendAttachment, { kind: 'text' | 'file' }>;

export type SessionSendAttachment =
  | { kind: 'image'; mimeType: string; data: string; name?: string }
  | { kind: 'text'; mimeType?: string; name?: string; text: string; bytes?: number }
  | {
      kind: 'file';
      mimeType?: string;
      name?: string;
      bytes?: number;
      /** Electron 下由 preload webUtils.getPathForFile 取得 */
      path?: string;
      /** 无本地路径时的 base64 兜底（仅小文件） */
      data?: string;
    };
