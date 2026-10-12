// §9.8 / §19 M4-10 — Skill 自动激活 classifier 单元测试
//   覆盖 classifyAndActivate / renderActiveSkill + SkillClassifierLike duck-type 守门。

import { describe, expect, it } from 'vitest';
import {
  classifyAndActivate,
  type LoadedSkillView,
  renderActiveSkill,
  type SkillClassifierLike,
} from './skill-classifier.ts';

function makeFakeSkill(overrides: Partial<LoadedSkillView> = {}): LoadedSkillView {
  return {
    name: 'code-review',
    displayName: 'Code Review',
    description: 'Review code for quality',
    instructions: '# Steps\n1. Read\n2. Critique\n3. Suggest',
    triggers: ['review', 'code review'],
    ...overrides,
  };
}

function makeFakeClassifier(opts: {
  hits?: Array<{ name: string; score: number }>;
  activated?: LoadedSkillView | null;
  matchThrows?: boolean;
  activateThrows?: boolean;
}): SkillClassifierLike {
  return {
    matchTrigger(_query: string, _threshold?: number): Array<{ name: string; score: number }> {
      if (opts.matchThrows) throw new Error('matchTrigger boom');
      return opts.hits ?? [];
    },
    activate(_name: string): LoadedSkillView | null {
      if (opts.activateThrows) throw new Error('activate boom');
      return opts.activated ?? null;
    },
  };
}

describe('classifyAndActivate', () => {
  it('returns null when classifier is null', () => {
    expect(classifyAndActivate(null, 'hello world')).toBeNull();
  });

  it('returns null when classifier is undefined', () => {
    expect(classifyAndActivate(undefined, 'hello world')).toBeNull();
  });

  it('returns null when query is empty', () => {
    const c = makeFakeClassifier({ hits: [{ name: 'x', score: 1 }] });
    expect(classifyAndActivate(c, '')).toBeNull();
  });

  it('returns null when query is whitespace only', () => {
    const c = makeFakeClassifier({ hits: [{ name: 'x', score: 1 }] });
    expect(classifyAndActivate(c, '   \n  ')).toBeNull();
  });

  it('returns null when classifier has no hits', () => {
    const c = makeFakeClassifier({ hits: [] });
    expect(classifyAndActivate(c, 'something')).toBeNull();
  });

  it('returns null when matchTrigger throws (§0.4 不阻塞 run）', () => {
    const c = makeFakeClassifier({ matchThrows: true });
    expect(classifyAndActivate(c, 'something')).toBeNull();
  });

  it('returns null when activate throws (§0.4 不阻塞 run）', () => {
    const c = makeFakeClassifier({
      hits: [{ name: 'x', score: 0.9 }],
      activateThrows: true,
    });
    expect(classifyAndActivate(c, 'something')).toBeNull();
  });

  it('returns null when activate returns null (skill missing)', () => {
    const c = makeFakeClassifier({
      hits: [{ name: 'ghost', score: 0.9 }],
      activated: null,
    });
    expect(classifyAndActivate(c, 'something')).toBeNull();
  });

  it('returns rendered activeSkill on top-1 hit (default threshold 0.3)', () => {
    const skill = makeFakeSkill();
    const c = makeFakeClassifier({
      hits: [
        { name: skill.name, score: 0.6 },
        { name: 'other', score: 0.4 },
      ],
      activated: skill,
    });
    const out = classifyAndActivate(c, 'please review this code');
    expect(out).not.toBeNull();
    expect(out?.name).toBe('code-review');
    expect(out?.renderedBody).toContain('# 激活 Skill: code-review');
    expect(out?.renderedBody).toContain('Code Review');
    expect(out?.renderedBody).toContain('触发词: review, code review');
    expect(out?.renderedBody).toContain('1. Read');
  });

  it('uses explicit threshold (overrides default 0.3)', () => {
    // threshold 0.9 → score 0.5 落选
    const c = makeFakeClassifier({ hits: [{ name: 'x', score: 0.5 }] });
    expect(classifyAndActivate(c, 'q', { threshold: 0.9 })).toBeNull();
  });

  it('threshold 0 → all hits pass', () => {
    const skill = makeFakeSkill();
    const c = makeFakeClassifier({ hits: [{ name: skill.name, score: 0.01 }], activated: skill });
    expect(classifyAndActivate(c, 'q', { threshold: 0 })).not.toBeNull();
  });
});

describe('renderActiveSkill', () => {
  it('formats name + displayName + triggers + whenNotToUse + instructions', () => {
    const out = renderActiveSkill(
      makeFakeSkill({
        triggers: ['review', 'rfc'],
        whenNotToUse: 'never for trivial typos',
        instructions: 'first line\nsecond line',
      }),
    );
    expect(out.name).toBe('code-review');
    expect(out.renderedBody).toContain('# 激活 Skill: code-review (Code Review)');
    expect(out.renderedBody).toContain('触发词: review, rfc');
    expect(out.renderedBody).toContain('禁用场景: never for trivial typos');
    expect(out.renderedBody).toContain('first line\nsecond line');
  });

  it('omits triggers / whenNotToUse lines when not provided', () => {
    const out = renderActiveSkill({
      name: 'plain',
      displayName: 'Plain',
      description: 'd',
      instructions: 'just do it',
    });
    expect(out.renderedBody).not.toContain('触发词');
    expect(out.renderedBody).not.toContain('禁用场景');
  });

  it('trims instructions whitespace', () => {
    const out = renderActiveSkill({
      name: 't',
      displayName: 'T',
      description: 'd',
      instructions: '  \n  body  \n  ',
    });
    expect(out.renderedBody).toContain('body');
    expect(out.renderedBody).not.toMatch(/ {2}body {2}/);
  });
});
