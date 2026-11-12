// §llm-resilience P1：把已有的 RetryPolicy / classifyError 真正接到 LLM 请求链路上。
//
// 背景（线上事故）：provider.chatStream 只发一次 fetch，undici 默认 connectTimeout
//   10s，厂商抖动一次就抛 ConnectTimeoutError → 冒泡到 orchestrator → 整个 run
//   failed。retry/policy.ts 里的指数退避 + jitter + Retry-After + 熔断器写好了却
//   没有任何调用方，是纯死代码。本模块就是那个「调用方」。
//
// 设计红线（改动时必须保持）：
//   1. 只在「还没产出任何 chunk」时可重试。本模块只负责「建连 + 等首包」这一次
//      fetch；调用方（OpenAiCompatibleProvider.chatStream）在调用它之前尚未 yield
//      任何 chunk，所以此处重试不会造成 UI 内容重复 / token 重复计费。
//      一旦流开始下发（SSE 读循环），重试一律由调用方拒绝。
//   2. 用户主动 abort（signal.aborted）不重试 —— 直接抛出，保持 interrupted 语义。
//   3. 401 / 403 / 400 不重试（classifyError 内已判 non_retryable）—— 重试不会变好，
//      只会把错误提示推迟十几秒。
//   4. 重试用尽后**不抛错**，而是把最后一次 response 交回调用方 —— 这样 4xx/5xx 仍走
//      既有的 errorFinish chunk 路径（context overflow 自愈依赖它），行为与改造前一致。

import { classifyError, parseRetryAfter, type RetryPolicy, resolveRetryPolicy } from './policy.ts';

/**
 * 只依赖我们真正用到的三个成员：Response / undici Response / 测试里的假对象都能满足。
 */
export interface RetryableResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  body: { cancel(): Promise<void> } | null;
}

/** 一次「即将重试」的通知（P2 会把它发布成 llm.retry 事件给 UI）。 */
export interface LlmRetryNotice {
  /** 即将开始第几次尝试（1-based）。attempt=2 表示「第 2 次尝试」。 */
  attempt: number;
  /** 总尝试次数上限。 */
  maxAttempts: number;
  /** 重试前等待的毫秒数。 */
  delayMs: number;
  /** 为什么重试：http_status / network_code。 */
  reason: string;
  /** HTTP 状态码（http_status 时）。 */
  status?: number;
  /** 网络错误码（network_code 时），如 UND_ERR_CONNECT_TIMEOUT。 */
  code?: string;
  /** 出错的一侧（provider 填），用于日志 / 熔断定位。 */
  providerId?: string;
  /** 出错的模型（provider 填）。 */
  modelId?: string;
}

export interface RequestWithRetryOptions {
  /** 缺省走 resolveRetryPolicy()（读 SHANHAI_LLM_RETRY_* 环境变量）。 */
  policy?: RetryPolicy;
  /** 用户 / 预算中止信号；abort 时立即停止重试。 */
  signal?: AbortSignal;
  /** 重试通知回调（provider 转发到 req.onRetry）。 */
  onRetry?: (notice: LlmRetryNotice) => void;
  /** 日志标签，仅用于 stderr 排障。 */
  label?: string;
  /** 注入点：单测替换 sleep，避免真的等。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 注入点：错误码抽取（单测 / 非 undici 实现可覆盖）。 */
  extractCode?: (error: unknown) => string | undefined;
}

export interface RequestWithRetryResult<T extends RetryableResponse> {
  res: T;
  /** 实际发出的请求次数（含首次）。 */
  attempts: number;
}

/**
 * 带退避重试地发一次「建连阶段」请求。
 *
 * 返回最后一次 response（成功或重试用尽后的失败响应）；只有**不可重试**的网络异常
 * 或重试用尽才会 throw。
 */
