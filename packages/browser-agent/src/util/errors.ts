// 统一错误模型：所有面向 MCP 的失败都必须带稳定 code，便于上层决定是否修复/补图/降级。
export type BrowserErrorCode =
  | 'INVALID_URL'
  | 'URL_BLOCKED'
  | 'CDP_CONNECT_FAILED'
  | 'CDP_DISCONNECTED'
  | 'CDP_TIMEOUT'
  | 'CDP_ERROR'
  | 'TARGET_NOT_FOUND'
  | 'AMBIGUOUS_TARGET'
  | 'NOT_ACTIONABLE'
  | 'NAVIGATION_FAILED'
  | 'ACTION_TIMEOUT'
  | 'NO_KNOWN_PATH'
  | 'TRANSITION_MISMATCH'
  | 'REPAIR_REQUIRED'
  | 'REPAIR_FAILED'
  | 'PROGRAM_INVALID'
  | 'PROGRAM_STUCK'
  | 'ORIGIN_MISMATCH'
  | 'ASSERT_FAILED'
  | 'UPLOAD_BLOCKED'
  | 'PAGE_STALLED'
  | 'LOOP_ABORTED'
  | 'MEMORY_CORRUPTED'
  | 'VAULT_KEY_NOT_FOUND'
  | 'VAULT_ORIGIN_MISMATCH'
  | 'VAULT_FAILED'
  | 'BROWSER_NOT_FOUND';

export interface BrowserAgentErrorOptions {
  details?: Record<string, unknown>;
  recoverable?: boolean;
  cause?: unknown;
}

export class BrowserAgentError extends Error {
  readonly code: BrowserErrorCode;
  readonly details: Record<string, unknown> | undefined;
  readonly recoverable: boolean;

  constructor(code: BrowserErrorCode, message: string, options: BrowserAgentErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'BrowserAgentError';
    this.code = code;
    this.details = options.details;
    this.recoverable = options.recoverable ?? false;
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      recoverable: this.recoverable,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function isBrowserAgentError(value: unknown): value is BrowserAgentError {
  return value instanceof BrowserAgentError;
}

export function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function toBrowserAgentError(value: unknown): BrowserAgentError {
  if (isBrowserAgentError(value)) return value;
  return new BrowserAgentError('CDP_ERROR', errorMessage(value), { cause: value });
}
