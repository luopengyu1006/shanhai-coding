/**
 * 附件抽取错误：code 会被上层映射成 AttachmentSummary.error.code，
 * 用于区分「格式不支持」「体积过大」「容器损坏」等，避免静默失败。
 */
export class AttachmentExtractError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AttachmentExtractError';
    this.code = code;
  }
}
