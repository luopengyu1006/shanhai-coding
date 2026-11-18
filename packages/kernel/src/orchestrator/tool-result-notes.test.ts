import { describe, expect, it } from 'vitest';
import { artifactReadHint, imageDeliveryNote } from './orchestrator.ts';

// 2026-11-18（bilibili 实测）：这两条提示是「不静默降级」的文案契约。
//   浏览器任务里模型曾连拍 10 张看不见的截图、并用 artifact_find 空转 4 次；
//   把提示抽成纯函数，保证渲染与否不依赖 Orchestrator 装配（也不需要 DB）。
describe('工具结果降级提示', () => {
  it('图片门控关闭 → 明确告知看不见图，并给替代手段', () => {
    const note = imageDeliveryNote(false);
    expect(note).toContain('截图没有随本轮下发给模型');
    expect(note).toContain('browser_snapshot');
    expect(note).toContain('browser_screenshot');
  });

  it('图片门控开启 → 不追加任何提示（不打扰模型）', () => {
    expect(imageDeliveryNote(true)).toBe('');
  });

  it('externalized 结果 → 直接给出 artifact_read 的调用形态，并否掉 artifact_find', () => {
    const hint = artifactReadHint('01a1eade-da7b-7665');
    expect(hint).toContain('artifact_read {artifactId:"01a1eade-da7b-7665"}');
    expect(hint).toContain('不要用 artifact_find');
  });
});
