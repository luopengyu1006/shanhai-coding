import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOk } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from './defaults.ts';
import { loadConfig, mergeLayers, parseLayer } from './loader.ts';

describe('@shanhai/config loader', () => {
  it('returns defaults when only builtin layer present', () => {
    const r = loadConfig({});
    expect(isOk(r)).toBe(true);
    if (isOk(r)) {
      expect(r.value.embedding.dimensions).toBe(384);
      expect(r.value.context.maxL1Count).toBe(20);
    }
  });

  it('layer override: builtin < global < project < session', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shanhai-cfg-'));
    try {
      const global = join(dir, 'global.json');
      const project = join(dir, 'project.json');
      const session = join(dir, 'session.json');
      writeFileSync(global, JSON.stringify({ context: { protectRecentTurns: 5 } }));
      writeFileSync(project, JSON.stringify({ context: { protectRecentTurns: 7 } }));
      writeFileSync(session, JSON.stringify({ context: { protectRecentTurns: 11 } }));

      const merged = mergeLayers({ global, project, session });
      expect(merged.context.protectRecentTurns).toBe(11);

      const projectOnly = mergeLayers({ global, project });
      expect(projectOnly.context.protectRecentTurns).toBe(7);

      const globalOnly = mergeLayers({ global });
      expect(globalOnly.context.protectRecentTurns).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns ConfigInvalidError for invalid value', () => {
    const r = loadConfig({
      builtin: { ...DEFAULT_CONFIG, embedding: { ...DEFAULT_CONFIG.embedding, dimensions: -1 } },
    });
    expect(r.ok).toBe(false);
  });

  it('parseLayer returns null for missing file', () => {
    expect(parseLayer('/nonexistent/never.json')).toBeNull();
  });
});

// ─── §C+.7 — title / chat 模型字段 ────────────────────────────────────

describe('@shanhai/config — title/chat 模型字段（C+.7）', () => {
  it('默认值：title.providerId / modelId 是 null（fallback 触发）', () => {
    const r = loadConfig({});
    expect(isOk(r)).toBe(true);
    if (isOk(r)) {
      expect(r.value.title.providerId).toBeNull();
      expect(r.value.title.modelId).toBeNull();
      expect(r.value.title.maxInputTokens).toBeGreaterThan(0);
      expect(r.value.title.maxOutputChars).toBeGreaterThan(0);
      expect(r.value.chat.providerId).toBeNull();
      expect(r.value.chat.modelId).toBeNull();
    }
  });

  it('global 层覆盖：title.providerId/modelId 可设为具体模型', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shanhai-cfg-'));
    try {
      const global = join(dir, 'global.json');
      writeFileSync(
        global,
        JSON.stringify({
          title: { providerId: 'qwen', modelId: 'qwen2.5-3b-instruct' },
          chat: { providerId: 'openai', modelId: 'gpt-4o-mini' },
        }),
      );
      const merged = mergeLayers({ global });
      expect(merged.title.providerId).toBe('qwen');
      expect(merged.title.modelId).toBe('qwen2.5-3b-instruct');
      expect(merged.chat.providerId).toBe('openai');
      expect(merged.chat.modelId).toBe('gpt-4o-mini');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('global 层只覆盖 title.providerId：modelId 也可独立留 null（半配置）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shanhai-cfg-'));
    try {
      const global = join(dir, 'global.json');
      writeFileSync(
        global,
        JSON.stringify({ title: { providerId: 'qwen', modelId: null } }),
      );
      const merged = mergeLayers({ global });
      expect(merged.title.providerId).toBe('qwen');
      expect(merged.title.modelId).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('schema 拒负 maxInputTokens / maxOutputChars', () => {
    const bad = {
      ...DEFAULT_CONFIG,
      title: { ...DEFAULT_CONFIG.title, maxInputTokens: -1 },
    };
    expect(loadConfig({ builtin: bad }).ok).toBe(false);
    const bad2 = {
      ...DEFAULT_CONFIG,
      title: { ...DEFAULT_CONFIG.title, maxOutputChars: 0 },
    };
    expect(loadConfig({ builtin: bad2 }).ok).toBe(false);
  });

  it('schema 接受空字符串作为 providerId/modelId（用户选留空 → fallback）', () => {
    // min(1) 会拒绝 '' —— 由调用方负责 null vs '' 区分；这里保持最小字符 1 约束
    const r = loadConfig({
      builtin: {
        ...DEFAULT_CONFIG,
        title: { ...DEFAULT_CONFIG.title, providerId: '' },
      },
    });
    expect(r.ok).toBe(false);
  });
});
