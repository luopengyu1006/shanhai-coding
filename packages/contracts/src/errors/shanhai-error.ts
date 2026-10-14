import type { ErrorCode } from './codes.ts';

export interface ShanhaiErrorInit {
  code: ErrorCode;
  message: string;
  userMessage: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export abstract class ShanhaiError extends Error {
  abstract readonly code: ErrorCode;
  abstract readonly retryable: boolean;
  abstract readonly userMessage: string;
  readonly details?: Record<string, unknown>;
  override readonly cause?: unknown;

  constructor(init: ShanhaiErrorInit) {
    super(init.message);
    this.name = this.constructor.name;
    if (init.details !== undefined) this.details = init.details;
    if (init.cause !== undefined) this.cause = init.cause;
  }

  toJSON(): {
    name: string;
    code: ErrorCode;
    message: string;
    userMessage: string;
    retryable: boolean;
    details?: Record<string, unknown>;
    stack?: string;
  } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      userMessage: this.userMessage,
      retryable: this.retryable,
      ...(this.details !== undefined ? { details: this.details } : {}),
      ...(this.stack !== undefined ? { stack: this.stack } : {}),
    };
  }
}

export interface ConcreteErrorInit {
  code: ErrorCode;
  retryable: boolean;
  userMessage: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export function defineError<K extends string>(
  name: K,
  defaultCode: ErrorCode,
  defaultRetryable: boolean,
  defaultUserMessage: string,
) {
  return class extends ShanhaiError {
    override readonly code: ErrorCode = defaultCode;
    override readonly retryable = defaultRetryable;
    override readonly userMessage: string;
    override readonly name = name;

    constructor(init: {
      message: string;
      userMessage?: string;
      retryable?: boolean;
      details?: Record<string, unknown>;
      cause?: unknown;
    }) {
      super({
        code: defaultCode,
        retryable: defaultRetryable,
        userMessage: init.userMessage ?? defaultUserMessage,
        message: init.message,
        ...(init.details !== undefined ? { details: init.details } : {}),
        ...(init.cause !== undefined ? { cause: init.cause } : {}),
      });
      this.userMessage = init.userMessage ?? defaultUserMessage;
      this.retryable = init.retryable ?? defaultRetryable;
    }
  };
}

export const GenericError = defineError('GenericError', 'E_GENERIC', false, '发生未知错误');
export const InternalError = defineError('InternalError', 'E_INTERNAL', true, '内部错误，请重试');
export const ConfigInvalidError = defineError(
  'ConfigInvalidError',
  'E_CONFIG_INVALID',
  false,
  '配置不合法',
);
export const ProviderUnavailableError = defineError(
  'ProviderUnavailableError',
  'E_PROVIDER_UNAVAILABLE',
  true,
  '模型服务不可用',
);
export const ProviderTimeoutError = defineError(
  'ProviderTimeoutError',
  'E_PROVIDER_TIMEOUT',
  true,
  '模型服务超时',
);
export const ProviderRateLimitedError = defineError(
  'ProviderRateLimitedError',
  'E_PROVIDER_RATE_LIMITED',
  true,
  '模型服务限流',
);
export const ProviderAuthError = defineError(
  'ProviderAuthError',
  'E_PROVIDER_AUTH',
  false,
  '模型认证失败',
);
export const ProviderBadRequestError = defineError(
  'ProviderBadRequestError',
  'E_PROVIDER_BAD_REQUEST',
  false,
  '模型请求非法',
);
export const ProviderOverflowError = defineError(
  'ProviderOverflowError',
  'E_PROVIDER_OVERFLOW',
  true,
  '上下文过长',
);
export const ModelNotFoundError = defineError(
  'ModelNotFoundError',
  'E_MODEL_NOT_FOUND',
  false,
  '未配置可用模型',
);
export const ModelNoFallbackError = defineError(
  'ModelNoFallbackError',
  'E_MODEL_NO_FALLBACK',
  false,
  '无可用模型',
);
export const ModelToolArgsInvalidError = defineError(
  'ModelToolArgsInvalidError',
  'E_MODEL_TOOL_ARGS_INVALID',
  false,
  '模型工具参数非法',
);
export const ToolNotFoundError = defineError(
  'ToolNotFoundError',
  'E_TOOL_NOT_FOUND',
  false,
  '工具未注册',
);
// §19 — 「运行时 service 未装配」区别于「资源不存在」：之前都叫 ToolNotFoundError，
//   模型看不出是 bug 还是配置问题。新增独立 code 以便 runtime 把 service_unavailable
//   与 resource_not_found 区分路由（不再混报）。
export const ToolServiceUnavailableError = defineError(
  'ToolServiceUnavailableError',
  'E_TOOL_NOT_FOUND',
  false,
  '工具运行所需的服务未装配',
);
export const ToolValidationError = defineError(
  'ToolValidationError',
  'E_TOOL_VALIDATION',
  false,
  '工具参数校验失败',
);
export const ToolExecutionError = defineError(
  'ToolExecutionError',
  'E_TOOL_EXECUTION',
  true,
  '工具执行失败',
);
export const ToolTimeoutError = defineError(
  'ToolTimeoutError',
  'E_TOOL_TIMEOUT',
  true,
  '工具执行超时',
);
export const ToolAbortedError = defineError(
  'ToolAbortedError',
  'E_TOOL_ABORTED',
  false,
  '工具调用已中止',
);
export const ToolDeniedError = defineError(
  'ToolDeniedError',
  'E_TOOL_DENIED',
  false,
  '工具调用被拒绝',
);
export const PermissionDeniedError = defineError(
  'PermissionDeniedError',
  'E_PERMISSION_DENIED',
  false,
  '权限不足',
);
export const PermissionRequiredError = defineError(
  'PermissionRequiredError',
  'E_PERMISSION_REQUIRED',
  false,
  '需要审批',
);
export const PathOutOfWorkspaceError = defineError(
  'PathOutOfWorkspaceError',
  'E_PATH_OUT_OF_WORKSPACE',
  false,
  '路径在工作区外',
);
export const PathSymlinkEscapeError = defineError(
  'PathSymlinkEscapeError',
  'E_PATH_SYMLINK_ESCAPE',
  false,
  '符号链接逃逸',
);
export const CommandDestructiveError = defineError(
  'CommandDestructiveError',
  'E_COMMAND_DESTRUCTIVE',
  false,
  '检测到破坏性命令',
);
export const CommandBlockedError = defineError(
  'CommandBlockedError',
  'E_COMMAND_BLOCKED',
  false,
  '命令被拦截',
);
export const SecretNotFoundError = defineError(
  'SecretNotFoundError',
  'E_SECRET_NOT_FOUND',
  false,
  '未找到密钥',
);
export const DbSchemaVersionError = defineError(
  'DbSchemaVersionError',
  'E_DB_SCHEMA_VERSION',
  false,
  '数据库 schema 不兼容',
);
export const DbMigrationFailedError = defineError(
  'DbMigrationFailedError',
  'E_DB_MIGRATION_FAILED',
  false,
  '数据库迁移失败',
);
export const EventSequenceError = defineError(
  'EventSequenceError',
  'E_EVENT_SEQUENCE',
  false,
  '事件序列非法',
);
export const ContextOverflowError = defineError(
  'ContextOverflowError',
  'E_CONTEXT_OVERFLOW',
  true,
  '上下文溢出',
);
export const BudgetExceededError = defineError(
  'BudgetExceededError',
  'E_BUDGET_EXCEEDED',
  false,
  '已超出预算',
);
export const MemoryNotFoundError = defineError(
  'MemoryNotFoundError',
  'E_MEMORY_NOT_FOUND',
  false,
  '未找到记忆',
);
export const MemoryDuplicateError = defineError(
  'MemoryDuplicateError',
  'E_MEMORY_DUPLICATE',
  false,
  '记忆重复（与已有条目语义相似度超过阈值）',
);
export const MemoryConflictError = defineError(
  'MemoryConflictError',
  'E_MEMORY_CONFLICT',
  false,
  '记忆与已有条目语义冲突',
);
export const EmbeddingDimMismatchError = defineError(
  'EmbeddingDimMismatchError',
  'E_EMBEDDING_DIM_MISMATCH',
  false,
  '向量维度不匹配',
);
export const EmbeddingPrefixMissingError = defineError(
  'EmbeddingPrefixMissingError',
  'E_EMBEDDING_PREFIX_MISSING',
  false,
  'embedding 前缀缺失',
);
export const EmbeddingPrefixViolationError = defineError(
  'EmbeddingPrefixViolationError',
  'E_EMBEDDING_PREFIX_VIOLATION',
  false,
  'embedding 前缀违反 §5.6.2',
);
// §19 M3-02 验收第 5 条 / P1-A：API embedding 首次启用要求显式用户同意
//   caller 必须调用 consentStore.write() 后再启 API backend；否则 bootstrapRuntime
//   抛 EmbeddingConsentMissingError（§0.4 显式失败，不静默）
export const EmbeddingConsentMissingError = defineError(
  'EmbeddingConsentMissingError',
  'E_EMBEDDING_CONSENT_MISSING',
  false,
  'API embedding 首次启用需要用户确认隐私（请确认数据出站）',
);
export const EmbeddingChunkTooLongError = defineError(
  'EmbeddingChunkTooLongError',
  'E_EMBEDDING_CHUNK_TOO_LONG',
  false,
  'embedding chunk 超过 maxInputTokens 上限',
);
export const ChunkingFailedError = defineError(
  'ChunkingFailedError',
  'E_CHUNKING_FAILED',
  false,
  '内容分块失败',
);
export const ChunkerParserUnavailableError = defineError(
  'ChunkerParserUnavailableError',
  'E_CHUNKER_PARSER_UNAVAILABLE',
  false,
  '分块器 parser 不可用',
);
export const IndexBackendMismatchError = defineError(
  'IndexBackendMismatchError',
  'E_INDEX_BACKEND_MISMATCH',
  false,
  '向量索引 backend/model/dims 与当前 spec 不一致',
);
export const IndexPrefixViolationError = defineError(
  'IndexPrefixViolationError',
  'E_INDEX_PREFIX_VIOLATION',
  false,
  '向量索引 prefix 违反 §5.6.2',
);
export const RetrievalQueryInvalidError = defineError(
  'RetrievalQueryInvalidError',
  'E_RETRIEVAL_QUERY_INVALID',
  false,
  'retrieval_search 查询参数非法',
);
export const RetrievalNoBackendError = defineError(
  'RetrievalNoBackendError',
  'E_RETRIEVAL_NO_BACKEND',
  false,
  'retrieval_search 没有可用后端',
);
export const RetrievalInternalError = defineError(
  'RetrievalInternalError',
  'E_RETRIEVAL_INTERNAL',
  true,
  'retrieval_search 内部错误',
);
export const PluginNotTrustedError = defineError(
  'PluginNotTrustedError',
  'E_PLUGIN_NOT_TRUSTED',
  false,
  '插件未受信任',
);
export const RuntimeCrashError = defineError(
  'RuntimeCrashError',
  'E_RUNTIME_CRASH',
  true,
  'Runtime 崩溃',
);
export const IpcChannelForbiddenError = defineError(
  'IpcChannelForbiddenError',
  'E_IPC_CHANNEL_FORBIDDEN',
  false,
  'IPC 通道未在白名单中',
);
export const IpcInvalidParamsError = defineError(
  'IpcInvalidParamsError',
  'E_IPC_INVALID_PARAMS',
  false,
  'IPC 参数非法',
);
export const RgNotFoundError = defineError(
  'RgNotFoundError',
  'E_RG_NOT_FOUND',
  false,
  'ripgrep 未安装',
);
export const RgVersionIncompatibleError = defineError(
  'RgVersionIncompatibleError',
  'E_RG_VERSION_INCOMPATIBLE',
  false,
  'ripgrep 版本过低',
);
export const VectorBackendUnavailableError = defineError(
  'VectorBackendUnavailableError',
  'E_VECTOR_BACKEND_UNAVAILABLE',
  true,
  '向量后端不可用',
);
export const VectorIndexIncompatibleError = defineError(
  'VectorIndexIncompatibleError',
  'E_VECTOR_INDEX_INCOMPATIBLE',
  false,
  '向量索引与当前后端不兼容',
);
export const VectorDimMismatchError = defineError(
  'VectorDimMismatchError',
  'E_VECTOR_DIM_MISMATCH',
  false,
  '向量维度与索引不匹配',
);
export const VectorQueryDimMismatchError = defineError(
  'VectorQueryDimMismatchError',
  'E_VECTOR_QUERY_DIM_MISMATCH',
  false,
  '查询向量维度与索引不匹配',
);
