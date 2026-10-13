/**
 * useDensity — 阶段 A.6
 * 监听窗口宽度，把当前 density 写到 <html data-density>。
 * shell.css 用 [data-density="..."] 覆盖列宽变量。
 *
 * 断点（与 shell.css 同步）：
 *   wide    ≥ 1280
 *   cozy    1024..1279
 *   compact 768..1023
 *   narrow  < 768
 */
import { useEffect, useState } from 'react';

export type Density = 'wide' | 'cozy' | 'compact' | 'narrow';

const BREAKPOINTS: ReadonlyArray<{ min: number; name: Density }> = [
  { min: 1280, name: 'wide' },
  { min: 1024, name: 'cozy' },
  { min: 768, name: 'compact' },
];

function pickDensity(width: number): Density {
  for (const bp of BREAKPOINTS) {
    if (width >= bp.min) return bp.name;
  }
  return 'narrow';
}

const STORAGE_KEY = 'shanhai.forced-density';

/** 纯函数：宽度 → density。测试用 */
export function resolveDensity(width: number, override?: Density | null): Density {
  if (override) return override;
  return pickDensity(width);
}

export interface UseDensityResult {
  density: Density;
  /** SSR / 测试环境无 window 时返回 false */
  matchMediaSupported: boolean;
}

export function useDensity(): UseDensityResult {
  const [override, _setOverride] = useState<Density | null>(() => {
    if (typeof window === 'undefined') return null;
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'wide' || stored === 'cozy' || stored === 'compact' || stored === 'narrow') {
      return stored;
    }
    return null;
  });
  const [width, setWidth] = useState<number>(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const _mql = window.matchMedia('(min-width: 1280px)');
    setWidth(window.innerWidth);
    const onChange = () => setWidth(window.innerWidth);
    // matchMedia 事件不保证 fire 内联 width 变化，统一监听 resize
    window.addEventListener('resize', onChange, { passive: true });
    return () => window.removeEventListener('resize', onChange);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const density = resolveDensity(width, override);
    document.documentElement.setAttribute('data-density', density);
    if (override) {
      window.localStorage.setItem(STORAGE_KEY, override);
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  }, [width, override]);

  return {
    density: resolveDensity(width, override),
    matchMediaSupported: typeof window !== 'undefined' && typeof window.matchMedia === 'function',
  };
}

/** 强制覆盖 density（用于 dev / 可访问性） */
export function useDensityOverride(): {
  override: Density | null;
  setOverride: (d: Density | null) => void;
} {
  const [override, setOverride] = useState<Density | null>(null);
  return { override, setOverride };
}
