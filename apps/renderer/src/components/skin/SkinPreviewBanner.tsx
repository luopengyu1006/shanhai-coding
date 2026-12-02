/**
 * SkinPreviewBanner —— 预览态顶部横幅
 *
 * 预览生效时显示"预览中·未保存"横幅，带调整/保存/取消按钮。
 */
import type { ReactNode } from 'react';
import { useSkin } from '../../hooks/use-skin.ts';

export function SkinPreviewBanner({ onSave }: { onSave: () => void }): ReactNode {
  const { skinState, cancelPreview } = useSkin();
  if (skinState.mode !== 'preview') return null;

  return (
    <div className="skin-preview-banner">
      <span className="skin-preview-banner__text">
        预览中：{skinState.skinId ? `皮肤 ${skinState.skinId.slice(0, 12)}…` : '未命名'} · 未保存
      </span>
      <div className="skin-preview-banner__actions">
        <button type="button" className="zh-seal zh-seal--sm" onClick={onSave}>
          保存
        </button>
        <button type="button" className="zh-ghost zh-ghost--sm" onClick={cancelPreview}>
          取消
        </button>
      </div>
    </div>
  );
}
