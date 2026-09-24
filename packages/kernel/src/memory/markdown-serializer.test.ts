// SPEC §7.4 / §19 M3-06 — Markdown 双写序列化单测
//   覆盖：
//     1. MemoryEntry → MemoryMarkdown → Markdown 文本 → 解析回 MemoryEntry 双向等价
//     2. 序列化格式符合 §7.4 规范性（YAML frontmatter + ## 上下文 分段）
//     3. parseMemoryMarkdown 错误路径：缺 frontmatter / 缺 id / 缺 kind
//     4. InMemoryFileSystem + DefaultMarkdownWriter：write / read / list / remove
//     5. reconcileFromMarkdown：扫描磁盘 Markdown → SQLite 等价列表

import {
  type IsoTimestamp,
  type MemoryEntry,
  type MemoryKind,
  newMemoryId,
  parseMemoryMarkdown,
  serializeMemoryMarkdown,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  DefaultMarkdownWriter,
  emptyMemoryMarkdown,
  entryToMarkdown,
  InMemoryFileSystem,
  isValidMemoryMarkdown,
  markdownToEntry,
  memoryMarkdownPath,
  reconcileFromMarkdown,
} from './markdown-serializer.ts';

function makeEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  const id = overrides.id ?? newMemoryId();
  const now = new Date().toISOString() as IsoTimestamp;
  return {
    id,
    layer: 'longterm',
    kind: 'user_preference',
    content: '用户偏好用 pnpm 而非 npm/yarn 管理依赖。',
    scope: {},
    status: 'active',
    confidence: 0.9,
    hitCount: 0,
    lastHitAt: null,
    createdAt: now,
    updatedAt: now,
    source: { type: 'user_explicit', messageId: 'msg_test' as never },
    supersedes: null,
    embeddingKey: null,
    tags: ['tooling', 'package-manager'],
    ...overrides,
  };
}

// 兼容旧导入（markdownSerializerPath 由 entryToMarkdown 调用，本卡不需要单独导出）

// ─── 1. 双向序列化 ────────────────────────────────
describe('Markdown serializer roundtrip (M3-06 §7.4)', () => {
  it('serialize + parse yields equivalent MemoryMarkdown', () => {
    const entry = makeEntry();
    const md = entryToMarkdown(entry);
    const text = serializeMemoryMarkdown(md);
    const parsed = parseMemoryMarkdown(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.frontmatter.id).toBe(entry.id);
      expect(parsed.value.frontmatter.layer).toBe(entry.layer);
      expect(parsed.value.frontmatter.kind).toBe(entry.kind);
      expect(parsed.value.frontmatter.status).toBe(entry.status);
      expect(parsed.value.frontmatter.confidence).toBe(entry.confidence);
      expect(parsed.value.frontmatter.tags).toEqual(entry.tags);
      expect(parsed.value.content).toBe(entry.content);
    }
  });

  it('includes detail under ## 上下文 section', () => {
    const entry = makeEntry({ detail: '在 2026-09-20 的会话中纠正。' });
    const md = entryToMarkdown(entry);
    const text = serializeMemoryMarkdown(md);
    expect(text).toContain('## 上下文');
    expect(text).toContain('在 2026-09-20 的会话中纠正。');
    const parsed = parseMemoryMarkdown(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.detail).toBe('在 2026-09-20 的会话中纠正。');
  });

  it('omits detail section when detail is undefined', () => {
    const entry = makeEntry();
    const text = serializeMemoryMarkdown(entryToMarkdown(entry));
    expect(text).not.toContain('## 上下文');
  });

  it('handles ## Context (English) alias', () => {
    const text = `---
id: mem_test
kind: user_preference
status: active
---
content here

## Context
english detail
`;
    const parsed = parseMemoryMarkdown(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.detail).toBe('english detail');
  });

  it('handles ## context (lowercase) alias', () => {
    const text = `---
id: mem_test
kind: user_preference
status: active
---
content here

## context
lc detail
`;
    const parsed = parseMemoryMarkdown(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.detail).toBe('lc detail');
  });
});

// ─── 2. 解析错误路径 ───────────────────────────────
describe('parseMemoryMarkdown errors (M3-06 §7.4)', () => {
  it('returns error when no frontmatter delimiter', () => {
    const parsed = parseMemoryMarkdown('just plain text');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe('missing_frontmatter');
  });

  it('returns error when only one --- delimiter', () => {
    const parsed = parseMemoryMarkdown('---\nid: x');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe('invalid_frontmatter');
  });

  it('returns error when id is missing', () => {
    const text = `---
kind: user_preference
status: active
---
content
`;
    const parsed = parseMemoryMarkdown(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reason).toBe('missing_id');
      expect(parsed.field).toBe('id');
    }
  });

  it('returns error when kind is missing', () => {
    const text = `---
id: mem_test
status: active
---
content
`;
    const parsed = parseMemoryMarkdown(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe('missing_kind');
  });

  it('returns error when tags is invalid JSON', () => {
    const text = `---
id: mem_test
kind: user_preference
tags: not-json
---
content
`;
    const parsed = parseMemoryMarkdown(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reason).toBe('invalid_value');
      expect(parsed.field).toBe('tags');
    }
  });

  it('defaults missing status to active and missing layer to longterm', () => {
    const text = `---
id: mem_test
kind: user_preference
---
content
`;
    const parsed = parseMemoryMarkdown(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.frontmatter.status).toBe('active');
      expect(parsed.value.frontmatter.layer).toBe('longterm');
    }
  });
});

