/**
 * deep-equal.ts — 深比较工具（§P1-F）
 *
 *  useXxxStore(selector) 默认 Object.is 浅比较；store dispatch 后引用必变，
 *  selector 派生的对象/数组也会每次新引用 → React 必重渲染。
 *  useDeepEqualSelector 在 useSyncExternalStore 上加一层"派生值深比较"：
 *  派生结果与上次一致时不触发 re-render（用 ref 缓存上次值）。
 *
 *  限制：
 *    - 深比较 O(n)：selector 派生结果不宜过大（>1k 元素走慢路径）
 *    - 不支持循环引用（renderer store 全是 plain JSON，不存在）
 *    - 不支持 Date / RegExp / Map / Set（plain JSON 也不存在）
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!isObjectLike(a) || !isObjectLike(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return arraysEqual(a, b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  return objectsEqual(a as Record<string, unknown>, b as Record<string, unknown>);
}

function isObjectLike(v: unknown): v is object {
  return typeof v === 'object' && v !== null;
}

function arraysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!deepEqual(a[i], b[i])) return false;
  }
  return true;
}

function objectsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}
