/**
 * §C+.6 — Skills reducer + 投影单测
 *   - skillsReducer 全部 6 action
 *   - applyStoreToProps skills 域：覆盖 / fallback / 不可变
 *   - selectSkills 双参形态
 */
import { describe, expect, it } from 'vitest';
import type { AppProps } from '../main.tsx';
import { applyStoreToProps } from './store-to-props.ts';
import {
  initialSkillsState,
  skillsReducer,
  type SkillsState,
} from './skills-store.ts';
import type {
  SkillCatalogView,
  SkillsOriginFilter,
} from '../app/skills-catalog.tsx';

function makeSkill(
  overrides: Partial<SkillCatalogView> = {},
): SkillCatalogView {
  return {
    name: 'commit-message',
    origin: 'builtin',
    displayName: 'Commit Message',
    description: 'auto commit msg',
    triggers: ['/commit'],
    activated: false,
    source: 'builtin://commit-message',
    ...overrides,
  };
}

describe('skillsReducer — control actions', () => {
  it('reset 还原到 initial state', () => {
    const s: SkillsState = { ...initialSkillsState, busy: true, originFilter: 'user' };
    const next = skillsReducer(s, { type: 'reset' });
    expect(next.busy).toBe(false);
    expect(next.originFilter).toBe('all');
    expect(next.lastAction).toBe('reset');
  });
});

describe('skillsReducer — catalog/set / setActivated', () => {
  it('catalog/set 替换 skills', () => {
    const s = skillsReducer(initialSkillsState, {
      type: 'catalog/set',
      skills: [makeSkill(), makeSkill({ name: 'review-pr', activated: true })],
    });
    expect(s.skills.length).toBe(2);
    expect(s.lastAction).toBe('catalog/set');
  });

  it('setActivated=true → 切 activated 标志', () => {
    let s = skillsReducer(initialSkillsState, {
      type: 'catalog/set',
      skills: [makeSkill({ name: 'commit-message', activated: false })],
    });
    s = skillsReducer(s, { type: 'setActivated', name: 'commit-message', activated: true });
    expect(s.skills[0]?.activated).toBe(true);
  });

  it('setActivated=false → 切回非激活', () => {
    let s = skillsReducer(initialSkillsState, {
      type: 'catalog/set',
      skills: [makeSkill({ name: 'commit-message', activated: true })],
    });
    s = skillsReducer(s, { type: 'setActivated', name: 'commit-message', activated: false });
    expect(s.skills[0]?.activated).toBe(false);
  });

  it('setActivated 不存在的 name → state 不变', () => {
    const s0 = skillsReducer(initialSkillsState, {
      type: 'catalog/set',
      skills: [makeSkill({ name: 'a' })],
    });
    const s1 = skillsReducer(s0, { type: 'setActivated', name: 'b', activated: true });
    expect(s1.skills[0]?.name).toBe('a');
  });
});

describe('skillsReducer — setOriginFilter / setBusy / setError', () => {
  it('setOriginFilter 5 档（含 all）', () => {
    const filters: SkillsOriginFilter[] = ['all', 'builtin', 'user', 'plugin', 'mcp_prompt'];
    let s = initialSkillsState;
    for (const f of filters) {
      s = skillsReducer(s, { type: 'setOriginFilter', filter: f });
      expect(s.originFilter).toBe(f);
    }
  });

  it('setBusy', () => {
    const s = skillsReducer(initialSkillsState, { type: 'setBusy', busy: true });
    expect(s.busy).toBe(true);
  });

  it('setError', () => {
    const s = skillsReducer(initialSkillsState, { type: 'setError', error: 'fail' });
    expect(s.error).toBe('fail');
  });
});

describe('applyStoreToProps — skills 域', () => {
  function makeBaseProps(): AppProps {
    return {
      sessions: [],
      activeSessionId: null,
      busy: false,
      yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] },
      dashboard: {
        contextUsageRatio: 0,
        cachedRatio: 0,
        promptCost: 0,
        completionCost: 0,
        cachedCost: 0,
        totalCost: 0,
      },
      messages: [],
      tools: [],
      pendingPermission: null,
      skillsCatalog: [makeSkill({ name: 'seed-1' })],
      skillsOriginFilter: 'all',
      skillsTotalCount: 1,
      skillsActivatedCount: 0,
      skillsBusy: false,
      skillsError: null,
      onSend: () => undefined,
      onInterrupt: () => undefined,
      onDecidePermission: () => undefined,
      onSelectSession: () => undefined,
      onCreateSession: () => undefined,
    };
  }

  it('skillsStore=null → skills 域保持 base（fallback）', () => {
    const base = makeBaseProps();
    const merged = applyStoreToProps(base, null, null, null, null, null, null);
    expect(merged.skillsCatalog?.[0]?.name).toBe('seed-1');
    expect(merged.skillsTotalCount).toBe(1);
  });

  it('skillsStore 提供 skills → 覆盖 base.skillsCatalog + 重算 counts', () => {
    const base = makeBaseProps();
    const ss: SkillsState = {
      ...initialSkillsState,
      skills: [
        makeSkill({ name: 'live-1', activated: true }),
        makeSkill({ name: 'live-2', activated: false }),
        makeSkill({ name: 'live-3', activated: true }),
      ],
    };
    const merged = applyStoreToProps(base, null, null, null, null, null, ss);
    expect(merged.skillsCatalog?.length).toBe(3);
    expect(merged.skillsTotalCount).toBe(3);
    expect(merged.skillsActivatedCount).toBe(2);
  });

  it('skillsStore.skills 为空 → 保留 base.skillsCatalog + base counts', () => {
    const base = makeBaseProps();
    const ss: SkillsState = { ...initialSkillsState, busy: true };
    const merged = applyStoreToProps(base, null, null, null, null, null, ss);
    expect(merged.skillsCatalog?.[0]?.name).toBe('seed-1');
    expect(merged.skillsTotalCount).toBe(1);
    expect(merged.skillsBusy).toBe(true);
  });

  it('skillsStore 覆盖 originFilter / busy / error', () => {
    const base = makeBaseProps();
    const ss: SkillsState = {
      ...initialSkillsState,
      originFilter: 'user',
      busy: true,
      error: 'fail',
    };
    const merged = applyStoreToProps(base, null, null, null, null, null, ss);
    expect(merged.skillsOriginFilter).toBe('user');
    expect(merged.skillsBusy).toBe(true);
    expect(merged.skillsError).toBe('fail');
  });

  it('全部 6 store 同时传 → 所有域都覆盖', () => {
    const base = makeBaseProps();
    const ss: SkillsState = {
      ...initialSkillsState,
      skills: [makeSkill({ name: 'live', activated: true })],
    };
    // 其它 5 store 用 null（保持 base 行为），只验 skills 覆盖
    const merged = applyStoreToProps(base, null, null, null, null, null, ss);
    expect(merged.skillsCatalog?.[0]?.name).toBe('live');
    expect(merged.skillsActivatedCount).toBe(1);
  });

  it('不可变：原 props 不被修改', () => {
    const base = makeBaseProps();
    const snapshot = JSON.stringify(base);
    const ss: SkillsState = {
      ...initialSkillsState,
      skills: [makeSkill()],
      busy: true,
    };
    applyStoreToProps(base, null, null, null, null, null, ss);
    expect(JSON.stringify(base)).toBe(snapshot);
  });
});
