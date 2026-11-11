/**
 * §run-watchdog：LLM 流式响应看门狗。
 *
 * 线上问题：长会话偶尔「回复中途卡住」，之后所有发送都没有响应。
 *   根因是上游 SSE 连接还在、但长时间不再下发任何数据；orchestrator 只会在
 *   收到下一个 chunk 时检查 abort，于是 run 永远停在 llm_stream，会话级输入
 *   队列也只能一直排队等待一个永远不会到来的 run.completed。
 *
 * 本模块给每次 chat 流套两层保险：
 *   - 首包超时：请求发出后迟迟没有任何 chunk（模型 / 网关卡死）
 *   - 帧间空闲超时：已经出过 chunk，但后续长时间沉默
 * 超时后调用 onStall（调用方用它 abort 底层 HTTP 请求），再抛
 * LlmStreamStalledError，让 run 以 failed 收尾，队列 watcher 得以继续消费。
 *
 * 用户主动中断（signal.aborted）不算故障：包装器直接结束迭代，保持既有
 * interrupted 语义，不额外抛错。
 */

/** 默认首包超时：3 分钟没有任何 chunk 视为卡死。 */
const DEFAULT_FIRST_CHUNK_TIMEOUT_MS = 180_000;
/** 默认帧间空闲超时：已有输出后连续 2 分钟无新 chunk 视为卡死。 */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

export interface StreamWatchdogTimeouts {
  firstChunkMs: number;
  idleMs: number;
}

export class LlmStreamStalledError extends Error {
  readonly phase: 'first_chunk' | 'idle';
  readonly timeoutMs: number;

  constructor(phase: 'first_chunk' | 'idle', timeoutMs: number) {
    const seconds = Math.round(timeoutMs / 1000);
    super(
      phase === 'first_chunk'
        ? `LLM 响应 ${seconds}s 内没有任何数据，已自动中止本轮`
        : `LLM 响应已连续 ${seconds}s 没有新数据，已自动中止本轮`,
    );
    this.name = 'LlmStreamStalledError';
    this.phase = phase;
    this.timeoutMs = timeoutMs;
  }
}

/** 内部哨兵：外部 signal 被中止（用户点停止 / 预算中止），不是故障。 */
class StreamWatchdogAbortedError extends Error {
  constructor() {
    super('LLM stream aborted');
    this.name = 'StreamWatchdogAbortedError';
  }
}

/**
 * 超时解析：允许通过环境变量覆盖，0 表示关闭对应超时。
 *   - SHANHAI_LLM_FIRST_CHUNK_TIMEOUT_MS
 *   - SHANHAI_LLM_STREAM_IDLE_TIMEOUT_MS
 */
export function resolveStreamWatchdogTimeouts(
  env: NodeJS.ProcessEnv = process.env,
): StreamWatchdogTimeouts {
  return {
    firstChunkMs: readTimeoutEnv(
      env['SHANHAI_LLM_FIRST_CHUNK_TIMEOUT_MS'],
      DEFAULT_FIRST_CHUNK_TIMEOUT_MS,
    ),
    idleMs: readTimeoutEnv(
      env['SHANHAI_LLM_STREAM_IDLE_TIMEOUT_MS'],
      DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    ),
  };
}

function readTimeoutEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

/**
 * 给任意 AsyncIterable 套看门狗。
 *   - 超时：先 onStall（调用方 abort 底层请求），再抛 LlmStreamStalledError
 *   - 外部 signal abort：正常结束迭代（done=true），让上层按 interrupted 收尾
 */
export async function* withStreamWatchdog<T>(
  source: AsyncIterable<T>,
  opts: {
    firstChunkMs: number;
    idleMs: number;
    signal: AbortSignal;
    onStall: (error: LlmStreamStalledError) => void;
  },
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let sawChunk = false;
  let completed = false;
  try {
    for (;;) {
      const phase: 'first_chunk' | 'idle' = sawChunk ? 'idle' : 'first_chunk';
      const timeoutMs = phase === 'first_chunk' ? opts.firstChunkMs : opts.idleMs;
      let result: IteratorResult<T>;
      try {
        result = await nextWithTimeout(iterator, timeoutMs, opts.signal, phase);
      } catch (e) {
        if (e instanceof LlmStreamStalledError) {
          opts.onStall(e);
          throw e;
        }
        if (e instanceof StreamWatchdogAbortedError) return;
        throw e;
      }
      if (result.done === true) {
        completed = true;
        return;
      }
      sawChunk = true;
      yield result.value;
    }
  } finally {
    if (!completed) {
      // 超时 / 中断 / 消费方提前 break：尽力释放底层迭代器。
      //   不 await —— 若底层 provider 忽略 abort，return() 会排在卡住的 next()
      //   后面，await 会把新的等待点重新引入。
      try {
        void Promise.resolve(iterator.return?.(undefined)).catch(() => undefined);
      } catch {
        /* swallow */
      }
    }
  }
}

function nextWithTimeout<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
  signal: AbortSignal,
  phase: 'first_chunk' | 'idle',
): Promise<IteratorResult<T>> {
  if (signal.aborted) return Promise.reject(new StreamWatchdogAbortedError());
  if (timeoutMs <= 0) return iterator.next();
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => settle(() => reject(new StreamWatchdogAbortedError()));
    timer = setTimeout(
      () => settle(() => reject(new LlmStreamStalledError(phase, timeoutMs))),
      timeoutMs,
    );
    signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      (result) => settle(() => resolve(result)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}
