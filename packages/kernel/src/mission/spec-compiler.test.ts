// W1 mission 层：规格编译器 + 契约锁单测
//   覆盖：任务/阶段/依赖/验收命令解析、CHANGELOG 状态推导、DoD 分级、
//        场景与待确认项、结构校验（重复/未知依赖/自依赖/成环/计数）、
//        锁的确定性、CRLF 等价、drift 定位、外部锁 JSON 校验。

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compileMissionPlan, extractCommands, parseSpecVersion } from './spec-compiler.ts';
import { diffSpecLock, parseSpecLockJson } from './spec-lock.ts';
import type { CompileMissionInput, MissionPlan, SpecTask } from './types.ts';

const specText = readFileSync(new URL('./fixtures/mini-spec.md', import.meta.url), 'utf8');
const decisionsText = readFileSync(
  new URL('./fixtures/mini-decisions.md', import.meta.url),
  'utf8',
);
const changelogText = readFileSync(
  new URL('./fixtures/mini-changelog.md', import.meta.url),
  'utf8',
);

function compile(overrides: Partial<CompileMissionInput> = {}): MissionPlan {
  return compileMissionPlan({
    specText,
    specFile: 'mini-spec.md',
    decisionsText,
    decisionsFile: 'mini-decisions.md',
    changelogText,
    changelogFile: 'mini-changelog.md',
    lockedSectionIds: ['3', '4', '5'],
    now: new Date('2026-10-24T00:00:00Z'),
    ...overrides,
  });
}

function task(plan: MissionPlan, id: string): SpecTask {
  const found = plan.backlog.tasks.find((t) => t.id === id);
  if (found === undefined) throw new Error(`missing task ${id}`);
  return found;
}

function issueCodes(plan: MissionPlan): string[] {
  return plan.issues.map((i) => i.code);
}

describe('spec-compiler · 任务解析', () => {
  it('解析任务顺序、阶段、依赖与验收命令', () => {
    const plan = compile();
    expect(plan.ok).toBe(true);
    expect(plan.backlog.tasks.map((t) => t.id)).toEqual([
      'T0.1',
      'T0.2',
      'T1.1',
      'T1.2',
      'T1.3',
      'T4.1',
    ]);
    expect(plan.backlog.phases.map((p) => p.id)).toEqual(['A', 'B', 'E']);
    expect(plan.backlog.phases.map((p) => p.tasks.length)).toEqual([2, 3, 1]);

    expect(task(plan, 'T0.1').deps).toEqual([]);
    expect(task(plan, 'T0.1').acceptanceCommands).toEqual(['uv sync', 'python -m minihub --help']);
    expect(task(plan, 'T0.2').deps).toEqual(['T0.1']);
    expect(task(plan, 'T0.2').acceptanceCommands).toEqual(['pytest tests/unit/test_config.py']);
    expect(task(plan, 'T1.2').deps).toEqual(['T1.1', 'T0.1']);
    expect(task(plan, 'T1.2').specLine).toBeGreaterThan(0);
  });

  it('从 CHANGELOG 推导状态与留痕', () => {
    const plan = compile();
    const t01 = task(plan, 'T0.1');
    expect(t01.status).toBe('done');
    expect(t01.evidence?.date).toBe('2026-10-23');

    const t02 = task(plan, 'T0.2');
    expect(t02.status).toBe('pending');
    expect(t02.evidence?.result).toContain('失败');

    expect(plan.backlog.stats).toEqual({
      total: 6,
      done: 1,
      pending: 5,
      byPhase: { A: 2, B: 3, E: 1 },
    });
  });

  it('按 §16.3 与 UI-only 规则分配 DoD 级别', () => {
    const plan = compile();
    expect(task(plan, 'T0.1').dodLevel).toBe('S');
    expect(task(plan, 'T1.2').dodLevel).toBe('L');
    expect(task(plan, 'T1.3').dodLevel).toBe('L');
    expect(task(plan, 'T4.1').dodLevel).toBe('M');
  });

  it('解析 §17 场景与 DECISIONS 待确认项', () => {
    const plan = compile();
    expect(plan.backlog.scenarios.map((s) => s.id)).toEqual([1, 2]);
    expect(plan.backlog.scenarios[0]?.title).toBe('基础回路');
    expect(plan.backlog.openQuestions.map((q) => q.id)).toEqual(['Q1', 'Q2']);
    expect(plan.backlog.openQuestions[0]?.blockingTasks).toEqual(['T0.2', 'T1.1']);
  });

  it('提取版本号，取不到时为 unknown', () => {
    expect(parseSpecVersion(specText)).toBe('1.2');
    expect(parseSpecVersion('# 无版本号')).toBe('unknown');
  });
});

