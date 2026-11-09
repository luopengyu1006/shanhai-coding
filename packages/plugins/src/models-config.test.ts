// SPEC §19 M5+（v1.92+）— models-config 单测
//   与 mcp-config.test.ts 同型：覆盖 normalize / CRUD / 默认 / 路径解析 / apiKey 脱敏。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildModelEntry,
  defaultModelsConfig,
  describeModelsConfig,
  loadModelsConfigAt,
  type ModelCatalogEntry,
  type ModelsConfigFile,
  redactApiKey,
  removeModel,
  resolveActiveCatalogEntry,
  resolveModelsConfigPath,
  resolveWindowTokensFromCatalog,
  saveModelsConfigAt,
  setActiveModel,
  upsertModel,
} from './models-config.ts';

const FIXED_NOW = '2026-10-17T00:00:00.000Z';

function makeEntry(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    id: 'm-test-1',
    displayName: 'Test GPT-4o',
    modelType: 'openai',
    model: 'gpt-4o',
    apiKey: 'sk-test-1234',
    maxContext: 128_000,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    ...overrides,
  };
}

describe('models-config', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-models-config-'));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('defaultModelsConfig', () => {
    it('空 catalog，activeModelId=null', () => {
      const cfg = defaultModelsConfig();
      expect(cfg.version).toBe(1);
      expect(cfg.activeModelId).toBeNull();
      expect(cfg.models).toEqual([]);
    });
  });

  describe('resolveModelsConfigPath', () => {
    it('<dataDir>/models.json', () => {
      expect(resolveModelsConfigPath('/foo/bar')).toBe(join('/foo/bar', 'models.json'));
    });
  });

  describe('load / save roundtrip', () => {
    it('不存在 → 返默认', () => {
      const cfg = loadModelsConfigAt(tmpDir);
      expect(cfg).toEqual(defaultModelsConfig());
    });
  });

  // §M5-13.3：上下文窗口按模型卡解析（desktop 与 headless CLI 共用）
  describe('resolveWindowTokensFromCatalog', () => {
    it('按 activeModelId 取该卡片的 maxContext', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a', maxContext: 512_000 }));
      cfg = upsertModel(cfg, makeEntry({ id: 'm-b', maxContext: 32_000 }));
      cfg = setActiveModel(cfg, 'm-b');
      saveModelsConfigAt(tmpDir, cfg);
      expect(resolveWindowTokensFromCatalog(tmpDir)).toBe(32_000);
    });

    it('session 绑定的模型优先于 activeModelId', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a', maxContext: 512_000 }));
      cfg = upsertModel(cfg, makeEntry({ id: 'm-b', maxContext: 32_000 }));
      cfg = setActiveModel(cfg, 'm-b');
      saveModelsConfigAt(tmpDir, cfg);
      expect(resolveWindowTokensFromCatalog(tmpDir, 'm-a')).toBe(512_000);
    });

    it('没有 catalog / 没有 activeModelId → undefined（调用方回退默认窗口）', () => {
      expect(resolveWindowTokensFromCatalog(tmpDir)).toBeUndefined();
      saveModelsConfigAt(tmpDir, upsertModel(defaultModelsConfig(), makeEntry()));
      expect(resolveWindowTokensFromCatalog(tmpDir)).toBeUndefined();
    });

    it('maxContext 非法（< 1000）→ undefined', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a', maxContext: 500 }));
      cfg = setActiveModel(cfg, 'm-a');
      // normalize 会丢掉非法卡片 → catalog 里没有 active → undefined
      saveModelsConfigAt(tmpDir, cfg);
      expect(resolveWindowTokensFromCatalog(tmpDir)).toBeUndefined();
    });
  });

  describe('resolveActiveCatalogEntry', () => {
    it('返回 activeModelId 对应的卡片', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a', model: 'gpt-4o' }));
      cfg = setActiveModel(cfg, 'm-a');
      saveModelsConfigAt(tmpDir, cfg);
      expect(resolveActiveCatalogEntry(tmpDir)?.model).toBe('gpt-4o');
    });

    it('session 绑定的模型优先', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a', model: 'gpt-4o' }));
      cfg = upsertModel(cfg, makeEntry({ id: 'm-b', model: 'MiniMax-M3' }));
      cfg = setActiveModel(cfg, 'm-a');
      saveModelsConfigAt(tmpDir, cfg);
      expect(resolveActiveCatalogEntry(tmpDir, 'm-b')?.model).toBe('MiniMax-M3');
    });

    it('无 catalog → null', () => {
      expect(resolveActiveCatalogEntry(tmpDir)).toBeNull();
    });
  });

  describe('CRUD', () => {
    it('upsert：新增 + 覆盖', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry());
      expect(cfg.models).toHaveLength(1);
      cfg = upsertModel(cfg, makeEntry({ id: 'm-test-2', displayName: 'Mini' }));
      expect(cfg.models).toHaveLength(2);
      // 覆盖
      cfg = upsertModel(cfg, makeEntry({ id: 'm-test-1', displayName: 'Renamed' }));
      expect(cfg.models).toHaveLength(2);
      expect(cfg.models[0]?.displayName).toBe('Renamed');
    });

    it('remove：仅删 models；activeModelId 指向被删的 → 置 null', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a' }));
      cfg = upsertModel(cfg, makeEntry({ id: 'm-b' }));
      cfg = setActiveModel(cfg, 'm-a');
      expect(cfg.activeModelId).toBe('m-a');
      cfg = removeModel(cfg, 'm-a');
      expect(cfg.models).toHaveLength(1);
      expect(cfg.activeModelId).toBeNull();
    });

    it('remove：activeModelId 指向其他 → 保留', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a' }));
      cfg = upsertModel(cfg, makeEntry({ id: 'm-b' }));
      cfg = setActiveModel(cfg, 'm-b');
      cfg = removeModel(cfg, 'm-a');
      expect(cfg.activeModelId).toBe('m-b');
    });

    it('setActiveModel：id 不存在 → 抛错（v1.92+ 行为变化）', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a' }));
      // §Bug-fix v1.92+：原静默置 null 改为抛错（用户能感知"设默认失败"）
      expect(() => setActiveModel(cfg, 'm-b')).toThrow(/model id not in catalog/);
    });
    it('setActiveModel：id === null → 合法（清空默认）', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ id: 'm-a' }));
      cfg = setActiveModel(cfg, 'm-a');
      cfg = setActiveModel(cfg, null);
      expect(cfg.activeModelId).toBeNull();
    });
  });

  describe('buildModelEntry', () => {
    it('自动补 id / 时间戳；modelType 缺省 openai', () => {
      const e = buildModelEntry(
        { displayName: 'X', model: 'gpt-4o', apiKey: 'sk-1', maxContext: 1000 },
        { now: () => FIXED_NOW },
      );
      expect(e.id).toMatch(/^m-/);
      expect(e.modelType).toBe('openai');
      expect(e.createdAt).toBe(FIXED_NOW);
    });
    it('显式 id 透传', () => {
      const e = buildModelEntry(
        { id: 'm-fixed', displayName: 'X', model: 'g', apiKey: 'k', maxContext: 1 },
        { now: () => FIXED_NOW },
      );
      expect(e.id).toBe('m-fixed');
    });
    it('baseUrl 空字符串不写入', () => {
      const e = buildModelEntry(
        { displayName: 'X', model: 'g', apiKey: 'k', maxContext: 1, baseUrl: '' },
        { now: () => FIXED_NOW },
      );
      expect(e.baseUrl).toBeUndefined();
    });

    // §Effort：思考深度档位
    it('effort 缺省 → 不写入 effort 字段（未设置）', () => {
      const e = buildModelEntry(
        { displayName: 'X', model: 'g', apiKey: 'k', maxContext: 1 },
        { now: () => FIXED_NOW },
      );
      expect(e.effort).toBeUndefined();
    });

    it('effort 合法档位 → 写入', () => {
      const e = buildModelEntry(
        { displayName: 'X', model: 'g', apiKey: 'k', maxContext: 1, effort: 'xhigh' },
        { now: () => FIXED_NOW },
      );
      expect(e.effort).toBe('xhigh');
    });

    it('effort 非法值（如 none）→ 不写入（避免透传到服务端触发 400）', () => {
      const e = buildModelEntry(
        {
          displayName: 'X',
          model: 'g',
          apiKey: 'k',
          maxContext: 1,
          effort: 'none' as never,
        },
        { now: () => FIXED_NOW },
      );
      expect(e.effort).toBeUndefined();
    });
  });

  describe('save / load roundtrip', () => {
    it('写盘后再读 → 字段一致', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry());
      cfg = upsertModel(cfg, makeEntry({ id: 'm-b', displayName: 'B' }));
      cfg = setActiveModel(cfg, 'm-b');
      saveModelsConfigAt(tmpDir, cfg);
      const loaded = loadModelsConfigAt(tmpDir);
      expect(loaded.models).toHaveLength(2);
      expect(loaded.activeModelId).toBe('m-b');
    });

    // §Effort：档位跨写盘/读盘保持
    it('effort 写盘后再读 → 档位保持', () => {
      let cfg = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry({ effort: 'medium' }));
      saveModelsConfigAt(tmpDir, cfg);
      expect(loadModelsConfigAt(tmpDir).models[0]?.effort).toBe('medium');
    });

    it('磁盘坏 JSON → 兜底默认', () => {
      writeFileSync(join(tmpDir, 'models.json'), '{not json', 'utf-8');
      const cfg = loadModelsConfigAt(tmpDir);
      expect(cfg).toEqual(defaultModelsConfig());
    });
  });

  describe('normalize（容错）', () => {
    it('缺字段 → 丢弃该条；保留合法条', () => {
      const raw: unknown = {
        version: 1,
        activeModelId: 'm-test-1',
        models: [
          makeEntry(),
          { id: '', displayName: 'X', model: 'g', apiKey: 'k', maxContext: 1 }, // id 缺
          { id: 'm-bad', displayName: 'X', model: '', apiKey: 'k', maxContext: 1 }, // model 缺
          { id: 'm-bad2', displayName: 'X', model: 'g', apiKey: 'k', maxContext: -1 }, // maxContext 非法
        ],
      };
      // 走 loadModelsConfigFromPath 内部 normalize
      writeFileSync(join(tmpDir, 'models.json'), JSON.stringify(raw), 'utf-8');
      const cfg = loadModelsConfigAt(tmpDir);
      expect(cfg.models).toHaveLength(1);
      expect(cfg.activeModelId).toBe('m-test-1'); // 合法条的 id
    });

    it('activeModelId 指向不存在的条 → 置 null', () => {
      const raw: unknown = {
        version: 1,
        activeModelId: 'm-ghost',
        models: [makeEntry()],
      };
      writeFileSync(join(tmpDir, 'models.json'), JSON.stringify(raw), 'utf-8');
      const cfg = loadModelsConfigAt(tmpDir);
      expect(cfg.activeModelId).toBeNull();
    });

    it('非对象 root → 兜底默认', () => {
      writeFileSync(join(tmpDir, 'models.json'), 'null', 'utf-8');
      expect(loadModelsConfigAt(tmpDir)).toEqual(defaultModelsConfig());
    });

    // §Effort：不可信 JSON 里的非法档位必须被丢弃
    it('effort 非法值 → 归一为「未设置」（不写盘）', () => {
      const raw: unknown = {
        version: 1,
        activeModelId: 'm-test-1',
        models: [
          { ...makeEntry(), effort: 'none' },
          { ...makeEntry({ id: 'm-ok' }), effort: 'high' },
        ],
      };
      writeFileSync(join(tmpDir, 'models.json'), JSON.stringify(raw), 'utf-8');
      const cfg = loadModelsConfigAt(tmpDir);
      expect(cfg.models).toHaveLength(2);
      const bad = cfg.models.find((m) => m.id === 'm-test-1');
      const good = cfg.models.find((m) => m.id === 'm-ok');
      expect(bad?.effort).toBeUndefined();
      expect(good?.effort).toBe('high');
    });

    it('effort 缺省 → 归一为「未设置」', () => {
      const raw: unknown = { version: 1, activeModelId: 'm-test-1', models: [makeEntry()] };
      writeFileSync(join(tmpDir, 'models.json'), JSON.stringify(raw), 'utf-8');
      expect(loadModelsConfigAt(tmpDir).models[0]?.effort).toBeUndefined();
    });
  });

  describe('redactApiKey', () => {
    it.each([
      [null, '(none)'],
      [undefined, '(none)'],
      ['', '(none)'],
      ['abcd', '****'],
      ['sk-1234567890', '****7890'],
    ])('redactApiKey(%j) === %j', (input, expected) => {
      expect(redactApiKey(input as string | null | undefined)).toBe(expected);
    });
  });

  describe('describeModelsConfig', () => {
    it('反映 count + active', () => {
      let cfg: ModelsConfigFile = defaultModelsConfig();
      cfg = upsertModel(cfg, makeEntry());
      cfg = setActiveModel(cfg, 'm-test-1');
      const d = describeModelsConfig(cfg);
      expect(d.count).toBe(1);
      expect(d.hasDefault).toBe(true);
      expect(d.activeModelId).toBe('m-test-1');
    });
  });
});
