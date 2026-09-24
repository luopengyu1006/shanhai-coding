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
