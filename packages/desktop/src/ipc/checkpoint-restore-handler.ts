/**
 * §19 M5-04 Desktop equivalent wiring — checkpoint_restore 工具执行后的索引失效 hook
 *
 * 与 CLI 端 §42 完全镜像：
 *   - `tool.call.started` → 记录 toolNameByCallId[toolCallId] = name
 *   - `tool.call.completed` + name === 'checkpoint_restore' + executed=true → 调
 *     `rt.onCheckpointRestore(projectKey, restoredPaths)`
 *
 * §11.5 安全性：restore 默认 dryRun=true → executed=false，不动索引；
 *   只在显式 confirm=true 才触发 onCheckpointRestore。
 *
 * §0.1 硬规则 10：失败不阻塞主流程；hook 抛错仅 stderr 记录。
 *
 * §0.4 显式失败：Result 信封异常不静默通过（tryParseRestoreResult 任何不匹配返 null）。
 */
import type { AgentEvent } from '@shanhai/contracts';
import type { RuntimeHandle } from '../runtime/runtime-bootstrap.ts';

// §19 M5-04：desktop 端固定 projectKey='default'
//   （与 CLI 端 §42 一致；多 session 时由上层 RuntimeHandle 装配层注入 projectKey）
export const DESKTOP_DEFAULT_PROJECT_KEY = 'default';

/**
 * 解析 checkpoint_restore 工具的 result.text（与 CLI 同型）。
 *
 * ToolPipeline.stringifyResult(value) 会 JSON.stringify 整个 Result 信封，
 *   外层是 {kind:'inline', text: JSON}；text 是 JSON 字符串，结构为
 *   {ok:true, value:{checkpointId, restoredPaths, failedPaths, dryRun, executed}}。
 *   我们只关心 executed 字段；其它字段类型 / 缺失都走「不触发」（§0.4 显式失败）。
 */
export interface ParsedRestoreResult {
  executed: boolean;
  restoredPaths?: unknown;
}

export function tryParseRestoreResult(
  result: { kind: string; text?: string; [k: string]: unknown } | unknown,
): ParsedRestoreResult | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as { kind?: string; text?: string };
  if (r.kind !== 'inline' || typeof r.text !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as { ok?: boolean; value?: { executed?: unknown; restoredPaths?: unknown } };
  if (obj.ok !== true) return null;
  const value = obj.value;
  if (!value || typeof value !== 'object') return null;
  if (typeof value.executed !== 'boolean') return null;
  return {
    executed: value.executed,
    restoredPaths: value.restoredPaths,
  };
}

/**
 * §19 M5-04 Desktop wiring：tool.call.completed 的 checkpoint_restore 分支处理
 *
 * 仅 executed=true 触发 rt.onCheckpointRestore；其余全部静默返回（§0.4 显式失败）。
 */
export function handleCheckpointRestoreCompleted(
  rt: RuntimeHandle,
  toolNameByCallId: Map<string, string>,
  ev: AgentEvent,
  opts: {
    projectKey?: string;
    logger?: (line: string) => void;
  } = {},
): void {
  if (ev.kind !== 'tool.call.completed') return;
  const name = toolNameByCallId.get(ev.toolCallId);
  if (name !== 'checkpoint_restore') return;
  const parsed = tryParseRestoreResult(ev.result);
  if (parsed === null) return;
  if (parsed.executed !== true) return;
  const restoredPaths = Array.isArray(parsed.restoredPaths)
    ? (parsed.restoredPaths as unknown[]).filter((p): p is string => typeof p === 'string')
    : [];
  const projectKey = opts.projectKey ?? DESKTOP_DEFAULT_PROJECT_KEY;
  const logger = opts.logger ?? ((line) => process.stderr.write(`${line}\n`));
  void rt
    .onCheckpointRestore(projectKey, restoredPaths)
    .then((result) => {
      logger(
        `[onCheckpointRestore] project=${projectKey} deleted=${result.deletedPaths} remaining=${result.remainingChunks}`,
      );
    })
    .catch((err: unknown) => {
      logger(`[onCheckpointRestore] failed: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/**
 * §19 M5-04 Desktop wiring：完整 observer（订阅 + handleCheckpointRestoreCompleted）
 *
 * 给上层（main.ts 或 session 管理器）一行装配：
 *   const unsubscribe = wireCheckpointRestoreObserver(rt, sessionId);
 *   ...
 *   unsubscribe();
 */
export function wireCheckpointRestoreObserver(
  rt: RuntimeHandle,
  sessionId: import('@shanhai/contracts').SessionId,
  opts: {
    projectKey?: string;
    logger?: (line: string) => void;
  } = {},
): () => void {
  const toolNameByCallId = new Map<string, string>();
  const handler = (ev: AgentEvent): void => {
    if (ev.kind === 'tool.call.started') {
      toolNameByCallId.set(ev.toolCallId, ev.name);
      return;
    }
    handleCheckpointRestoreCompleted(rt, toolNameByCallId, ev, opts);
  };
  // §34.4.2 Phase 4 P0 / L5.4a（v1.75）/ ADR-0067：caller 改走 pool.subscribe
  //   （RuntimePool.subscribe 真接 orchestrator.subscribe；L5.4b utilityProcess
  //   真进程化时由 MultiInstancePool 自动按 subPool 转发）
  return rt.pool.subscribe(sessionId, handler);
}

/**
 * §19 M5-04 Desktop wiring：导出关键 helpers 供 unit test 校验
 *   * tryParseRestoreResult — Result<T> 信封解析边界
 *   * handleCheckpointRestoreCompleted — checkpoint_restore 触发 onCheckpointRestore 的边界
 *   * wireCheckpointRestoreObserver — 完整 observer 装配的边界
 *   放到本文件末尾以确保 TDZ 顺序
 */
export const _testables = {
  tryParseRestoreResult,
  handleCheckpointRestoreCompleted,
  wireCheckpointRestoreObserver,
};
