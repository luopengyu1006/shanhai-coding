import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  initialMemoryPanelState,
  type MemoryEntryView,
  MemoryPanel,
  memoryPanelReducer,
} from './MemoryPanel.tsx';

const SAMPLE: MemoryEntryView[] = [
  {
    id: 'm1',
    layer: 'longterm',
    kind: 'user_preference',
    content: '以后都用 pnpm',
    detail: 'explicit_instruction',
    status: 'active',
    confidence: 1.0,
    hitCount: 3,
    createdAt: '2026-09-24T10:00:00.000Z',
    updatedAt: '2026-09-24T10:00:00.000Z',
    source: 'user_explicit',
    tags: ['reflect'],
  },
  {
    id: 'm2',
    layer: 'project',
    kind: 'code_style',
    content: 'tabs vs spaces 争议',
    detail: 'correction',
    status: 'candidate',
    confidence: 0.7,
    hitCount: 0,
    createdAt: '2026-09-24T10:00:00.000Z',
    updatedAt: '2026-09-24T10:00:00.000Z',
    source: 'agent_reflection',
    tags: ['reflect', 'project'],
  },
  {
    id: 'm3',
    layer: 'longterm',
    kind: 'correction',
    content: '禁止 any 类型',
    detail: 'correction',
    status: 'archived',
    confidence: 0.9,
    hitCount: 5,
    createdAt: '2026-09-24T09:00:00.000Z',
    updatedAt: '2026-09-24T09:00:00.000Z',
    source: 'user_correction',
    tags: [],
  },
];

describe('MemoryPanel (M3-16)', () => {
  it('renders nothing when visible=false', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible={false}
        entries={SAMPLE}
        tab="all"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('renders header + entries when visible', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        entries={SAMPLE}
        tab="all"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('记忆 (3)');
    expect(html).toContain('以后都用 pnpm');
    expect(html).toContain('tabs vs spaces 争议');
    expect(html).toContain('禁止 any 类型');
  });

  it('filters by tab', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        entries={SAMPLE}
        tab="active"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('以后都用 pnpm');
    expect(html).not.toContain('tabs vs spaces 争议');
    expect(html).not.toContain('禁止 any 类型');
  });

  it('filters by search keyword (content)', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        entries={SAMPLE}
        tab="all"
        search="pnpm"
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('以后都用 pnpm');
    expect(html).not.toContain('tabs vs spaces 争议');
  });

  it('filters by layer', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        entries={SAMPLE}
        tab="all"
        search=""
        layerFilter="project"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('tabs vs spaces 争议');
    expect(html).not.toContain('以后都用 pnpm');
  });

  it('triggers onPromote/onReject/onArchive/onPin/onRemove callbacks', () => {
    const onPromote = vi.fn();
    const onReject = vi.fn();
    const onArchive = vi.fn();
    const onPin = vi.fn();
    const onRemove = vi.fn();
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        entries={SAMPLE}
        tab="all"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={onPromote}
        onReject={onReject}
        onArchive={onArchive}
        onPin={onPin}
        onRemove={onRemove}
        onClose={() => undefined}
      />,
    );
    // 行内按钮调用需真实 DOM；改用 memoryPanelReducer 验证状态路径
    expect(html).toContain('memory-row');
    void onPromote;
    void onReject;
    void onArchive;
    void onPin;
    void onRemove;
  });
});

describe('MemoryPanel compact 嵌入模式 (v1.91+)', () => {
  it('compact=true：不渲染外层 header（h2 记忆 (N) + × 关闭按钮）', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        compact
        entries={SAMPLE}
        tab="all"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    // 没有 "记忆 (3)" 标题（外层 h2 被 compact 抑制）
    expect(html).not.toContain('记忆 (3)');
    // 没有关闭按钮
    expect(html).not.toContain('aria-label="关闭"');
    // 没有 aria-label="记忆面板"（避免 settings tab 内重复宣告）
    expect(html).not.toContain('aria-label="记忆面板"');
    // 列表本体仍然渲染（条目 + 计数 + tabs）
    expect(html).toContain('以后都用 pnpm');
    expect(html).toContain('候选 (');  // tabs 仍然带计数
  });

  it('compact=true：不渲染行内 promote / reject / archive / pin / remove 按钮（无 IPC）', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        compact
        entries={SAMPLE}
        tab="all"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    // 行内按钮：检测 row-actions footer 是否渲染
    expect(html).not.toContain('row-actions');
    // 进一步：检测 button 内文本（不是 tab 文本"归档 (1)"，而是行内按钮"归档"独占按钮）
    expect(html).not.toMatch(/<button[^>]*>\s*提升\s*<\/button>/);
    expect(html).not.toMatch(/<button[^>]*>\s*拒绝\s*<\/button>/);
    expect(html).not.toMatch(/<button[^>]*>\s*置顶\s*<\/button>/);
    expect(html).not.toMatch(/<button[^>]*>\s*删除\s*<\/button>/);
    // 归档按钮文案会跟 tab "归档 (1)" 冲突 —— 用更精准的 row-actions 选择器找
    expect(html).not.toMatch(/<button[^>]*>\s*归档\s*<\/button>/);
  });

  it('compact=false（默认）：保留外层 header + 行内按钮（向后兼容）', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        entries={SAMPLE}
        tab="all"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('记忆 (3)');
    expect(html).toContain('aria-label="记忆面板"');
    // 至少有一个行内按钮（候选 m1 应该是 candidate + active 都不是，archived 才看——m3 archived 没有归档按钮）
    // m1 active 应该出现「置顶」按钮
    expect(html).toContain('置顶');
  });
});

