/**
 * 主题切换（阶段 A.9）
 *
 * - 唯一允许操作 html[data-theme] 的地方
 * - 偏好持久化到 localStorage（key: shanhai.theme）
 * - SSR / 测试环境不读 storage，直接返回 dark
 */
import { useEffect, useState } from 'react';
import type { ThemeName } from '../styles/tokens.ts';

export const THEME_STORAGE_KEY = 'shanhai.theme';
export const DEFAULT_THEME: ThemeName = 'dark';

/** 纯函数：把存储值解析为合法主题；可在测试中直接验证。 */
export function resolveTheme(stored: string | null | undefined): ThemeName {
  if (stored === 'dark' || stored === 'light') return stored;
  return DEFAULT_THEME;
}

function readInitialTheme(): ThemeName {
  if (typeof window === 'undefined') return DEFAULT_THEME;
  return resolveTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
}

function applyTheme(theme: ThemeName): void {
  if (typeof document === 'undefined') return;
  document.documentElement.setAttribute('data-theme', theme);
}

export function useTheme(): {
  theme: ThemeName;
  setTheme: (t: ThemeName) => void;
  toggle: () => void;
} {
  const [theme, setThemeState] = useState<ThemeName>(readInitialTheme);

  useEffect(() => {
    applyTheme(theme);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    }
  }, [theme]);

  return {
    theme,
    setTheme: setThemeState,
    toggle: () => setThemeState((t) => (t === 'dark' ? 'light' : 'dark')),
  };
}
