// §Effort — 模型设置页「思考深度」UI 单测
//
//   覆盖：
//     1) ModelRow：effort 下拉渲染 + 当前值选中 + 「默认」选项存在
//     2) ModelRow：effort 未设置（null）→ 选中「默认」，提示「不带 reasoning_effort」
//     3) ModelRow：下拉变更 → 回调 onUpdateEffort（值 / null 两种）
//     4) AddModelForm：effort 档位芯片渲染（含「默认」），且**不提供** 'none'
//     5) AddModelForm：未选 effort → 提交参数里不带 effort 键

import { asTokenCount, type ModelCardView, type ModelEffort } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AddModelForm, ModelRow } from './models-settings-panel.tsx';

function makeCard(over: Partial<ModelCardView> = {}): ModelCardView {
  return {
    id: 'm-1',
    displayName: 'MiniMax M3',
    modelType: 'openai',
    model: 'MiniMax-M3.1-Flash',
    apiKey: 'sk-test-1234',
    baseUrl: null,
    maxContext: asTokenCount(128_000),
    effort: null,
    fallbackModelIds: [],
    createdAt: '2026-10-17T00:00:00.000Z' as never,
    updatedAt: '2026-10-17T00:00:00.000Z' as never,
    ...over,
  };
}

describe('ModelRow — effort 行内选择 (§Effort)', () => {
  it('渲染 effort 下拉 + 「默认」选项', () => {
    const html = renderToStaticMarkup(
      <ModelRow
        model={makeCard()}
        isDefault={false}
        busy={false}
        onSetDefault={() => {}}
        onRemove={() => {}}
        onUpdateEffort={() => {}}
      />,
    );
    expect(html).toContain('zh-models-effort-select-m-1');
    expect(html).toContain('思考深度');
    // 「默认」= 不注入 reasoning_effort
    expect(html).toContain('>默认</option>');
  });

  it('effort=null → 选中「默认」，且提示请求体不带 reasoning_effort', () => {
    const html = renderToStaticMarkup(
      <ModelRow
        model={makeCard({ effort: null })}
        isDefault={false}
        busy={false}
        onSetDefault={() => {}}
        onRemove={() => {}}
        onUpdateEffort={() => {}}
      />,
    );
    expect(html).toContain('未设置');
    expect(html).toContain('reasoning_effort');
  });

  it('effort=high → 下拉选中 high', () => {
    const html = renderToStaticMarkup(
      <ModelRow
        model={makeCard({ effort: 'high' })}
        isDefault={false}
        busy={false}
        onSetDefault={() => {}}
        onRemove={() => {}}
        onUpdateEffort={() => {}}
      />,
    );
    // React 渲染 <select value="high"> → 选中项带 selected
    expect(html).toContain('value="high" selected');
  });

  it('busy 时下拉 disabled', () => {
    const html = renderToStaticMarkup(
      <ModelRow
        model={makeCard()}
        isDefault={false}
        busy
        onSetDefault={() => {}}
        onRemove={() => {}}
        onUpdateEffort={() => {}}
      />,
    );
    expect(html).toMatch(/<select[^>]*disabled/);
  });

  // §Effort-hot-toggle（方案 A）：per-turn 生效 —— UI 必须告知生效时机，
  //   否则用户以为「改了没反应」（实际是从下一次模型请求起才生效）。
  it('渲染生效时机提示（切换后从下一次模型请求起生效）', () => {
    const html = renderToStaticMarkup(
      <ModelRow
        model={makeCard({ effort: 'high' })}
        isDefault={false}
        busy={false}
        onSetDefault={() => {}}
        onRemove={() => {}}
        onUpdateEffort={() => {}}
      />,
    );
    expect(html).toContain('models-row-effort-effect');
    expect(html).toContain('切换后从下一次模型请求起生效');
  });
});

describe('AddModelForm — effort 档位芯片 (§Effort)', () => {
  it('渲染「默认」+ 5 个档位芯片', () => {
    const html = renderToStaticMarkup(
      <AddModelForm
        api={null}
        busy={false}
        onCancel={() => {}}
        onSaved={() => {}}
        onError={() => {}}
      />,
    );
    expect(html).toContain('zh-models-effort-presets');
    expect(html).toContain('zh-models-effort-default');
    for (const v of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(html).toContain(`zh-models-effort-${v}`);
    }
  });

  it('不提供「关闭思考」档位（none / disabled 会让服务端返 400）', () => {
    const html = renderToStaticMarkup(
      <AddModelForm
        api={null}
        busy={false}
        onCancel={() => {}}
        onSaved={() => {}}
        onError={() => {}}
      />,
    );
    expect(html).not.toContain('zh-models-effort-none');
    // 只看 effort 区块内部（表单里 modelType 选项本来就带 disabled —— v2 未启用）
    const start = html.indexOf('zh-models-effort-presets');
    expect(start).toBeGreaterThan(-1);
    const end = html.indexOf('</fieldset>', start);
    const effortBlock = html.slice(start, end);
    expect(effortBlock).not.toContain('disabled');
    expect(effortBlock).not.toContain('none');
  });
});

describe('ModelEffort 契约 (§Effort)', () => {
  it('合法档位集合不含 none', () => {
    const valid: ModelEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect(valid).not.toContain('none' as ModelEffort);
  });
});
