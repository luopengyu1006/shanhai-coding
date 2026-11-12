// §llm-resilience P3：models.json 的备用模型链解析。
//
// 语义约定（改动时必须保持）：
//   - 第一项永远是当前生效卡（session 绑定 → catalog.activeModelId）；
//   - 后续项 = 主卡 fallbackModelIds，按声明顺序；
//   - 没有 apiKey 的卡不进链（拿它当备用只会多等一轮网络超时）；
//   - 去重，且不允许「自己降级自己」；
//   - 主卡不存在 / 无 key → 返回 []（调用方走 echo / 报错兜底）。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildModelEntry,
  type ModelCatalogEntry,
  type ModelsConfigFile,
  resolveProviderChain,
} from './models-config.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shanhai-models-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function card(id: string, over: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    id,
    displayName: id,
    modelType: 'openai',
    model: `model-${id}`,
    apiKey: `sk-${id}`,
    maxContext: 128_000,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function writeCatalog(cfg: ModelsConfigFile): void {
  writeFileSync(join(dir, 'models.json'), JSON.stringify(cfg), 'utf-8');
}

describe('resolveProviderChain (§llm-resilience P3)', () => {
  it('主卡 + 备用链按声明顺序返回', () => {
    writeCatalog({
      version: 1,
      activeModelId: 'a',
      models: [card('a', { fallbackModelIds: ['b', 'c'] }), card('b'), card('c')],
    });

    expect(resolveProviderChain(dir, null).map((m) => m.id)).toEqual(['a', 'b', 'c']);
  });

  it('session 绑定优先于 catalog 默认', () => {
    writeCatalog({
      version: 1,
      activeModelId: 'a',
      models: [card('a'), card('b', { fallbackModelIds: ['c'] }), card('c')],
    });

    expect(resolveProviderChain(dir, 'b').map((m) => m.id)).toEqual(['b', 'c']);
  });

  it('跳过无 apiKey 的备用卡 / 去重 / 不自引用', () => {
    writeCatalog({
      version: 1,
      activeModelId: 'a',
      models: [
        card('a', { fallbackModelIds: ['a', 'b', 'nokey', 'b'] }),
        card('b'),
        card('nokey', { apiKey: '' }),
      ],
    });

    expect(resolveProviderChain(dir, null).map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('主卡不存在 / 无 apiKey → 空链', () => {
    writeCatalog({ version: 1, activeModelId: 'missing', models: [card('a')] });
    expect(resolveProviderChain(dir, null)).toEqual([]);

    writeCatalog({ version: 1, activeModelId: 'a', models: [card('a', { apiKey: '' })] });
    expect(resolveProviderChain(dir, null)).toEqual([]);
  });

  it('没有 fallbackModelIds → 只有主卡（与改造前行为一致）', () => {
    writeCatalog({ version: 1, activeModelId: 'a', models: [card('a')] });
    expect(resolveProviderChain(dir, null).map((m) => m.id)).toEqual(['a']);
  });
});

describe('buildModelEntry fallbackModelIds 清洗', () => {
  it('丢弃空串 / 重复 / 自引用', () => {
    const entry = buildModelEntry(
      {
        displayName: 'A',
        model: 'model-a',
        apiKey: 'sk',
        maxContext: 1000,
        fallbackModelIds: ['', '   ', 'b', 'b', 'a'],
      },
      { id: 'a', now: () => '2026-01-01T00:00:00.000Z' },
    );
    expect(entry.fallbackModelIds).toEqual(['b']);
  });

  it('未声明备用链 → 不写该字段', () => {
    const entry = buildModelEntry(
      { displayName: 'A', model: 'model-a', apiKey: 'sk', maxContext: 1000 },
      { id: 'a', now: () => '2026-01-01T00:00:00.000Z' },
    );
    expect(entry.fallbackModelIds).toBeUndefined();
  });
});