// ─── 3. isValidMemoryMarkdown helper ────────────────
describe('isValidMemoryMarkdown (M3-06 §7.4)', () => {
  it('returns true for valid markdown', () => {
    const entry = makeEntry();
    const text = serializeMemoryMarkdown(entryToMarkdown(entry));
    expect(isValidMemoryMarkdown(text)).toBe(true);
  });
  it('returns false for malformed input', () => {
    expect(isValidMemoryMarkdown('plain text')).toBe(false);
  });
});

// ─── 4. InMemoryFileSystem + DefaultMarkdownWriter ─────
describe('DefaultMarkdownWriter (M3-06 §7.4 dual-write)', () => {
  it('writes markdown file under <root>/memory/<kind>/<id>.md', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    const entry = makeEntry({ kind: 'workflow' });
    const path = await writer.writeMemoryMarkdown('/userData', entry);
    expect(path).toBe(memoryMarkdownPath('/userData', 'workflow', entry.id));
    expect(await fs.exists(path)).toBe(true);
    const text = await fs.readFile(path);
    expect(text).toContain(entry.id);
    expect(text).toContain('workflow');
  });

  it('reads back the written entry', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    const entry = makeEntry({ kind: 'pitfall' });
    const path = await writer.writeMemoryMarkdown('/userData', entry);
    const read = await writer.readMemoryMarkdown(path);
    expect(read.id).toBe(entry.id);
    expect(read.content).toBe(entry.content);
    expect(read.kind).toBe(entry.kind);
  });

  it('lists all files under <root>/memory/<kind>/', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    await writer.writeMemoryMarkdown('/userData', makeEntry({ kind: 'workflow' }));
    await writer.writeMemoryMarkdown('/userData', makeEntry({ kind: 'workflow' }));
    const paths = await writer.listMemoryMarkdowns('/userData', 'workflow');
    expect(paths).toHaveLength(2);
  });

  it('returns empty array when directory does not exist', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    const paths = await writer.listMemoryMarkdowns('/userData', 'workflow');
    expect(paths).toEqual([]);
  });

  it('removes file by path', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    const entry = makeEntry({ kind: 'decision' });
    const path = await writer.writeMemoryMarkdown('/userData', entry);
    await writer.removeMemoryMarkdown(path);
    expect(await fs.exists(path)).toBe(false);
  });

  it('remove is no-op when file does not exist', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    await expect(
      writer.removeMemoryMarkdown('/userData/memory/decision/missing.md'),
    ).resolves.not.toThrow();
  });
});

// ─── 5. reconcileFromMarkdown ─────────────────────────
describe('reconcileFromMarkdown (M3-06 §7.4 启动 reconcile)', () => {
  it('returns empty when no markdown files exist', async () => {
    const fs = new InMemoryFileSystem();
    const out = await reconcileFromMarkdown('/userData', 'workflow', fs);
    expect(out).toEqual([]);
  });

  it('returns parsed entries from disk', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    const e1 = makeEntry({ kind: 'architecture_fact' });
    const e2 = makeEntry({ kind: 'architecture_fact' });
    const p1 = await writer.writeMemoryMarkdown('/userData', e1);
    const p2 = await writer.writeMemoryMarkdown('/userData', e2);
    const out = await reconcileFromMarkdown('/userData', 'architecture_fact', fs);
    expect(out).toHaveLength(2);
    const ids = out.map((o) => o.entry.id);
    expect(ids).toContain(e1.id);
    expect(ids).toContain(e2.id);
    const paths = out.map((o) => o.path);
    expect(paths).toContain(p1);
    expect(paths).toContain(p2);
  });

  it('skips malformed files', async () => {
    const fs = new InMemoryFileSystem();
    await fs.writeFile('/userData/memory/workflow/bad.md', 'plain text');
    const out = await reconcileFromMarkdown('/userData', 'workflow', fs);
    expect(out).toEqual([]);
  });
});

// ─── 6. emptyMemoryMarkdown helper ─────────────────────
describe('emptyMemoryMarkdown (M3-06 §7.4)', () => {
  it('returns a blank MemoryMarkdown with sane defaults', () => {
    const m = emptyMemoryMarkdown({ kind: 'decision' as MemoryKind });
    expect(m.frontmatter.kind).toBe('decision');
    expect(m.frontmatter.layer).toBe('longterm');
    expect(m.frontmatter.status).toBe('active');
    expect(m.frontmatter.confidence).toBe(0.5);
    expect(m.frontmatter.tags).toEqual([]);
    expect(m.content).toBe('');
  });

  it('respects provided id and layer override', () => {
    const id = newMemoryId();
    const m = emptyMemoryMarkdown({ id, kind: 'pitfall', layer: 'project', status: 'candidate' });
    expect(m.frontmatter.id).toBe(id);
    expect(m.frontmatter.layer).toBe('project');
    expect(m.frontmatter.status).toBe('candidate');
  });
});

// ─── 7. markdownToEntry ──────────────────────────────────
describe('markdownToEntry (M3-06 §7.4)', () => {
  it('produces entry with sensible defaults for scope/source', () => {
    const m = entryToMarkdown(makeEntry({ detail: 'some detail' }));
    const e = markdownToEntry(m);
    expect(e.id).toBe(m.frontmatter.id);
    expect(e.content).toBe(m.content);
    expect(e.detail).toBe('some detail');
    expect(e.scope).toEqual({});
    expect(e.hitCount).toBe(0);
    expect(e.supersedes).toBeNull();
    expect(e.embeddingKey).toBeNull();
    if (e.source.type === 'file_import') {
      expect(e.source.path).toBe('');
    } else {
      throw new Error('expected file_import source');
    }
  });
});