describe('spec-compiler · 结构校验', () => {
  it('未知依赖 / 自依赖 / 重复任务', () => {
    const broken = specText
      .replace('| T0.2 | T0.1 |', '| T0.2 | T9.9 |')
      .replace(
        '| T1.1 | T0.2 |',
        '| T1.1 | T1.1 |\n| T0.1 | — | `dup.py` | `pytest tests/unit/test_dup.py` |',
      );
    const plan = compile({ specText: broken });
    expect(plan.ok).toBe(false);
    const codes = issueCodes(plan);
    expect(codes).toContain('E_DEP_UNKNOWN');
    expect(codes).toContain('E_DEP_SELF');
    expect(codes).toContain('E_TASK_DUPLICATE');
  });

  it('依赖成环被拦截', () => {
    const cyclic = [
      '## 15. 任务 DAG（阶段制）',
      '',
      '### 阶段 A：地基',
      '',
      '| ID | 依赖 | 交付 | 验收命令 |',
      '|---|---|---|---|',
      '| T0.1 | T0.2 | `a.py` | `pytest a` |',
      '| T0.2 | T0.1 | `b.py` | `pytest b` |',
    ].join('\n');
    const plan = compile({ specText: cyclic, lockedSectionIds: [] });
    expect(plan.ok).toBe(false);
    expect(issueCodes(plan)).toContain('E_DEP_CYCLE');
  });

  it('声明任务数与实际不一致时告警，但不阻断', () => {
    const plan = compile({ specText: specText.replace('总计 **6 个任务**', '总计 **55 个任务**') });
    expect(plan.ok).toBe(true);
    expect(issueCodes(plan)).toContain('E_COUNT_MISMATCH');
  });

  it('缺失锁定小节只告警', () => {
    const plan = compile({ lockedSectionIds: ['3', '99'] });
    expect(plan.ok).toBe(true);
    expect(issueCodes(plan)).toContain('E_LOCKED_SECTION_MISSING');
  });

  it('验收命令提取：无可用命令时回退或留空', () => {
    expect(extractCommands('`make test`')).toEqual(['make test']);
    expect(extractCommands('没有反引号的说明文字')).toEqual([]);
    expect(extractCommands('`config.py`、`errors.py`')).toEqual([]);
  });
});

describe('spec-lock · 确定性与漂移', () => {
  it('同一输入重复编译 → 锁完全相同（时间不影响锁）', () => {
    const a = compile({ now: new Date('2026-10-24T00:00:00Z') });
    const b = compile({ now: new Date('2030-01-01T00:00:00Z') });
    expect(a.lock).toEqual(b.lock);
    expect(a.backlog.generatedAt).not.toBe(b.backlog.generatedAt);
  });

  it('CRLF 与 LF 产出同一份锁', () => {
    const lf = compile();
    const crlf = compile({ specText: specText.replace(/\n/g, '\r\n') });
    expect(crlf.lock.spec.hash).toBe(lf.lock.spec.hash);
    expect(crlf.lock.tasks).toEqual(lf.lock.tasks);
  });

  it('改动验收命令 → 精确定位到任务；改动锁定小节 → 定位到小节', () => {
    const base = compile();
    const edited = compile({
      specText: specText
        .replace('`pytest tests/unit/test_config.py`', '`pytest tests/unit/test_config.py -q`')
        .replace(
          '存储隔离：只有 `l0_contract/repositories/` 可以访问 SQLite。',
          '存储隔离：谁都可以访问 SQLite。',
        ),
    });
    const drift = diffSpecLock(base.lock, edited.lock);
    expect(drift.hasDrift).toBe(true);
    expect(drift.specHashChanged).toBe(true);
    expect(drift.taskChanges.changed).toEqual(['T0.2']);
    expect(drift.sectionChanges.changed).toEqual(['3']);
  });

  it('新增任务被识别为 added', () => {
    const base = compile();
    const extended = compile({
      specText: specText.replace(
        '| T4.1 | T1.1 | `episodic.py` | `pytest tests/integration/test_episodic.py` |',
        [
          '| T4.1 | T1.1 | `episodic.py` | `pytest tests/integration/test_episodic.py` |',
          '| T4.2 | T4.1 | `extra.py` | `pytest tests/unit/test_extra.py` |',
        ].join('\n'),
      ),
    });
    const drift = diffSpecLock(base.lock, extended.lock);
    expect(drift.taskChanges.added).toEqual(['T4.2']);
    expect(drift.taskChanges.changed).toEqual([]);
  });

  it('spec.lock.json 可往返序列化与校验', () => {
    const { lock } = compile();
    const parsed = parseSpecLockJson(JSON.stringify(lock));
    expect(parsed).toEqual(lock);
    expect(parseSpecLockJson('{"schemaVersion":"2"}')).toBeNull();
    expect(parseSpecLockJson('not json')).toBeNull();
  });
});
