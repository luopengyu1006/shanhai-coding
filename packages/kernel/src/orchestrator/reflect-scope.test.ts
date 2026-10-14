// v1.84 §B（修 reflection scope）：回归测试 —— run-end reflect 写入的 memory
//   必须带 caller 提供的 scope（来自 StartInput.reflectProjectKey/UserId）。
//   否则 v1.84 fail-closed recall 会让 reflection 写出的所有 memory 永久不可见。
//
// 这些用例直接覆盖模块内部的 `collectExplicitCandidates`（_test export），
// 因为它是 collect / 拼装候选 → reflect 链路的唯一落点；端到端 e2e 会被
// runEndReflect → memory.reflect → repo.create 这条链路的 SQL ABI 环境问题
// 干扰（better-sqlite3 NODE_MODULE_VERSION mismatch，与本测试无关）。

import type { ReflectContext, RunId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { collectExplicitCandidates } from './orchestrator.ts';

describe('v1.84 §B：reflect scope propagation (collectExplicitCandidates)', () => {
  const TEST_RUN_ID = 'r-test' as RunId;

  it('caller 传 reflectScope → candidates 都带正确 scope', () => {
    const candidates: ReflectContext['candidates'] = [];
    const seen = new Set<string>();
    collectExplicitCandidates(
      { role: 'user', content: '记住用 pnpm 不用 npm' },
      TEST_RUN_ID,
      seen,
      candidates,
      { projectKey: 'proj-A', userId: 'u1' },
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.scope).toEqual({ projectKey: 'proj-A', userId: 'u1' });
    expect(candidates[0]?.content).toBe('用 pnpm 不用 npm');
    expect(candidates[0]?.kind).toBe('user_preference');
  });

  it('caller 漏传 reflectScope → candidates 仍是空 scope（与修复前同）', () => {
    const candidates: ReflectContext['candidates'] = [];
    const seen = new Set<string>();
    collectExplicitCandidates(
      { role: 'user', content: '以后都用 TypeScript' },
      TEST_RUN_ID,
      seen,
      candidates,
      // 故意不传 reflectScope（模拟 caller 旧路径 / 测试兜底）
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.scope).toEqual({});
  });

  it('只传 projectKey 不传 userId → candidates scope 只有 projectKey', () => {
    const candidates: ReflectContext['candidates'] = [];
    const seen = new Set<string>();
    collectExplicitCandidates(
      { role: 'user', content: '不要再用 yarn' },
      TEST_RUN_ID,
      seen,
      candidates,
      { projectKey: 'proj-X' },
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.scope).toEqual({ projectKey: 'proj-X' });
  });

  it('同一 kind + captured 文本完全一致 → dedup within-batch 仍生效（按 kind::captured key）', () => {
    const candidates: ReflectContext['candidates'] = [];
    const seen = new Set<string>();
    const reflectScope = { projectKey: 'proj-A', userId: 'u1' };
    // 两条输入产生完全相同的 (kind, captured) 组合 → dedup 命中
    //   第一条：'记住：废话少说。' → captured = '废话少说'
    //   第二条：'嗯，记住：废话少说。' → captured 同样 = '废话少说'（regex 非贪婪遇到第一个 。 停止）
    collectExplicitCandidates(
      { role: 'user', content: '记住：废话少说。' },
      TEST_RUN_ID,
      seen,
      candidates,
      reflectScope,
    );
    collectExplicitCandidates(
      { role: 'user', content: '嗯，记住：废话少说。' },
      TEST_RUN_ID,
      seen,
      candidates,
      reflectScope,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.content).toBe('废话少说');
    expect(candidates[0]?.scope).toEqual(reflectScope);
  });

  it('多条候选 → 各自带同一 reflectScope', () => {
    const candidates: ReflectContext['candidates'] = [];
    const seen = new Set<string>();
    const reflectScope = { projectKey: 'proj-B', userId: 'u2' };
    // 两条不同的 EXPLICIT_RULES 命中：记住 / 以后都?用/要/使用
    collectExplicitCandidates(
      {
        role: 'user',
        content: '记住：用 TypeScript 不用 JavaScript。以后都要用 ESM',
      },
      TEST_RUN_ID,
      seen,
      candidates,
      reflectScope,
    );
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    for (const c of candidates) {
      expect(c.scope).toEqual(reflectScope);
    }
  });

  it('无匹配规则时不产生 candidate', () => {
    const candidates: ReflectContext['candidates'] = [];
    const seen = new Set<string>();
    collectExplicitCandidates(
      { role: 'user', content: 'hello world' },
      TEST_RUN_ID,
      seen,
      candidates,
      { projectKey: 'proj-Z' },
    );
    expect(candidates).toHaveLength(0);
  });
});
