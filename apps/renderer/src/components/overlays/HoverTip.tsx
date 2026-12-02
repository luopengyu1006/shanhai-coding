// ============================================================================
// overlays/HoverTip.tsx
// 悬浮提示浮层（替换原生 title=）· 烛照篇
//
// 设计目标：
//   ① 响应快 —— 由调用方控制极短的悬浮延迟（见 SessionList 的 HOVER_TIP_DELAY_MS，
//      远低于原生 title 的约 1s），移出即消失。
//   ② 高斯透明 —— 半透明玄夜底 + backdrop-filter 模糊 / 增彩，
//      样式与令牌见 styles/overlays.css 的 .zh-hover-tip。
//   ③ 不被裁剪 —— portal 到 body，避开侧栏 .zh-sidebar-body 的 overflow 裁剪
//      与祖先 stacking context（与 SettingsDialog 同一范式）。
//
// 位置策略：fixed + 触发元素实时视口矩形；上方空间不足时翻转到下方，横向按
// 实测宽高对齐锚点中心并夹紧在视口内。
// ============================================================================

import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type HoverTipPlacement = 'top' | 'bottom' | 'right';

export interface HoverTipProps {
  /** 触发元素；null = 关闭浮层 */
  anchor: HTMLElement | null;
  /** 首选位置；空间不足时翻转到另一侧。默认 top */
  placement?: HoverTipPlacement;
  /** 浮层内容（调用方自行组织排版层级） */
  children: ReactNode;
}

/** 触发元素与浮层之间的间距 */
const TIP_GAP = 8;
/** 浮层距视口边缘的最小留白 */
const VIEWPORT_PAD = 8;

interface TipPosition {
  left: number;
  top: number;
  side: HoverTipPlacement;
}

function samePosition(a: TipPosition | null, b: TipPosition): boolean {
  return a !== null && a.left === b.left && a.top === b.top && a.side === b.side;
}

/**
 * 计算浮层坐标（纯 left/top —— transform 留给入场动画）。
 * 浮层首帧刚挂载、尚未完成布局，宽高为 0，此时按锚点上沿定位；
 * 随后的 layout effect 会用真实宽高再测一次。
 */
function computePosition(
  anchorRect: DOMRect,
  placement: HoverTipPlacement,
  width: number,
  height: number,
): TipPosition {
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  if (placement === 'right') {
    // 右侧：左边缘贴锚点右沿 + 间距，垂直居中对齐锚点，夹紧视口
    const left = Math.min(
      anchorRect.right + TIP_GAP,
      Math.max(VIEWPORT_PAD, vw - VIEWPORT_PAD - width),
    );
    const top = Math.min(
      Math.max(anchorRect.top + anchorRect.height / 2 - height / 2, VIEWPORT_PAD),
      Math.max(VIEWPORT_PAD, vh - VIEWPORT_PAD - height),
    );
    return { left, top, side: 'right' };
  }

  // 水平：与锚点中心对齐，并夹紧在视口内
  const left = Math.min(
    Math.max(anchorRect.left + anchorRect.width / 2 - width / 2, VIEWPORT_PAD),
    Math.max(VIEWPORT_PAD, vw - VIEWPORT_PAD - width),
  );
  // 垂直：top 侧底边贴锚点上沿，bottom 侧顶边贴锚点下沿
  const gapTop = anchorRect.top - TIP_GAP;
  const gapBottom = anchorRect.bottom + TIP_GAP;
  const flip =
    placement === 'top' &&
    gapTop - height < VIEWPORT_PAD &&
    gapBottom + height <= vh - VIEWPORT_PAD;
  const side = flip ? 'bottom' : placement;
  const top =
    side === 'top'
      ? Math.max(VIEWPORT_PAD, gapTop - height)
      : Math.min(gapBottom, Math.max(VIEWPORT_PAD, vh - VIEWPORT_PAD - height));
  return { left, top, side };
}

export function HoverTip({ anchor, placement = 'top', children }: HoverTipProps): ReactNode {
  const tipRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<TipPosition | null>(null);

  const measure = useCallback((): void => {
    if (!anchor) return;
    const el = tipRef.current;
    // 浮层尚未挂载（首帧）：先用 0 宽高占位，待布局完成后再量一次
    const next = computePosition(
      anchor.getBoundingClientRect(),
      placement,
      el?.offsetWidth ?? 0,
      el?.offsetHeight ?? 0,
    );
    // 只有真正变化才 setState，避免「测量 → 重渲染 → 测量」死循环
    setPos((prev) => (samePosition(prev, next) ? prev : next));
  }, [anchor, placement]);

  // 每次提交后重算：覆盖首帧宽高补测 + 浮层内容变化导致的尺寸变化
  useLayoutEffect(measure);

  // 跟随视口变化：resize + 任意滚动容器（capture=true 覆盖侧栏自身滚动）
  useLayoutEffect(() => {
    if (!anchor) return;
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [measure, anchor]);

  if (!anchor) return null;

  const tipNode = (
    <div
      ref={tipRef}
      role="tooltip"
      className="zh-hover-tip"
      data-side={pos?.side ?? placement}
      style={pos ? { left: pos.left, top: pos.top } : undefined}
    >
      {children}
    </div>
  );

  const portalRoot = typeof document !== 'undefined' ? document.body : null;
  return portalRoot ? createPortal(tipNode, portalRoot) : tipNode;
}
