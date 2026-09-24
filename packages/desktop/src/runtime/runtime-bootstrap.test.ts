import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentVersion as _currentVersion } from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapRuntime, heartbeat } from './runtime-bootstrap.ts';

describe('Runtime bootstrap', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-rt-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('boots into ready and shuts down to exited', async () => {
    const rt = await bootstrapRuntime({ dataDir: dir });
    expect(rt.state()).toBe('ready');
    expect(await heartbeat(rt)).toBe('ready');
    await rt.shutdown();
    expect(rt.state()).toBe('exited');
  });

  it('exposes sessionRepo, eventStore, toolRegistry, pipeline, orchestrator', async () => {
    const rt = await bootstrapRuntime({ dataDir: dir });
    expect(typeof rt.sessionRepo.create).toBe('function');
    expect(typeof rt.eventStore.append).toBe('function');
    expect(typeof rt.toolRegistry.register).toBe('function');
    expect(typeof rt.pipeline.run).toBe('function');
    expect(typeof rt.orchestrator.start).toBe('function');
    await rt.shutdown();
  });

  it('applies DB migrations on boot', async () => {
    const rt = await bootstrapRuntime({ dataDir: dir });
    const row = _currentVersion(
      (rt.sessionRepo as unknown as { db: import('@shanhai/storage').DbHandle }).db,
    );
    expect(row).toBeGreaterThanOrEqual(1);
    await rt.shutdown();
  });

  it('boot is idempotent (calling twice keeps state stable)', async () => {
    const a = await bootstrapRuntime({ dataDir: dir });
    const b = await bootstrapRuntime({ dataDir: dir });
    expect(a.state()).toBe('ready');
    expect(b.state()).toBe('ready');
    await a.shutdown();
    await b.shutdown();
  });
});
