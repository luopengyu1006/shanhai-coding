/**
 * design tokens — 运行时镜像
 * 与 styles/tokens.css 保持同步；任何运行时需要 token（图表色、动效时长等）都从此处导入。
 * 严禁在 TS 代码中硬编码颜色或间距字面量。
 */

export const colors = {
  bg: {
    base: '#0b0c10',
    canvas: '#0e1015',
    elevated: '#14171f',
    raised: '#1c1f29',
    overlay: '#232633',
    inset: '#08090c',
  },
  vermilion: {
    base: '#e23b2b',
    strong: '#ff4d36',
    deep: '#a8291d',
    soft: 'rgba(226, 59, 43, 0.14)',
    glow: 'rgba(226, 59, 43, 0.42)',
    tint: 'rgba(226, 59, 43, 0.06)',
  },
  jade: {
    base: '#5fa49c',
    strong: '#7ec5bc',
    soft: 'rgba(95, 164, 156, 0.16)',
  },
  bronze: {
    base: '#b08a55',
    strong: '#d4af7a',
    soft: 'rgba(176, 138, 85, 0.32)',
  },
  ink: {
    base: '#ece4d2',
    soft: '#b6ad9a',
    mute: '#7a7466',
    dim: '#3a352d',
    faint: '#25221d',
  },
  state: {
    ok: '#7ec27a',
    warn: '#e0a23a',
    err: '#e57a6b',
  },
} as const;

export const radii = {
  r1: 4,
  r2: 6,
  r3: 10,
  r4: 14,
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
  left: 216,
  right: 260,
  collapsed: 52,
  topbarH: 56,
} as const;

export const motion = {
  fast: 120,
  medium: 220,
  slow: 360,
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
    '"Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", "SimSun", "Source Han Serif", "Noto Serif", serif',
  sans: '"Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  mono: '"Source Han Mono SC", "JetBrains Mono", "Cascadia Code", Consolas, "Source Code Pro", monospace',
} as const;

export type ThemeName = 'dark' | 'light';

export const themes: Record<ThemeName, { name: ThemeName; label: string }> = {
  dark: { name: 'dark', label: '夜息' },
  light: { name: 'light', label: '素宣' },
};
