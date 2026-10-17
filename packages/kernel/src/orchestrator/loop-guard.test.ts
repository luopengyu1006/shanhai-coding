// §19 M5-?：loop-guard 的 observe → nudgeMessage 收集 → getRecentNudgeMessages 端到端
//   验证：之前 orchestrator 只读 getRecentNudgeMessages() 却从未 observe()，导致 nudge
//   永远是空——模型无法被 runtime 主动打断循环。本测试覆盖新观察入 → nudgeMessage
//   真的能进 recentNudges → PromptBuilder 拼出来能看见。

import type { LoopGuardObservation } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { LoopGuard } from './loop-guard.ts';

function obs(overrides: Partial<LoopGuardObservation> = {}): LoopGuardObservation {
  return {
    kind: 'tool_call',
    occurrences: 1,
    windowSize: 10,
    evidence: { name: 'read_file' },
    name: 'read_file',
    argsHash: 'fixed-args-hash',
    resultHash: 'fixed-result-hash',
    isError: false,
    turn: 0,
    ...overrides,
  };
}

describe('LoopGuard §19 M5-? observe + recentNudges', () => {
  it('records nudgeMessage once repeat_tool_call triggers (≥3 次同结果)', () => {
    const lg = new LoopGuard({});
    // 1-2 次：阈值未到，buffer 有数据但 nudges 空
    expect(lg.observe(obs({ turn: 0 }))?.nudgeMessage).toBeUndefined();
    expect(lg.observe(obs({ turn: 1 }))?.nudgeMessage).toBeUndefined();
    expect(lg.getRecentNudgeMessages()).toEqual([]);
    // 第 3 次：nudge 触发
    const verdict = lg.observe(obs({ turn: 2 }));
    expect(verdict).not.toBeNull();
    expect(verdict?.nudgeMessage).toMatch(/重复/);
    expect(lg.getRecentNudgeMessages().length).toBe(1);
    expect(lg.getRecentNudgeMessages()[0]).toMatch(/重复/);
  });

  it('keeps ordered history of nudgeMessages across triggers', () => {
    const lg = new LoopGuard({});
    // 第一组 repeat：3 次同结果 → 1 条 nudge
    lg.observe(obs({ turn: 0 }));
    lg.observe(obs({ turn: 1 }));
    lg.observe(obs({ turn: 2 }));
    // 第二次 repeat（继续同结果）→ 又 1 条 nudge
    lg.observe(obs({ turn: 3 }));
    const msgs = lg.getRecentNudgeMessages();
    expect(msgs.length).toBe(2);
    expect(msgs[0]).toMatch(/重复/);
    expect(msgs[1]).toMatch(/重复/);
  });

  it('repeat_failed_edit triggers nudge after ≥3 same-path failures', () => {
    const lg = new LoopGuard({});
    // search_replace 失败 3 次同 path
    const failObs: LoopGuardObservation = obs({
      kind: 'file_write',
      name: 'search_replace',
      path: '/repo/x.ts',
      isError: true,
      resultHash: 'err-A',
      argsHash: 'err-args',
    });
    expect(lg.observe({ ...failObs, turn: 0 })?.nudgeMessage).toBeUndefined();
    expect(lg.observe({ ...failObs, turn: 1 })?.nudgeMessage).toBeUndefined();
    const v = lg.observe({ ...failObs, turn: 2 });
    expect(v?.nudgeMessage).toMatch(/read_file/);
    expect(lg.getRecentNudgeMessages()[0]).toMatch(/read_file/);
  });

  it('reset() clears recentNudges too', () => {
    const lg = new LoopGuard({});
    lg.observe(obs({ turn: 0 }));
    lg.observe(obs({ turn: 1 }));
    lg.observe(obs({ turn: 2 }));
    expect(lg.getRecentNudgeMessages().length).toBe(1);
    lg.reset();
    expect(lg.getRecentNudgeMessages()).toEqual([]);
  });

  it('returns [] when nothing triggered yet', () => {
    const lg = new LoopGuard({});
    expect(lg.getRecentNudgeMessages()).toEqual([]);
  });

  it('getRecentNudgeMessages(maxCount) caps the result', () => {
    const lg = new LoopGuard({});
    // 制造 7 条 nudge（nudgeThreshold=3：每次 3 次 observe 触发 1 条）
    for (let i = 0; i < 21; i += 1) lg.observe(obs({ turn: i }));
    const msgs = lg.getRecentNudgeMessages(3);
    expect(msgs.length).toBe(3);
  });
});
