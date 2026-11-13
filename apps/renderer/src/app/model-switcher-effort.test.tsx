// §Effort — 输入框里模型名右边的「思考深度」下拉
//
//   覆盖：
//     1) 档位表与契约层 MODEL_EFFORT_VALUES 一致（唯一来源，不漂移）
//     2) ModelSwitcherEffort：渲染下拉 + 「默认」选项 + 5 个档位
//     3) effort=null → 选中「默认」；effort=high → 选中 high
//     4) 没有模型（active=null）→ 整块隐藏
//     5) busy → 下拉 disabled
//     6) 与「设置 → 模型」面板共用同一份档位表（一致性回归护栏）

import { asTokenCount, MODEL_EFFORT_VALUES, type ModelCardView } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EFFORT_PRESETS, effortHint, effortLabel } from './model-effort-presets.ts';
import { ModelSwitcherEffort } from './model-switcher.tsx';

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

describe('EFFORT_PRESETS — 档位表唯一来源 (§Effort)', () => {
  it('与契约层 MODEL_EFFORT_VALUES 逐项一致（顺序 + 集合）', () => {
    expect(EFFORT_PRESETS.map((p) => p.value)).toEqual([...MODEL_EFFORT_VALUES]);
  });

  it('不提供「关闭思考」（服务端对 effort:none 一律返 400）', () => {
    expect(EFFORT_PRESETS.map((p) => p.value)).not.toContain('none');
  });

  it('effortLabel(null) = 「默认」；effortHint(null) 提到不带 reasoning_effort', () => {
    expect(effortLabel(null)).toBe('默认');
    expect(effortHint(null)).toContain('reasoning_effort');
  });
});

describe('ModelSwitcherEffort — 输入框里的思考深度下拉 (§Effort)', () => {
  it('渲染下拉 + 「默认」选项 + 5 个档位', () => {
    const html = renderToStaticMarkup(
      <ModelSwitcherEffort active={makeCard()} busy={false} onChange={() => {}} />,
    );
    expect(html).toContain('zh-model-switcher-effort-select');
    expect(html).toContain('思考');
    expect(html).toContain('>默认</option>');
    for (const p of EFFORT_PRESETS) {
      expect(html).toContain(`value="${p.value}"`);
    }
  });

  it('effort=null → 选中「默认」', () => {
    const html = renderToStaticMarkup(
      <ModelSwitcherEffort active={makeCard({ effort: null })} busy={false} onChange={() => {}} />,
    );
    expect(html).toContain('value="" selected');
  });

  it('effort=high → 下拉选中 high', () => {
    const html = renderToStaticMarkup(
      <ModelSwitcherEffort
        active={makeCard({ effort: 'high' })}
        busy={false}
        onChange={() => {}}
      />,
    );
    expect(html).toContain('value="high" selected');
  });

  it('没有模型（active=null）→ 整块隐藏', () => {
    const html = renderToStaticMarkup(
      <ModelSwitcherEffort active={null} busy={false} onChange={() => {}} />,
    );
    expect(html).toBe('');
  });

  it('busy 时下拉 disabled', () => {
    const html = renderToStaticMarkup(
      <ModelSwitcherEffort active={makeCard()} busy onChange={() => {}} />,
    );
    expect(html).toMatch(/<select[^>]*disabled/);
  });

  it('title 指向「设置 → 模型」的同一份配置（用户可发现两处一致）', () => {
    const html = renderToStaticMarkup(
      <ModelSwitcherEffort
        active={makeCard({ effort: 'high' })}
        busy={false}
        onChange={() => {}}
      />,
    );
    expect(html).toContain('设置');
    expect(html).toContain('下一次模型请求起生效');
  });
});
