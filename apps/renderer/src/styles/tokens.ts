/**
 * design tokens — 运行时镜像
 * 与 styles/tokens.css 保持同步；任何运行时需要 token（图表色、动效时长等）都从此处导入。
 * 严禁在 TS 代码中硬编码颜色或间距字面量。
 */

export const colors = {
  bg: {
    base: '#0d0f14',
    elevated: '#14171f',
    raised: '#1c1f29',
    overlay: '#232633',
  },
  vermilion: {
    base: '#d24b3a',
    hover: '#c0392b',
    soft: 'rgba(210, 75, 58, 0.16)',
    glow: 'rgba(210, 75, 58, 0.32)',
  },
  jade: {
    base: '#4a8d8a',
    soft: 'rgba(74, 141, 138, 0.18)',
  },
  ink: {
    base: '#e8e2d5',
    soft: '#b5b0a4',
    mute: '#75716a',
    dim: '#4a4742',
  },
  state: {
    ok: '#6bbf6a',
    warn: '#e0a23a',
    err: '#e07a6b',
  },
} as const;

export const radii = {
  r1: 4,
  r2: 8,
  r3: 12,
  r4: 16,
  r6: 24,
  r8: 32,
} as const;

export const spacing = {
  s1: 4,
  s2: 8,
  s3: 12,
  s4: 16,
  s5: 20,
  s6: 24,
  s8: 32,
} as const;

export const columns = {
  left: 240,
  right: 280,
  collapsed: 56,
} as const;

export const motion = {
  fast: 150,
  medium: 200,
  slow: 320,
} as const;

export const zIndex = {
  base: 0,
  banner: 10,
  overlay: 100,
  dialog: 200,
  toast: 300,
} as const;

export const fontFamily = {
  serif:
    '"Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", "SimSun", serif',
  sans:
    '"Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  mono:
    '"Source Han Mono SC", "JetBrains Mono", "Cascadia Code", Consolas, "Source Code Pro", monospace',
} as const;

export type ThemeName = 'dark' | 'light';

export const themes: Record<ThemeName, { name: ThemeName; label: string }> = {
  dark: { name: 'dark', label: '夜息' },
  light: { name: 'light', label: '素宣' },
};
