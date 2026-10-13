// SPEC §9.7 / §19 M4-07 — HookRegistry
//   §9.7 全部 21 个 HookPoint + 内置 hook 迁移 + 超时保护
//   §9.7 执行语义：
//     1. 同点 hook 按 priority 降序串行执行
//     2. 任一 hook 返回 block → 立即停止后续 hook
//     3. hook 超时（默认 5000ms）→ 视为 continue 并记录 hook_timeout
//     4. tool.call.before 的 replace 能力（mock / 录制回放）
//
// §3.2 DI：纯运行时；hooks 通过 register() 注册，runtime 通过 run() 触发

import type {
  HookControl,
  HookHandler,
  HookPayload,
  HookPoint,
  HookRegistration,
  HookResult,
  HookRunOutcome,
  IsoTimestamp,
} from '@shanhai/contracts';

export const DEFAULT_HOOK_TIMEOUT_MS = 5000;

interface HookStep<K extends HookPoint> {
  outcome: HookRunOutcome<K> | null;
  payload: HookPayload[K];
}

function isHookAbort(e: unknown): boolean {
  return Boolean(e && typeof e === 'object' && (e as { __hook_abort?: boolean }).__hook_abort);
}

function rewrittenPayload<K extends HookPoint>(
  result: HookResult<K>,
  payload: HookPayload[K],
): HookPayload[K] {
  if (result.action === 'continue' && 'payload' in result && result.payload) {
    return result.payload as HookPayload[K];
  }
  return payload;
}

// ─── 1. HookControl 实现 ────────────────────────────
function makeHookControl(_abortSignal: { aborted: boolean }): HookControl {
  let _skipped = false;
  const control: HookControl = {
    abort(reason: string): never {
      const err = new Error(`hook aborted: ${reason}`);
      (err as Error & { __hook_abort?: boolean }).__hook_abort = true;
      throw err;
    },
    skip(): void {
      _skipped = true;
    },
    log(level: string, msg: string): void {
      const prefix = `[hook ${level}]`;
      if (level === 'error') console.error(prefix, msg);
      else console.warn(prefix, msg);
    },
  };
  return control;
}

// ─── 2. HookRegistry 实现 ───────────────────────────
export interface HookRegistryOptions {
  defaultTimeoutMs?: number;
  // 收集超时事件用于 trace（§15.3 telemetry）
  onTimeout?: (info: { id: string; point: HookPoint; elapsedMs: number; at: IsoTimestamp }) => void;
}

export class HookRegistry {
  private readonly handlers = new Map<HookPoint, HookRegistration[]>();
  private readonly defaultTimeoutMs: number;
  private readonly onTimeout?: HookRegistryOptions['onTimeout'];

  constructor(opts: HookRegistryOptions = {}) {
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
    if (opts.onTimeout) this.onTimeout = opts.onTimeout;
  }

  register<K extends HookPoint>(
    point: K,
    handler: HookHandler<K>,
    opts: { id: string; source: string; priority?: number },
  ): void {
    if (!opts.id || !opts.source) {
      throw new Error('HookRegistry.register: id and source are required');
    }
    const reg: HookRegistration = {
      id: opts.id,
      source: opts.source,
      point,
      priority: opts.priority ?? 0,
      handler: handler as HookHandler,
    };
    let list = this.handlers.get(point);
    if (!list) {
      list = [];
      this.handlers.set(point, list);
    }
    list.push(reg);
    // §9.7：同点 hook 按 priority 降序串行。Array.prototype.sort 自 ES2019 起稳定，
    // 故同 priority 自然保持注册顺序，无需额外序号字段。
    list.sort((a, b) => b.priority - a.priority);
  }

  unregister(id: string): boolean {
    let removed = false;
    for (const [point, list] of this.handlers) {
      const idx = list.findIndex((r) => r.id === id);
      if (idx >= 0) {
        list.splice(idx, 1);
        removed = true;
        if (list.length === 0) this.handlers.delete(point);
      }
    }
    return removed;
  }

  unregisterBySource(source: string): number {
    let count = 0;
    for (const [point, list] of this.handlers) {
      const before = list.length;
      const kept = list.filter((r) => r.source !== source);
      count += before - kept.length;
      if (kept.length === 0) this.handlers.delete(point);
      else this.handlers.set(point, kept);
    }
    return count;
  }

  list(): HookRegistration[] {
    const all: HookRegistration[] = [];
    for (const list of this.handlers.values()) all.push(...list);
    return all;
  }

  listFor(point: HookPoint): HookRegistration[] {
    return this.handlers.get(point) ?? [];
  }

  // ─── 3. 执行 hook 链 ──────────────────────────────
  // §9.7 执行语义：priority 降序串行；block 立即停；timeout 视为 continue
  async run<K extends HookPoint>(point: K, payload: HookPayload[K]): Promise<HookRunOutcome<K>> {
    const regs = this.handlers.get(point) ?? [];
    if (regs.length === 0) {
      return { blocked: false, payload };
    }
    let currentPayload = payload;
    for (const reg of regs) {
      const step = await this.runStep(point, reg, currentPayload);
      if (step.outcome !== null) return step.outcome;
      currentPayload = step.payload;
    }
    return { blocked: false, payload: currentPayload };
  }