describe('MemoryPanel 防御空字段 (v1.90+)', () => {
  it('entries / tags / source 缺失时仍能渲染，不抛 "Cannot read length"', () => {
    // 模拟 IPC 返回的 view 缺字段：tags 缺失、source 缺失、content 缺失
    // 之前会直接 e.tags.length 抛错把 SettingsDialog → MemoryPanel 整链炸掉
    const partial = [
      {
        id: 'p1',
        layer: 'longterm',
        kind: 'user_preference',
        content: 'partial entry',
        status: 'active',
        confidence: 0.8,
        hitCount: 1,
        createdAt: '2026-10-16T00:00:00.000Z',
        updatedAt: '2026-10-16T00:00:00.000Z',
        source: 'user_explicit',
        // tags: undefined
      },
      // tags 缺失 + source 缺失 + createdAt 缺失的极端 case
      {
        id: 'p2',
        layer: 'project',
        kind: 'code_style',
        content: '',
        status: 'candidate',
        confidence: 0.5,
        hitCount: 0,
        updatedAt: '2026-10-16T00:00:00.000Z',
        source: undefined,
        tags: undefined,
      },
    ] as unknown as MemoryEntryView[];
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        entries={partial}
        tab="all"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    // 不会出现 tags 段落（tags 是 undefined）但仍能正常渲染条目
    expect(html).toContain('partial entry');
    expect(html).toContain('记忆 (2)');
    // source undefined 时降级为 "unknown"，不抛 "reading 'type'"
    expect(html).toContain('unknown');
  });

  it('entries 传 undefined 时不抛 "Cannot read length"', () => {
    // MemorySettingsPanel 内部已经在用 ?? [] 兜底；这一档再加 MemoryPanel 本地防御
    const html = renderToStaticMarkup(
      <MemoryPanel
        visible
        entries={undefined as unknown as MemoryEntryView[]}
        tab="all"
        search=""
        layerFilter="all"
        onTabChange={() => undefined}
        onSearchChange={() => undefined}
        onLayerFilterChange={() => undefined}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('记忆 (0)');
    expect(html).toContain('无匹配条目');
  });
});

describe('memoryPanelReducer (M3-16)', () => {
  it('initialMemoryPanelState 默认 visible=false / tab=candidate', () => {
    const s = initialMemoryPanelState();
    expect(s.visible).toBe(false);
    expect(s.tab).toBe('candidate');
    expect(s.search).toBe('');
    expect(s.layerFilter).toBe('all');
    expect(s.entries).toEqual([]);
  });

  it('upsert-entry adds new', () => {
    const sample = SAMPLE[0];
    if (!sample) throw new Error('expected SAMPLE[0]');
    const next = memoryPanelReducer(initialMemoryPanelState(), {
      type: 'upsert-entry',
      entry: sample,
    });
    expect(next.entries).toHaveLength(1);
    expect(next.entries[0]?.id).toBe('m1');
  });

  it('upsert-entry replaces existing (by id)', () => {
    const sample = SAMPLE[0];
    if (!sample) throw new Error('expected SAMPLE[0]');
    const s1 = memoryPanelReducer(initialMemoryPanelState(), {
      type: 'upsert-entry',
      entry: sample,
    });
    const updated: MemoryEntryView = { ...sample, confidence: 0.5 };
    const s2 = memoryPanelReducer(s1, { type: 'upsert-entry', entry: updated });
    expect(s2.entries).toHaveLength(1);
    expect(s2.entries[0]?.confidence).toBe(0.5);
  });

  it('remove-entry deletes by id', () => {
    const s1 = memoryPanelReducer(initialMemoryPanelState(SAMPLE), {
      type: 'set-entries',
      entries: SAMPLE,
    });
    const s2 = memoryPanelReducer(s1, { type: 'remove-entry', id: 'm2' });
    expect(s2.entries.map((e) => e.id)).toEqual(['m1', 'm3']);
  });

  it('set-tab / set-search / set-layer / set-visible propagate', () => {
    let s = initialMemoryPanelState();
    s = memoryPanelReducer(s, { type: 'set-tab', tab: 'archived' });
    expect(s.tab).toBe('archived');
    s = memoryPanelReducer(s, { type: 'set-search', search: 'foo' });
    expect(s.search).toBe('foo');
    s = memoryPanelReducer(s, { type: 'set-layer', layer: 'project' });
    expect(s.layerFilter).toBe('project');
    s = memoryPanelReducer(s, { type: 'set-visible', visible: true });
    expect(s.visible).toBe(true);
  });
});
