/**
 * 皮肤系统 —— renderer 端 CSS 变量注入 + 状态管理
 *
 * - applySkin：向 :root 注入 CSS 变量（inline style，优先级最高）
 * - clearSkin：清除自定义皮肤变量（回退到 tokens.css 内置值）
 * - 预览态：临时注入不落库；取消即清除
 */

export type SkinMode = 'active' | 'preview' | 'none';

export interface SkinState {
  mode: SkinMode;
  skinId: string | null;
  name: string | null;
  tokens: Record<string, string>;
}

const SKIN_STORAGE_KEY = 'shanhai.activeSkin';

/** 注入 CSS 变量到 :root（inline style，优先级高于 tokens.css） */
export function applySkinTokens(tokens: Record<string, string>): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  for (const [key, value] of Object.entries(tokens)) {
    root.style.setProperty(key, value);
  }
}

/** 清除所有自定义皮肤变量（回退到 tokens.css 内置值） */
const ZH_TOKEN_PREFIX = '--zh-';
export function clearSkinTokens(): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  // 收集所有被 inline style 设置的 --zh-* 变量并清除
  const style = root.style;
  const toRemove: string[] = [];
  for (let i = 0; i < style.length; i++) {
    const prop = style[i];
    if (prop?.startsWith(ZH_TOKEN_PREFIX)) {
      toRemove.push(prop);
    }
  }
  for (const prop of toRemove) {
    style.removeProperty(prop);
  }
}

/** 应用皮肤到 DOM */
export function applySkinState(state: SkinState): void {
  if (state.mode === 'preview' || state.mode === 'active') {
    applySkinTokens(state.tokens);
    if (state.mode === 'preview') {
      document.documentElement.setAttribute('data-skin-preview', state.skinId ?? '');
    } else {
      document.documentElement.removeAttribute('data-skin-preview');
    }
  } else {
    clearSkinTokens();
    document.documentElement.removeAttribute('data-skin-preview');
  }
}

/** 生成皮肤 ID */
export function generateSkinId(): string {
  const a = new Uint8Array(8);
  if (typeof globalThis.crypto !== 'undefined') {
    globalThis.crypto.getRandomValues(a);
  } else {
    for (let i = 0; i < 8; i += 1) a[i] = Math.floor(Math.random() * 256);
  }
  let s = '';
  for (let i = 0; i < 8; i += 1) s += (a[i] ?? 0).toString(16).padStart(2, '0');
  return `skin-${s}`;
}

/** 从 localStorage 读取上次激活的皮肤 ID */
export function readActiveSkinId(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(SKIN_STORAGE_KEY);
}

/** 持久化激活皮肤 ID */
export function writeActiveSkinId(id: string | null): void {
  if (typeof window === 'undefined') return;
  if (id) {
    window.localStorage.setItem(SKIN_STORAGE_KEY, id);
  } else {
    window.localStorage.removeItem(SKIN_STORAGE_KEY);
  }
}

/** 取皮肤色卡预览用的 4 个核心色 */
export function getSkinPreviewColors(tokens: Record<string, string>): string[] {
  return [
    tokens['--zh-bg'] ?? '#0b0c10',
    tokens['--zh-vermilion'] ?? '#e23b2b',
    tokens['--zh-ink'] ?? '#ece4d2',
    tokens['--zh-bronze'] ?? '#b08a55',
  ];
}
