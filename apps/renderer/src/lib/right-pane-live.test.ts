/**
 * §C-rightpane-live — 右栏实时刷新节拍决策单测
 *
 *  覆盖场景：
 *   · 空闲（无激活会话 / 无 run 在跑）→ 0 IPC
 *   · run 在跑 → 刷 Dashboard
 *   · run 在跑且距上次刷回退点 < 4s → 不刷回退点
 *   · run 在跑且距上次刷回退点 ≥ 4s → 刷回退点
 */
import { describe, expect, it } from 'vitest';
import {
  decideRightPaneLive,
  RIGHT_PANE_CHECKPOINT_INTERVAL_MS,
} from './right-pane-live.ts';

describe('§C-rightpane-live decideRightPaneLive', () => {
  it('无激活会话 → 两块都不刷（空闲 0 IPC）', () => {
    const d = decideRightPaneLive({
      activeSessionId: null,
      hasRunningRun: true,
      lastCheckpointAt: null,
      now: 1000,
    });
    expect(d.refreshDashboard).toBe(false);
    expect(d.refreshCheckpoints).toBe(false);
  });

  it('没有 run 在跑 → 两块都不刷', () => {
    const d = decideRightPaneLive({
      activeSessionId: 's1',
      hasRunningRun: false,
      lastCheckpointAt: null,
      now: 1000,
    });
    expect(d.refreshDashboard).toBe(false);
    expect(d.refreshCheckpoints).toBe(false);
  });

  it('run 在跑 → 刷 Dashboard；首次也刷回退点', () => {
    const d = decideRightPaneLive({
      activeSessionId: 's1',
      hasRunningRun: true,
      lastCheckpointAt: null,
      now: 1000,
    });
    expect(d.refreshDashboard).toBe(true);
    expect(d.refreshCheckpoints).toBe(true);
  });

  it('run 在跑且距上次刷回退点不足 4s → 只刷 Dashboard', () => {
    const d = decideRightPaneLive({
      activeSessionId: 's1',
      hasRunningRun: true,
      lastCheckpointAt: 1000,
      now: 1000 + RIGHT_PANE_CHECKPOINT_INTERVAL_MS - 1,
    });
    expect(d.refreshDashboard).toBe(true);
    expect(d.refreshCheckpoints).toBe(false);
  });

  it('run 在跑且距上次刷回退点达到 4s → 两块都刷', () => {
    const d = decideRightPaneLive({
      activeSessionId: 's1',
      hasRunningRun: true,
      lastCheckpointAt: 1000,
      now: 1000 + RIGHT_PANE_CHECKPOINT_INTERVAL_MS,
    });
    expect(d.refreshDashboard).toBe(true);
    expect(d.refreshCheckpoints).toBe(true);
  });
});
