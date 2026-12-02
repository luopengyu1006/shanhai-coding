/**
 * SkinPanel —— 皮肤管理面板（设置弹窗内）
 *
 * - 色卡列表：浏览已保存皮肤
 * - 生成输入框：描述风格 → 调 generate_skin → 保存
 * - 预览/应用/删除操作
 */

import type { SkinView } from '@shanhai/contracts';
import type { ReactNode } from 'react';
import { useRef, useState } from 'react';
import { useSkin } from '../../hooks/use-skin.ts';
import { getSkinPreviewColors } from '../../lib/skin.ts';

export function SkinPanel(): ReactNode {
  const {
    skins,
    skinState,
    loading,
    refresh,
    previewSkin,
    applySkin,
    saveSkin,
    deleteSkin,
    resetToDefault,
  } = useSkin();
  const [genInput, setGenInput] = useState('');
  const [genStatus, setGenStatus] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setGenStatus(`导入 ${file.name}…`);
    try {
      const text = await file.text();
      const data = JSON.parse(text) as {
        id?: string;
        name: string;
        description?: string;
        source?: string;
        tokens: Record<string, string>;
      };
      if (!data.name || !data.tokens || Object.keys(data.tokens).length === 0) {
        setGenStatus('JSON 格式错误：缺少 name 或 tokens');
        return;
      }
      const result = await saveSkin(data.name, data.tokens, data.description, {
        ...(data.id ? { id: data.id } : {}),
        source: data.source ?? 'user-imported',
      });
      if ('skin' in result) {
        setGenStatus(`已导入：${result.skin.name}`);
        await refresh();
      } else {
        setGenStatus(`导入失败：${result.error}`);
      }
    } catch {
      setGenStatus('JSON 格式错误');
    }
    // 重置 input 以便重复选同一文件
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleManualSave = async () => {
    if (!genInput.trim()) return;
    setGenStatus('解析 token JSON…');
    try {
      const tokens = JSON.parse(genInput) as Record<string, string>;
      if (typeof tokens !== 'object' || Object.keys(tokens).length === 0) {
        setGenStatus('token JSON 为空');
        return;
      }
      const result = await saveSkin('自定义皮肤', tokens);
      if ('skin' in result) {
        setGenStatus(`已保存：${result.skin.name}`);
        setGenInput('');
        await refresh();
      } else {
        setGenStatus(`保存失败：${result.error}`);
      }
    } catch {
      setGenStatus('JSON 格式错误');
    }
  };

  return (
    <div className="skin-panel">
      <div className="skin-panel__section">
        <div className="skin-panel__eyebrow">已保存皮肤</div>
        {loading ? (
          <div className="skin-panel__loading">加载中…</div>
        ) : skins.length === 0 ? (
          <div className="skin-panel__empty">
            暂无保存的皮肤。在对话中让 AI 生成，或从下方导入 JSON 文件。
          </div>
        ) : (
          <div className="skin-panel__grid">
            {skins.map((skin) => (
              <SkinCard
                key={skin.id}
                skin={skin}
                isActive={skinState.mode === 'active' && skinState.skinId === skin.id}
                isPreview={skinState.mode === 'preview' && skinState.skinId === skin.id}
                onPreview={() => previewSkin(skin.id, skin.tokens)}
                onApply={() => void applySkin(skin.id)}
                onDelete={() => void deleteSkin(skin.id)}
              />
            ))}
          </div>
        )}
      </div>

      <div className="skin-panel__section">
        <div className="skin-panel__eyebrow">导入 / 手动保存</div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          className="skin-panel__file-input"
          onChange={handleFileImport}
        />
        <textarea
          className="skin-panel__textarea"
          placeholder='粘贴 token JSON，例如：{"--zh-bg":"#0a0a0f","--zh-vermilion":"#00f5ff"}'
          value={genInput}
          onChange={(e) => setGenInput(e.target.value)}
          rows={4}
        />
        <div className="skin-panel__actions">
          <button type="button" className="zh-seal zh-seal--sm" onClick={handleManualSave}>
            保存
          </button>
          <button
            type="button"
            className="zh-ghost zh-ghost--sm"
            onClick={() => fileInputRef.current?.click()}
          >
            导入文件
          </button>
        </div>
        {genStatus && <div className="skin-panel__status">{genStatus}</div>}
      </div>

      <div className="skin-panel__section">
        <button
          type="button"
          className="zh-ghost zh-ghost--sm skin-panel__reset"
          onClick={() => void resetToDefault()}
        >
          重置为默认皮肤
        </button>
      </div>
    </div>
  );
}

interface SkinCardProps {
  skin: SkinView;
  isActive: boolean;
  isPreview: boolean;
  onPreview: () => void;
  onApply: () => void;
  onDelete: () => void;
}

function SkinCard({
  skin,
  isActive,
  isPreview,
  onPreview,
  onApply,
  onDelete,
}: SkinCardProps): ReactNode {
  const colors = getSkinPreviewColors(skin.tokens);
  return (
    <div
      className={`skin-card ${isActive ? 'skin-card--active' : ''} ${isPreview ? 'skin-card--preview' : ''}`}
    >
      <div className="skin-card__colors">
        {colors.map((c) => (
          <div key={c} className="skin-card__color" style={{ background: c }} />
        ))}
      </div>
      <div className="skin-card__info">
        <div className="skin-card__name">{skin.name}</div>
        <div className="skin-card__meta">
          {skin.source === 'builtin' ? '内置' : skin.source === 'ai-generated' ? 'AI 生成' : '导入'}
        </div>
      </div>
      <div className="skin-card__actions">
        {isPreview ? (
          <>
            <button type="button" className="zh-seal zh-seal--sm" onClick={onApply}>
              应用
            </button>
            <button type="button" className="zh-ghost zh-ghost--sm" onClick={onPreview}>
              预览
            </button>
          </>
        ) : (
          <>
            <button type="button" className="zh-ghost zh-ghost--sm" onClick={onPreview}>
              预览
            </button>
            <button
              type="button"
              className="zh-seal zh-seal--sm"
              onClick={onApply}
              disabled={isActive}
            >
              应用
            </button>
          </>
        )}
        <button type="button" className="zh-ghost zh-ghost--sm zh-ghost--danger" onClick={onDelete}>
          删除
        </button>
      </div>
    </div>
  );
}
