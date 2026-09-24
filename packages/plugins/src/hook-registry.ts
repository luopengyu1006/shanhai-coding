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
      const start = Date.now();
      const ctrl = makeHookControl({ aborted: false });
      let result: HookResult<K> | undefined;
      try {
        const _timeoutMs = this.defaultTimeoutMs;
        result = await this.runOne(reg.handler, currentPayload, ctrl);
      } catch (e) {
        // §9.7：aborted = 用户/前置 hook 主动终止 → 视为 block
        if (e && typeof e === 'object' && (e as { __hook_abort?: boolean }).__hook_abort) {
          return {
            blocked: true,
            reason: (e as Error).message,
            ...(currentPayload !== payload ? {} : {}),
          };
        }
        // 其他错误：视为 continue + 记录（不冒泡主循环）
        if (this.onTimeout) {
          this.onTimeout({
            id: reg.id,
            point,
            elapsedMs: Date.now() - start,
            at: new Date().toISOString() as IsoTimestamp,
          });
        }
        continue;
      }
      const elapsedMs = Date.now() - start;
      if (elapsedMs > this.defaultTimeoutMs && this.onTimeout) {
        this.onTimeout({
          id: reg.id,
          point,
          elapsedMs,
          at: new Date().toISOString() as IsoTimestamp,
        });
      }

      if (!result) continue;

      // §9.7：block 立即停
      if (result.action === 'block') {
        return {
          blocked: true,
          reason: result.reason,
          ...(result.userMessage ? { userMessage: result.userMessage } : {}),
        };
      }

      // §9.7：continue + payload 改写
      if (result.action === 'continue' && 'payload' in result && result.payload) {
        currentPayload = result.payload as HookPayload[K];
      }

      // §9.7：tool.call.before 的 replace 能力（仅此点可用）
      if (result.action === 'replace' && point === 'tool.call.before') {
        return {
          blocked: false,
          payload: currentPayload,
          replaced: result.result,
        };
      }
    }
    return { blocked: false, payload: currentPayload };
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

// ─── 4. 内置 hook 集合（§9.7 不可禁用）─────────────────
export const BUILTIN_HOOKS: ReadonlyArray<{
  id: string;
  point: HookPoint;
  priority: number;
}> = [
  { id: 'builtin:guard.permission', point: 'permission.request', priority: 1000 },
  { id: 'builtin:shadow-git.file', point: 'file.write.before', priority: 1000 },
  { id: 'builtin:secret.redact', point: 'llm.request.before', priority: 1000 },
  { id: 'builtin:token.meter', point: 'llm.response.after', priority: 1000 },
  { id: 'builtin:event.persist.tool', point: 'tool.call.after', priority: 1000 },
  { id: 'builtin:event.persist.tool.error', point: 'tool.call.error', priority: 1000 },
  { id: 'builtin:event.persist.run', point: 'run.end', priority: 1000 },
];

// ─── 5. 工厂 ───────────────────────────────────────
export function createHookRegistry(opts?: HookRegistryOptions): HookRegistry {
  return new HookRegistry(opts);
}
