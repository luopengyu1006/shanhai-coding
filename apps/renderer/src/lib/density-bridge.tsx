/**
 * DensityBridge — 阶段 A.6
 * 一个 0 渲染小组件，单纯用来在 React 树内激活 useDensity 副作用。
 * 放在 entry.tsx 中包 <StoreProvider><DensityBridge><AppPropsBootstrap/></DensityBridge></StoreProvider>。
 * 这样不需要修改 main.tsx（避免触碰工作区里其他未提交改动）。
 */
import type { ReactNode } from 'react';
import { useDensity } from './use-density.ts';

export function DensityBridge({ children }: { children?: ReactNode }): ReactNode {
  useDensity();
  return children ?? null;
}
