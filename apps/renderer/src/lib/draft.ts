/**
 * draft.ts — 输入框草稿持久化（renderer 端）
 *
 *  §P2-A：解决「+ 新建」点击立刻清空输入区后，把用户未发送的内容丢掉的问题。
 *    当 activeSessionId === null（新建态）→ key = `__unbound`；
 *    实际选中某条历史 session → key = sid。
 *    切换时由父组件用 `key={draftKey}` remount InputBox，触发 useState(initialDraft)。
 *
 *  设计要点：
 *    ① 纯函数 + try/catch（localStorage 可能被禁用 / 超额 / 抛）
 *    ② SSR-safe：typeof window === 'undefined' → 返 default
 *    ③ key 用 namespace 前缀 `shanhai:draft:` 防与其它 storage 冲突
 *    ④ throttle 由 InputBox 自行处理（不在本模块做，避免重复节流）
 */

const DRAFT_PREFIX = 'shanhai:draft:';
/** §P2-C2 — 上一次激活的 sessionId（renderer 重启 / 刷新时恢复激活用） */
const LAST_ACTIVE_KEY = 'shanhai:lastActiveSessionId';
/** 当 activeSessionId === null 时使用的兜底 key */
export const DRAFT_UNBOUND_KEY = '__unbound';

/** §P2-C2 — 读最近一次激活的 sessionId */
export function getLastActiveSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(LAST_ACTIVE_KEY);
  } catch {
    return null;
  }
}

/** §P2-C2 — 写最近激活的 sessionId */
export function setLastActiveSessionId(sid: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!sid || sid.length === 0) {
      window.localStorage.removeItem(LAST_ACTIVE_KEY);
      return;
    }
    window.localStorage.setItem(LAST_ACTIVE_KEY, sid);
  } catch {
    // swallow
  }
}

function fullKey(persistKey: string): string {
  return `${DRAFT_PREFIX}${persistKey}`;
}

/**
 * 读草稿；无 / 异常 → ''。
 *
 * @param persistKey 草稿命名空间（sessionId 或 DRAFT_UNBOUND_KEY）
 */
export function loadDraft(persistKey: string): string {
  if (typeof window === 'undefined') return '';
  if (!persistKey || persistKey.length === 0) return '';
  try {
    const raw = window.localStorage.getItem(fullKey(persistKey));
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

/**
 * 写草稿；超出 / 异常静默吞掉（不影响 UI）。
 *
 *  内容为空 → 视为删除该 key（避免 storate 长期累积）。
 */
export function saveDraft(persistKey: string, text: string): void {
  if (typeof window === 'undefined') return;
  if (!persistKey || persistKey.length === 0) return;
  try {
    const k = fullKey(persistKey);
    if (!text || text.length === 0) {
      window.localStorage.removeItem(k);
      return;
    }
    window.localStorage.setItem(k, text);
  } catch {
    // swallow: quota / private mode / SecurityError
  }
}

/**
 * 清草稿。
 */
export function clearDraft(persistKey: string): void {
  if (typeof window === 'undefined') return;
  if (!persistKey || persistKey.length === 0) return;
  try {
    window.localStorage.removeItem(fullKey(persistKey));
  } catch {
    // swallow
  }
}

/**
 * 根据当前 activeSessionId 计算 InputBox 应该使用的 persistKey。
 *   - sid 非空 → 全局唯一字符串（hash 简化为 sid 本身）
 *   - sid 为 null → DRAFT_UNBOUND_KEY
 */
export function draftKeyFor(activeSessionId: string | null | undefined): string {
  return activeSessionId && activeSessionId.length > 0 ? activeSessionId : DRAFT_UNBOUND_KEY;
}
