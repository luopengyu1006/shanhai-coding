/**
 * useSkin —— 皮肤管理 hook
 *
 * - 启动时拉取皮肤列表，应用激活皮肤
 * - preview：临时注入 CSS 变量，不落库
 * - apply：写入数据库 + 应用
 * - save：保存新皮肤
 * - delete：删除皮肤
 */

import type { IpcChannel, SkinView } from '@shanhai/contracts';
import { useCallback, useEffect, useState } from 'react';
import { createWindowBridge } from '../ipc/bridge.ts';
import {
  applySkinState,
  clearSkinTokens,
  generateSkinId,
  type SkinState,
  writeActiveSkinId,
} from '../lib/skin.ts';

function invoke<T>(
  channel: IpcChannel,
  params: unknown,
): Promise<{ ok: true; result: T } | { ok: false; error: string }> {
  const api = createWindowBridge();
  if (!api) return Promise.resolve({ ok: false, error: 'bridge not available (not in Electron)' });
  const rid = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  return api.invoke(channel, params, rid).then((env) => {
    if (env.ok) return { ok: true as const, result: env.result as T };
    const msg = env.error as { userMessage?: string; message?: string } | undefined;
    return { ok: false as const, error: msg?.userMessage ?? msg?.message ?? 'unknown error' };
  });
}

export function useSkin() {
  const [skins, setSkins] = useState<SkinView[]>([]);
  const [skinState, setSkinState] = useState<SkinState>({
    mode: 'none',
    skinId: null,
    name: null,
    tokens: {},
  });
  const [loading, setLoading] = useState(true);

  // 启动时拉取皮肤列表 + 应用激活皮肤
  useEffect(() => {
    void (async () => {
      const res = await invoke<{ skins: SkinView[] }>('shanhai.skin.list', {});
      if (res.ok) {
        setSkins(res.result.skins);
        const active =
          res.result.skins.find((s) => s.isActive) ?? res.result.skins.find((s) => s.isDefault);
        if (active) {
          setSkinState({
            mode: 'active',
            skinId: active.id,
            name: active.name,
            tokens: active.tokens,
          });
          applySkinState({
            mode: 'active',
            skinId: active.id,
            name: active.name,
            tokens: active.tokens,
          });
          writeActiveSkinId(active.id);
        }
      }
      setLoading(false);
    })();
  }, []);

  const refresh = useCallback(async () => {
    const res = await invoke<{ skins: SkinView[] }>('shanhai.skin.list', {});
    if (res.ok) setSkins(res.result.skins);
  }, []);

  const previewSkin = useCallback((skinId: string, tokens: Record<string, string>) => {
    setSkinState({ mode: 'preview', skinId, name: null, tokens });
    applySkinState({ mode: 'preview', skinId, name: null, tokens });
  }, []);

  const cancelPreview = useCallback(() => {
    // 回到 active 态或 none
    const active = skins.find((s) => s.isActive);
    if (active) {
      setSkinState({ mode: 'active', skinId: active.id, name: active.name, tokens: active.tokens });
      applySkinState({
        mode: 'active',
        skinId: active.id,
        name: active.name,
        tokens: active.tokens,
      });
    } else {
      clearSkinTokens();
      setSkinState({ mode: 'none', skinId: null, name: null, tokens: {} });
      applySkinState({ mode: 'none', skinId: null, name: null, tokens: {} });
      writeActiveSkinId(null);
    }
  }, [skins]);

  const applySkin = useCallback(
    async (skinId: string) => {
      await invoke('shanhai.skin.setActive', { id: skinId });
      const skin = skins.find((s) => s.id === skinId);
      if (skin) {
        setSkinState({ mode: 'active', skinId, name: skin.name, tokens: skin.tokens });
        applySkinState({ mode: 'active', skinId, name: skin.name, tokens: skin.tokens });
        writeActiveSkinId(skinId);
      }
      await refresh();
    },
    [skins, refresh],
  );

  const saveSkin = useCallback(
    async (
      name: string,
      tokens: Record<string, string>,
      description?: string,
      opts?: { id?: string; source?: string },
    ) => {
      const id = opts?.id ?? generateSkinId();
      const res = await invoke<{ skin: SkinView }>('shanhai.skin.save', {
        id,
        name,
        description,
        source: opts?.source ?? 'ai-generated',
        tokens,
      });
      if (res.ok) {
        await refresh();
        return { skin: res.result.skin };
      }
      return { error: res.error };
    },
    [refresh],
  );

  const deleteSkin = useCallback(
    async (skinId: string) => {
      await invoke('shanhai.skin.delete', { id: skinId });
      // 如果删除的是当前激活的皮肤，回退到默认
      if (skinState.skinId === skinId) {
        clearSkinTokens();
        setSkinState({ mode: 'none', skinId: null, name: null, tokens: {} });
        writeActiveSkinId(null);
      }
      await refresh();
    },
    [skinState.skinId, refresh],
  );

  const resetToDefault = useCallback(async () => {
    await invoke('shanhai.skin.reset', {});
    clearSkinTokens();
    setSkinState({ mode: 'none', skinId: null, name: null, tokens: {} });
    writeActiveSkinId(null);
    await refresh();
  }, [refresh]);

  return {
    skins,
    skinState,
    loading,
    refresh,
    previewSkin,
    cancelPreview,
    applySkin,
    saveSkin,
    deleteSkin,
    resetToDefault,
  };
}