export async function requestWithRetry<T extends RetryableResponse>(
  fn: () => Promise<T>,
  opts: RequestWithRetryOptions = {},
): Promise<RequestWithRetryResult<T>> {
  const policy = opts.policy ?? resolveRetryPolicy();
  const sleep = opts.sleep ?? sleepWithSignal;
  const extractCode = opts.extractCode ?? extractErrorCode;

  let attempt = 0;
  for (;;) {
    attempt += 1;
    throwIfAborted(opts.signal);

    let res: T;
    try {
      res = await fn();
    } catch (e) {
      // 用户中止 / 预算中止：不是上游故障，不重试、不改写。
      if (isAbortError(e, opts.signal)) throw e;

      const code = extractCode(e);
      const decision = classifyError({
        attempt,
        policy,
        ...(code !== undefined ? { code } : {}),
      });
      if (!decision.shouldRetry) throw e;

      notify(opts, {
        attempt: attempt + 1,
        maxAttempts: policy.maxAttempts,
        delayMs: decision.delayMs,
        reason: decision.reason,
        ...(code !== undefined ? { code } : {}),
      });
      await sleep(decision.delayMs, opts.signal);
      continue;
    }

    if (res.ok || !isRetryableStatus(res.status, policy)) {
      // 成功，或不可重试的 4xx（认证 / 请求非法）→ 交回调用方走 errorFinish。
      return { res, attempts: attempt };
    }

    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
    const decision = classifyError({
      attempt,
      policy,
      status: res.status,
      ...(retryAfterMs !== null ? { retryAfterMs } : {}),
    });
    if (!decision.shouldRetry) {
      if (decision.reason === 'no_attempt_left') {
        log(opts, `retry exhausted after ${attempt} attempt(s): HTTP ${res.status}`);
      }
      return { res, attempts: attempt };
    }

    // 重试前必须放掉这个响应体，否则连接池会被「永不读取的 body」占死。
    await discardBody(res);
    notify(opts, {
      attempt: attempt + 1,
      maxAttempts: policy.maxAttempts,
      delayMs: decision.delayMs,
      reason: decision.reason,
      status: res.status,
    });
    await sleep(decision.delayMs, opts.signal);
  }
}

function notify(opts: RequestWithRetryOptions, notice: LlmRetryNotice): void {
  log(
    opts,
    `retry ${notice.attempt}/${notice.maxAttempts} in ${notice.delayMs}ms ` +
      `(${notice.reason}${notice.status !== undefined ? ` status=${notice.status}` : ''}` +
      `${notice.code !== undefined ? ` code=${notice.code}` : ''})`,
  );
  try {
    opts.onRetry?.(notice);
  } catch {
    // §0.1 hard rule 10：观测回调失败不能阻断重试主链路。
  }
}

function log(opts: RequestWithRetryOptions, message: string): void {
  if (opts.label === undefined) return;
  process.stderr.write(`[shanhai:llm-retry] ${opts.label} ${message}\n`);
}

function isRetryableStatus(status: number, policy: RetryPolicy): boolean {
  return policy.retryOnStatus.includes(status);
}

async function discardBody(res: RetryableResponse): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // 读失败不影响重试决策
  }
}

/** 可中止的 sleep：abort 时立刻 reject，避免用户点了停止还要等退避结束。 */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    // Node 环境里 setTimeout 会让进程保持存活；重试等待不该阻止退出。
    (timer as unknown as { unref?: () => void }).unref?.();
    const onAbort = (): void => {
      cleanup();
      reject(makeAbortError());
    };
    function cleanup(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 从任意异常里抽网络错误码（undici 的 code 在 error 或 error.cause 上）。 */
export function extractErrorCode(error: unknown): string | undefined {
  const direct = readStringField(error, 'code');
  if (direct !== undefined) return direct;
  const cause = readField(error, 'cause');
  if (cause !== undefined) {
    const fromCause = readStringField(cause, 'code');
    if (fromCause !== undefined) return fromCause;
  }
  // undici 个别错误只给 error.name（如 ConnectTimeoutError），映射到 code 便于归类。
  const name = readStringField(error, 'name');
  return name !== undefined ? NAME_TO_CODE[name] : undefined;
}

const NAME_TO_CODE: Record<string, string> = {
  ConnectTimeoutError: 'UND_ERR_CONNECT_TIMEOUT',
  HeadersTimeoutError: 'UND_ERR_HEADERS_TIMEOUT',
  BodyTimeoutError: 'UND_ERR_BODY_TIMEOUT',
  SocketError: 'UND_ERR_SOCKET',
  // Node 原生 net 错误
  TimeoutError: 'ETIMEDOUT',
};

function readField(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  return (obj as Record<string, unknown>)[key];
}

function readStringField(obj: unknown, key: string): string | undefined {
  const v = readField(obj, key);
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** 用户 / 预算中止（不是上游故障）。 */
export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  const name = readStringField(error, 'name');
  if (name === 'AbortError' || name === 'StreamWatchdogAbortedError') return true;
  const code = readStringField(error, 'code');
  return code === 'ABORT_ERR' || code === 'UND_ERR_ABORTED';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw makeAbortError();
}

function makeAbortError(): Error {
  const err = new Error('LLM request aborted');
  err.name = 'AbortError';
  return err;
}
