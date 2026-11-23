// ============================================================================
// use-stick-to-bottom — 对话流「贴底跟随」滚动
//
// 背景（真实问题）：
//   改动前整个 renderer **没有任何滚动管理**（scrollTop / scrollIntoView 全仓库
//   零命中）。.zh-messages 是唯一滚动容器，于是：
//     1) 流式输出时新内容从下面冒出来，用户正在读的思考被顶走；
//     2) 切会话时容器是同一个 DOM 节点，scrollTop 保留在切换前的像素位置
//        → 切过去停在中间/空白处，必须手动下拉。
//
// 设计要点：
//   - **只在用户本来就贴着底部时才跟随**（isPinned）。用户上滚阅读时绝不抢滚动，
//     否则等于换个形式重现「内容一直动」的问题。
//   - 切会话（resetKey 变）时**强制**回到底部并重新 pin —— 切会话是明确的
//     「我要看这条会话的最新状态」意图。
//   - 首个挂载同样强制回到底部。
//
// 为什么用 ResizeObserver 观察子元素，而不是 props 派生的 contentKey：
//   流式输出时 text.delta / reasoning.delta 持续增长，但「消息条数 / run 条数」
//   都不变 —— 任何基于数量的签名都测不到内容变高。观察子元素高度变化能覆盖
//   所有撑高来源：流式文本、思考折叠块展开、图片加载完、代码块渲染。
//
// 纯函数 isPinnedToBottom 单独导出，便于在 node 环境（无 jsdom）下做单测。
// ============================================================================

import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** 判定「贴底」的容差（px）。留一点余量，避免亚像素抖动导致 pin 状态反复横跳。 */
export const PIN_THRESHOLD_PX = 48;

/**
 * 纯函数：当前滚动位置是否贴着底部。
 * @param scrollTop    当前滚动偏移
 * @param scrollHeight 容器内容总高
 * @param clientHeight 容器可视高度
 * @param threshold   容差（px）
 */
export function isPinnedToBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  threshold: number = PIN_THRESHOLD_PX,
): boolean {
  // 内容还没超过容器高度 → 天然贴底
  if (scrollHeight <= clientHeight) return true;
  const distanceToBottom = scrollHeight - scrollTop - clientHeight;
  return distanceToBottom <= threshold;
}

// SSR / 静态渲染环境下 useLayoutEffect 会告警且无意义 → 退到 useEffect。
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export interface UseStickToBottomResult {
  /** 当前是否处于「贴底跟随」状态（false = 用户上滚了，不要自动跟随） */
  pinned: boolean;
  /** 手动滚到底部并恢复跟随 */
  scrollToBottom: (smooth?: boolean) => void;
}

/**
 * @param containerRef 滚动容器（.zh-messages）
 * @param resetKey     会话标识：变了 = 切会话 → 强制回到底部
 */
export function useStickToBottom<T extends HTMLElement>(
  containerRef: RefObject<T | null>,
  resetKey: string | number | null,
): UseStickToBottomResult {
  // pin 状态放 ref：scroll 事件里要同步更新，走 state 会带来额外渲染。
  // pinnedState 只是给外部（"回到底部"按钮显隐）看的镜像。
  const pinnedRef = useRef(true);
  const [pinnedState, setPinnedState] = useState(true);
  const didMountRef = useRef(false);
  const prevResetKeyRef = useRef<string | number | null>(resetKey);

  const setPinned = useCallback((pinned: boolean): void => {
    if (pinnedRef.current === pinned) return;
    pinnedRef.current = pinned;
    setPinnedState(pinned);
  }, []);

  const scrollToBottom = useCallback(
    (smooth = false): void => {
      const el = containerRef.current;
      if (!el) return;
      pinnedRef.current = true;
      setPinnedState(true);
      if (smooth && typeof el.scrollTo === 'function') {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        return;
      }
      el.scrollTop = el.scrollHeight;
    },
    [containerRef],
  );

  // 监听用户滚动 → 更新 pin 状态（用户上滚 = 停止跟随；滚回底部 = 恢复跟随）
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const onScroll = (): void => {
      setPinned(isPinnedToBottom(el.scrollTop, el.scrollHeight, el.clientHeight));
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [containerRef, setPinned]);

  // 观察子元素高度变化 → 内容变高时按需跟随。
  //   ResizeObserver 观察每个直接子元素；容器 childList 变化（新消息/新气泡）时
  //   重新订阅（MutationObserver）。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    if (typeof ResizeObserver === 'undefined') return undefined;

    const ro = new ResizeObserver(() => {
      // 用户本来就贴底 → 跟随新内容；否则不动（绝不抢滚动）
      if (pinnedRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });

    const observeChildren = (): void => {
      ro.disconnect();
      for (const child of Array.from(el.children)) {
        ro.observe(child);
      }
    };
    observeChildren();

    const mo =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(observeChildren) : null;
    if (mo) {
      mo.observe(el, { childList: true });
    }
    return () => {
      ro.disconnect();
      mo?.disconnect();
    };
  }, [containerRef]);

  // 切会话 → 强制回到底部并重新 pin。
  useIsomorphicLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const switched = !didMountRef.current || prevResetKeyRef.current !== resetKey;
    didMountRef.current = true;
    prevResetKeyRef.current = resetKey;
    if (switched) {
      pinnedRef.current = true;
      setPinnedState(true);
      el.scrollTop = el.scrollHeight;
    }
  }, [resetKey, containerRef, setPinnedState]);

  return { pinned: pinnedState, scrollToBottom };
}
