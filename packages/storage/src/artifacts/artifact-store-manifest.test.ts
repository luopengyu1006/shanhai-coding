import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArtifactInput } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactSectionNotFoundError, ArtifactStore } from './artifact-store.ts';

const MD = [
  '# 竞品定价',
  '',
  '## 套餐对比',
  'Basic 10',
  'Pro 20',
  '',
  '## FAQ',
  'Q: 有企业版吗？',
  'A: 没有',
].join('\n');

describe('ArtifactStore manifest', () => {
  let dir: string;
  let store: ArtifactStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-manifest-'));
    store = new ArtifactStore({
      baseDir: dir,
      inlineThreshold: 10,
      maxBytesPerSession: 10 * 1024 * 1024,
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function input(content: string, sessionId = 's1', toolName = 'read_file'): ArtifactInput {
    return {
      sessionId,
      runId: 'r1',
      toolCallId: 'tc1' as never,
      toolName,
      content,
      mimeType: 'text/plain',
    };
  }

  it('persists metadata with kind, scope, tokens and section map', async () => {
    const r = await store.put(input(MD), { path: 'notes/pricing.md', source: 'read_file' });
    expect(r.meta.alias).toBe('a1');
    expect(r.meta.kind).toBe('markdown');
    expect(r.meta.scope).toBe('竞品定价');
    expect(r.meta.tokens).toBeGreaterThan(0);
    expect(r.meta.sha8).toHaveLength(8);
    expect(r.meta.sections.map((s) => s.name)).toEqual(['竞品定价', '套餐对比', 'FAQ']);
  });

  it('assigns sequential short aliases per session', async () => {
    const a = await store.put(input(MD));
    const b = await store.put(input(MD));
    expect([a.meta.alias, b.meta.alias]).toEqual(['a1', 'a2']);
  });

  it('resolves stat by alias and by full id', async () => {
    const r = await store.put(input(MD), { path: 'notes/pricing.md' });
    expect(store.stat('a1').artifactId).toBe(r.meta.artifactId);
    expect(store.stat(r.meta.artifactId).alias).toBe('a1');
  });

  it('lists newest first and filters with find', async () => {
    const first = await store.put(input(MD), { path: 'notes/pricing.md' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await store.put(input('# 另一个标题\n内容'), { path: 'notes/other.md' });

    expect(store.list('s1').map((m) => m.artifactId)).toEqual([
      second.meta.artifactId,
      first.meta.artifactId,
    ]);
    expect(store.find({ text: 'pricing' }, 's1')).toHaveLength(1);
    expect(store.find({ text: '不存在的词' }, 's1')).toHaveLength(0);
    expect(store.find({ pathPrefix: 'notes/' }, 's1')).toHaveLength(2);
  });

  it('reads a named section with exact line bounds', async () => {
    await store.put(input(MD));
    const r = await store.read('a1', { section: '套餐对比' });
    expect(r.content).toBe('## 套餐对比\nBasic 10\nPro 20\n');
    expect(r.startLine).toBe(3);
    expect(r.endLine).toBe(6);
    expect(r.digestOk).toBe(true);
    expect(r.section?.name).toBe('套餐对比');
  });

  it('reads a line range from the whole artifact', async () => {
    await store.put(input(MD));
    const r = await store.read('a1', { offset: 0, limit: 2 });
    expect(r.content).toBe('# 竞品定价\n');
    expect(r.startLine).toBe(1);
    expect(r.endLine).toBe(2);
  });

  it('reports available sections when an anchor misses', async () => {
    await store.put(input(MD));
    await expect(store.read('a1', { section: '并不存在的段落' })).rejects.toBeInstanceOf(
      ArtifactSectionNotFoundError,
    );
    try {
      await store.read('a1', { section: '并不存在的段落' });
    } catch (e) {
      expect((e as ArtifactSectionNotFoundError).available).toContain('套餐对比');
    }
  });

  it('detects content drift and marks the artifact stale', async () => {
    const r = await store.put(input(MD));
    const path = store.filePath('s1', r.meta.artifactId, 'text/plain');
    writeFileSync(path, `${MD}\n篡改`, 'utf-8');
    const read = await store.read('a1');
    expect(read.digestOk).toBe(false);
    expect(store.stat('a1').state).toBe('stale');
  });

  it('returns content with digestOk=false when expectSha8 no longer matches', async () => {
    const r = await store.put(input(MD));
    const read = await store.read('a1', { expectSha8: '00000000' });
    // 软失败：内容仍可取回，调用方用 actualSha8 刷新后再重试
    expect(read.digestOk).toBe(false);
    expect(read.actualSha8).toBe(r.meta.sha8);
    expect(read.content.length).toBeGreaterThan(0);
    expect(store.stat('a1').state).toBe('ok');
  });

  it('records output, read-back and section metrics', async () => {
    await store.put(input(MD), { path: 'notes/pricing.md' });
    await store.read('a1', { section: 'FAQ' });
    const s = store.metrics.snapshot();
    expect(s.calls).toBe(1);
    expect(s.externalizedCalls).toBe(1);
    expect(s.readBackTokens).toBeGreaterThan(0);
    expect(s.sectionReads).toBe(1);
    expect(s.byTool[0]?.toolName).toBe('read_file');
  });

  it('tracks the active working set', async () => {
    await store.put(input(MD));
    await store.put(input(MD));
    await store.read('a2');
    await store.read('a1');
    expect(store.activeIds('s1')).toEqual(['a1', 'a2']);
  });
});
