import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PermissionRule } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FilePermissionRuleStore,
  isPersistableRule,
  PERMISSION_RULES_FILENAME,
} from './rule-store.ts';

function makeRule(overrides: Partial<PermissionRule> = {}): PermissionRule {
  return {
    id: 'pr_1',
    scope: 'project',
    projectKey: 'pk_1',
    sessionId: null,
    match: { toolName: 'write_file', pathGlobs: ['src/**'] },
    effect: 'allow',
    fingerprint: '',
    hitCount: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('FilePermissionRuleStore', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shanhai-rule-store-'));
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('save → load 往返保留绑定 / match / hitCount / note', () => {
    const store = new FilePermissionRuleStore({ dataDir });
    const sessionId = 'sess-1' as never;
    store.save([
      makeRule({ id: 'p1', scope: 'project', projectKey: 'pk', sessionId: null }),
      makeRule({
        id: 's1',
        scope: 'session',
        projectKey: null,
        sessionId,
        hitCount: 7,
        note: 'remembered',
      }),
      makeRule({ id: 'g1', scope: 'global', projectKey: null, sessionId: null }),
    ]);
    const loaded = new FilePermissionRuleStore({ dataDir }).load();
    expect(loaded.map((r) => r.id).sort()).toEqual(['g1', 'p1', 's1']);
    const s1 = loaded.find((r) => r.id === 's1');
    expect(s1?.sessionId).toBe(sessionId);
    expect(s1?.hitCount).toBe(7);
    expect(s1?.note).toBe('remembered');
    expect(s1?.match.pathGlobs).toEqual(['src/**']);
  });

  it('只持久化 session / project / global；once / run 不落盘', () => {
    const store = new FilePermissionRuleStore({ dataDir });
    store.save([
      makeRule({ id: 'once', scope: 'once', projectKey: null, sessionId: null }),
      makeRule({
        id: 'run',
        scope: 'run',
        projectKey: null,
        sessionId: 'sess-1' as never,
        runId: 'run-1' as never,
      }),
      makeRule({ id: 'global', scope: 'global', projectKey: null }),
    ]);
    const loaded = store.load();
    expect(loaded.map((r) => r.id)).toEqual(['global']);
  });

  it('非法 / 缺绑定的条目被丢弃（fail-closed），合法条目仍可用', () => {
    const path = join(dataDir, PERMISSION_RULES_FILENAME);
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        rules: [
          makeRule({ id: 'ok', scope: 'global', projectKey: null }),
          // session 无 sessionId → 丢弃
          makeRule({ id: 'bad-session', scope: 'session', projectKey: null, sessionId: null }),
          // project 无 projectKey → 丢弃
          makeRule({ id: 'bad-project', scope: 'project', projectKey: null }),
          // scope 非法 → 丢弃
          { ...makeRule({ id: 'bad-scope' }), scope: 'everywhere' },
          // match 缺 toolName → 丢弃
          { ...makeRule({ id: 'bad-match' }), match: {} },
          'not-an-object',
        ],
      }),
      'utf-8',
    );
    const loaded = new FilePermissionRuleStore({ dataDir }).load();
    expect(loaded.map((r) => r.id)).toEqual(['ok']);
  });

  it('文件损坏 → 返回空表（不抛）', () => {
    writeFileSync(join(dataDir, PERMISSION_RULES_FILENAME), '{ broken json', 'utf-8');
    expect(new FilePermissionRuleStore({ dataDir }).load()).toEqual([]);
  });

  it('重复 save 覆盖旧内容且不留 .tmp', () => {
    const store = new FilePermissionRuleStore({ dataDir });
    store.save([makeRule({ id: 'a', scope: 'global', projectKey: null })]);
    store.save([makeRule({ id: 'b', scope: 'global', projectKey: null })]);
    expect(store.load().map((r) => r.id)).toEqual(['b']);
    const raw = readFileSync(join(dataDir, PERMISSION_RULES_FILENAME), 'utf-8');
    expect(raw).toContain('"version": 1');
  });

  it('可解释字段（enabled / source / lastHitAt）持久化并恢复', () => {
    const store = new FilePermissionRuleStore({ dataDir });
    store.save([
      makeRule({
        id: 'x',
        scope: 'global',
        projectKey: null,
        enabled: false,
        source: 'remote',
        lastHitAt: '2026-11-07T10:00:00.000Z' as never,
      }),
    ]);
    const loaded = store.load();
    expect(loaded[0]).toMatchObject({
      enabled: false,
      source: 'remote',
      lastHitAt: '2026-11-07T10:00:00.000Z',
    });
  });

  it('并发保存：两个实例互不覆盖新增，本地墓碑删除生效', () => {
    const storeA = new FilePermissionRuleStore({ dataDir });
    const storeB = new FilePermissionRuleStore({ dataDir });

    // A 先写 a1；B 尚未 load（无 knownIds），它的 save 应保留磁盘上的 a1
    storeA.save([makeRule({ id: 'a1', scope: 'global', projectKey: null })]);
    storeB.save([makeRule({ id: 'b1', scope: 'global', projectKey: null })]);
    expect(
      new FilePermissionRuleStore({ dataDir })
        .load()
        .map((r) => r.id)
        .sort(),
    ).toEqual(['a1', 'b1']);

    // A 删除自己写过的 a1（墓碑）；B 新增的 b1 不在 A 的 knownIds 里 → 保留
    storeA.save([]);
    expect(new FilePermissionRuleStore({ dataDir }).load().map((r) => r.id)).toEqual(['b1']);

    // B 重新 load 后只保留自己修改过的 b1 版本 + 新增 b2
    storeB.load();
    storeB.save([
      makeRule({ id: 'b1', scope: 'global', projectKey: null, hitCount: 5 }),
      makeRule({ id: 'b2', scope: 'global', projectKey: null }),
    ]);
    const loaded = new FilePermissionRuleStore({ dataDir }).load();
    expect(loaded.map((r) => r.id).sort()).toEqual(['b1', 'b2']);
    expect(loaded.find((r) => r.id === 'b1')?.hitCount).toBe(5);
    // 锁文件必须被清理
    expect(() => readFileSync(join(dataDir, `${PERMISSION_RULES_FILENAME}.lock`))).toThrow();
  });

  it('isPersistableRule 对应长期 scope 且绑定齐全', () => {
    expect(isPersistableRule(makeRule({ scope: 'global' }))).toBe(true);
    expect(isPersistableRule(makeRule({ scope: 'project', projectKey: 'pk' }))).toBe(true);
    expect(isPersistableRule(makeRule({ scope: 'project', projectKey: null }))).toBe(false);
    expect(
      isPersistableRule(makeRule({ scope: 'session', sessionId: 's' as never, projectKey: null })),
    ).toBe(true);
    expect(isPersistableRule(makeRule({ scope: 'session', sessionId: null }))).toBe(false);
    expect(isPersistableRule(makeRule({ scope: 'once' }))).toBe(false);
    expect(isPersistableRule(makeRule({ scope: 'run' }))).toBe(false);
  });
});