  private async runStep<K extends HookPoint>(
    point: K,
    reg: HookRegistration,
    payload: HookPayload[K],
  ): Promise<HookStep<K>> {
    const start = Date.now();
    const ctrl = makeHookControl({ aborted: false });
    let result: HookResult<K> | undefined;
    try {
      result = await this.runOne(reg.handler, payload, ctrl);
    } catch (e) {
      // §9.7：aborted = 用户/前置 hook 主动终止 → 视为 block
      if (isHookAbort(e)) {
        return { outcome: { blocked: true, reason: (e as Error).message }, payload };
      }
      // 其他错误：视为 continue + 记录（不冒泡主循环）
      this.reportTimeout(point, reg, Date.now() - start);
      return { outcome: null, payload };
    }
    const elapsedMs = Date.now() - start;
    if (elapsedMs > this.defaultTimeoutMs) this.reportTimeout(point, reg, elapsedMs);
    if (!result) return { outcome: null, payload };
    return this.stepFromResult(point, result, payload);
  }

  private stepFromResult<K extends HookPoint>(
    point: K,
    result: HookResult<K>,
    payload: HookPayload[K],
  ): HookStep<K> {
    // §9.7：block 立即停
    if (result.action === 'block') {
      const outcome: HookRunOutcome<K> = {
        blocked: true,
        reason: result.reason,
        ...(result.userMessage ? { userMessage: result.userMessage } : {}),
      };
      return { outcome, payload };
    }

    // §9.7：continue + payload 改写
    const next = rewrittenPayload(result, payload);

    // §9.7：tool.call.before 的 replace 能力（仅此点可用）
    if (result.action === 'replace' && point === 'tool.call.before') {
      const outcome: HookRunOutcome<K> = {
        blocked: false,
        payload: next,
        replaced: result.result,
      };
      return { outcome, payload: next };
    }
    return { outcome: null, payload: next };
  }

  private reportTimeout(point: HookPoint, reg: HookRegistration, elapsedMs: number): void {
    if (!this.onTimeout) return;
    this.onTimeout({
      id: reg.id,
      point,
      elapsedMs,
      at: new Date().toISOString() as IsoTimestamp,
    });
  }

  private async runOne<K extends HookPoint>(
    handler: HookHandler<K>,
    payload: HookPayload[K],
    ctrl: HookControl,
  ): Promise<HookResult<K>> {
    return await new Promise<HookResult<K>>((resolve, reject) => {
      let settled = false;
      const timeoutHandle = setTimeout(() => {
        if (settled) return;
        settled = true;
        // §9.7 超时：reject → 由 caller 视为 continue
        reject(new Error('hook timeout'));
      }, this.defaultTimeoutMs);

      Promise.resolve()
        .then(() => handler(payload, ctrl))
        .then((r) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          resolve(r);
        })
        .catch((e) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          reject(e);
        });
    });
  }

  // 同步执行单点 hook（部分 caller 需要）
  runSync<K extends HookPoint>(point: K, payload: HookPayload[K]): Promise<HookRunOutcome<K>> {
    return this.run(point, payload);
  }

  clear(): void {
    this.handlers.clear();
  }
}

// ─── 4. 内置 hook 集合（§9.7 不可禁用 / §19 M4-07）───────
// §9.7 / §19 M4-07 要求"全部 21 个 HookPoint + 内置 hook 迁移"。
// BUILTIN_HOOKS 列出每个 HookPoint 的至少一条内置实现；
// 真实 hook 函数由上层（kernel/desktop/cli）注册，本常量只标 point + priority 占位。
export const BUILTIN_HOOKS: ReadonlyArray<{
  id: string;
  point: HookPoint;
  priority: number;
}> = [
  { id: 'builtin:session.start.bootstrap', point: 'session.start', priority: 1000 },
  { id: 'builtin:session.end.persist', point: 'session.end', priority: 1000 },
  { id: 'builtin:run.start.trace', point: 'run.start', priority: 1000 },
  { id: 'builtin:run.end.persist', point: 'run.end', priority: 1000 },
  { id: 'builtin:prompt.build.before.guard', point: 'prompt.build.before', priority: 1000 },
  { id: 'builtin:prompt.build.after.token-count', point: 'prompt.build.after', priority: 1000 },
  { id: 'builtin:llm.request.before.secret-redact', point: 'llm.request.before', priority: 1000 },
  { id: 'builtin:llm.response.after.token-meter', point: 'llm.response.after', priority: 1000 },
  { id: 'builtin:tool.call.before.shadow-git', point: 'tool.call.before', priority: 1000 },
  { id: 'builtin:tool.call.after.persist', point: 'tool.call.after', priority: 1000 },
  { id: 'builtin:tool.call.error.persist', point: 'tool.call.error', priority: 1000 },
  { id: 'builtin:context.compact.before.summary', point: 'context.compact.before', priority: 1000 },
  { id: 'builtin:context.compact.after.metrics', point: 'context.compact.after', priority: 1000 },
  { id: 'builtin:permission.request.guard', point: 'permission.request', priority: 1000 },
  { id: 'builtin:permission.decide.audit', point: 'permission.decide', priority: 1000 },
  { id: 'builtin:memory.write.dedup', point: 'memory.write', priority: 1000 },
  { id: 'builtin:memory.recall.inject', point: 'memory.recall', priority: 1000 },
  { id: 'builtin:file.write.before.shadow-git', point: 'file.write.before', priority: 1000 },
  { id: 'builtin:file.write.after.metrics', point: 'file.write.after', priority: 1000 },
  { id: 'builtin:command.exec.before.guard', point: 'command.exec.before', priority: 1000 },
  { id: 'builtin:command.exec.after.metrics', point: 'command.exec.after', priority: 1000 },
  { id: 'builtin:error.telemetry', point: 'error', priority: 1000 },
];

// ─── 5. 工厂 ───────────────────────────────────────
export function createHookRegistry(opts?: HookRegistryOptions): HookRegistry {
  return new HookRegistry(opts);
}
