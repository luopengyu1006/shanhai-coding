/**
 * use-stick-to-bottom 单测（§Scroll-sticky）
 *
 *   只覆盖纯函数 isPinnedToBottom —— 仓库的 vitest 是 environment: 'node'，
 *   没有 jsdom，DOM 滚动行为无法自动化断言（需手工验证）。
 *   纯函数是「是否跟随」决策的全部输入，逻辑正确即可保证 hook 行为正确。
 */
import { describe, expect, it } from 'vitest';
import { isPinnedToBottom, PIN_THRESHOLD_PX } from './use-stick-to-bottom.ts';

describe('isPinnedToBottom（贴底判定）', () => {
  it('内容没超过容器高度 → 天然贴底', () => {
    expect(isPinnedToBottom(0, 100, 500)).toBe(true);
    expect(isPinnedToBottom(0, 500, 500)).toBe(true);
  });

  it('正好在底部 → 贴底', () => {
    // scrollHeight 1000, clientHeight 400 → 底部时 scrollTop = 600
    expect(isPinnedToBottom(600, 1000, 400)).toBe(true);
  });

  it('距底部在容差内 → 仍算贴底（留余量，避免亚像素抖动横跳）', () => {
    // 边界：距底部 == threshold → 贴底（<=）
    expect(isPinnedToBottom(600 - PIN_THRESHOLD_PX, 1000, 400)).toBe(true);
    // 距底部 == threshold + 1 → 不贴底
    expect(isPinnedToBottom(600 - PIN_THRESHOLD_PX - 1, 1000, 400)).toBe(false);
  });

  it('用户上滚 → 不贴底（这是「不抢滚动」的关键）', () => {
    expect(isPinnedToBottom(0, 1000, 400)).toBe(false);
    expect(isPinnedToBottom(100, 1000, 400)).toBe(false);
  });

  it('自定义容差生效', () => {
    // 距底部 20px，容差 10 → 不贴底；容差 30 → 贴底
    expect(isPinnedToBottom(580, 1000, 400, 10)).toBe(false);
    expect(isPinnedToBottom(580, 1000, 400, 30)).toBe(true);
  });
});
