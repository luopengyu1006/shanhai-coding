// §5.7 RetryPolicy: 指数退避 + jitter + Retry-After 解析 + 熔断器
// 不重试：401 / 403（认证）；400（请求非法）；content_filter
// 重试：408 / 409 / 425 / 429 / 500 / 502 / 503 / 504 / 529
// 网络类：ETIMEDOUT / ECONNRESET / EPIPE / UND_ERR_SOCKET / UND_ERR_HEADERS_TIMEOUT
//         / UND_ERR_CONNECT_TIMEOUT / UND_ERR_BODY_TIMEOUT / ECONNREFUSED
//         / ENOTFOUND / EAI_AGAIN / ENETUNREACH / EHOSTUNREACH
// 熔断：(providerId, modelId) 连续失败 ≥ 5 或 1min 失败率 > 50% → open(60s)
//
// §llm-resilience P0：addition of the connect-phase codes is the actual fix for
//   「厂商抖动 → run 直接 failed」。undici 连接超时抛的是 UND_ERR_CONNECT_TIMEOUT，
//   旧表里没有它 → classifyError 判 non_retryable → 一次抖动就整轮失败。

export type RetryJitter = 'full' | 'equal' | 'none';

export const DEFAULT_RETRY_POLICY = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 20_000,
  factor: 2.0,
  jitter: 'full' as RetryJitter,
  retryOnStatus: [408, 409, 425, 429, 500, 502, 503, 504, 529] as readonly number[],
  retryOnCodes: [
    'ETIMEDOUT',
    'ECONNRESET',
    'EPIPE',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
    // §llm-resilience P0：连接阶段抖动（DNS / 建连超时 / 被网关拒）
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_CONNECT_ERROR',
    'UND_ERR_BODY_TIMEOUT',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
  ] as readonly string[],
  respectRetryAfter: true,
};

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  factor: number;
  jitter: RetryJitter;
  retryOnStatus: readonly number[];
  retryOnCodes: readonly string[];
  respectRetryAfter: boolean;
}

/**
 * §llm-resilience P1：从环境变量解析重试策略（0 = 关闭重试）。
 *   - SHANHAI_LLM_RETRY_MAX_ATTEMPTS   总尝试次数（默认 4，即最多重试 3 次）
 *   - SHANHAI_LLM_RETRY_BASE_DELAY_MS  指数退避基数（默认 500）
 *   - SHANHAI_LLM_RETRY_MAX_DELAY_MS   单次退避上限（默认 20000）
 * 非法值 / 未设置 → 回落到 DEFAULT_RETRY_POLICY 对应项（不抛错，配置不能把主链路弄挂）。
 */
export function resolveRetryPolicy(env: NodeJS.ProcessEnv = process.env): RetryPolicy {
  const maxAttempts = readIntEnv(
    env['SHANHAI_LLM_RETRY_MAX_ATTEMPTS'],
    DEFAULT_RETRY_POLICY.maxAttempts,
    0,
  );
  return {
    ...DEFAULT_RETRY_POLICY,
    // maxAttempts=1 等价于「不重试」：至少留一次调用，避免 0 次直接把请求吞掉。
    maxAttempts: Math.max(1, maxAttempts),
    baseDelayMs: readIntEnv(
      env['SHANHAI_LLM_RETRY_BASE_DELAY_MS'],
      DEFAULT_RETRY_POLICY.baseDelayMs,
      0,
    ),
    maxDelayMs: readIntEnv(
      env['SHANHAI_LLM_RETRY_MAX_DELAY_MS'],
      DEFAULT_RETRY_POLICY.maxDelayMs,
      0,
    ),
  };
}

function readIntEnv(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

export interface RetryDecision {
  shouldRetry: boolean;
  delayMs: number;
  reason:
    | 'http_status'
    | 'network_code'
    | 'no_attempt_left'
    | 'non_retryable'
    | 'circuit_open'
    | 'content_filter';
  attempt: number;
}

export interface RetryContext {
  attempt: number;
  policy: RetryPolicy;
  status?: number;
  code?: string;
  retryAfterMs?: number;
}

export function classifyError(ctx: RetryContext): RetryDecision {
  const p = ctx.policy;
  if (ctx.attempt >= p.maxAttempts) {
    return { shouldRetry: false, delayMs: 0, reason: 'no_attempt_left', attempt: ctx.attempt };
  }
  if (ctx.status === 401 || ctx.status === 403) {
    return { shouldRetry: false, delayMs: 0, reason: 'non_retryable', attempt: ctx.attempt };
  }
  if (ctx.status === 400) {
    return { shouldRetry: false, delayMs: 0, reason: 'non_retryable', attempt: ctx.attempt };
  }
  if (ctx.code === 'CONTENT_FILTER') {
    return { shouldRetry: false, delayMs: 0, reason: 'content_filter', attempt: ctx.attempt };
  }
  if (ctx.status != null && p.retryOnStatus.includes(ctx.status)) {
    return {
      shouldRetry: true,
      delayMs: computeBackoff(ctx),
      reason: 'http_status',
      attempt: ctx.attempt,
    };
  }
  if (ctx.code != null && p.retryOnCodes.includes(ctx.code)) {
    return {
      shouldRetry: true,
      delayMs: computeBackoff(ctx),
      reason: 'network_code',
      attempt: ctx.attempt,
    };
  }
  return { shouldRetry: false, delayMs: 0, reason: 'non_retryable', attempt: ctx.attempt };
}

function computeBackoff(ctx: RetryContext): number {
  const p = ctx.policy;
  const exp = Math.min(p.baseDelayMs * p.factor ** Math.max(0, ctx.attempt - 1), p.maxDelayMs);
  let jittered: number;
  switch (p.jitter) {
    case 'full':
      jittered = Math.random() * exp;
      break;
    case 'equal':
      jittered = exp / 2 + Math.random() * (exp / 2);
      break;
    case 'none':
      jittered = exp;
      break;
  }
  if (p.respectRetryAfter && ctx.retryAfterMs != null && ctx.retryAfterMs > 0) {
    return Math.max(jittered, ctx.retryAfterMs);
  }
  return Math.floor(jittered);
}

export function parseRetryAfter(value: string | null | undefined): number | null {
  if (value == null) return null;
  const secs = Number(value);
  if (!Number.isNaN(secs) && secs >= 0) return Math.floor(secs * 1000);
  const dateMs = Date.parse(value);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}
