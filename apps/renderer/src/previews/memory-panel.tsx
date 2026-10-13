import type { ReactNode } from 'react';
import { type MemoryEntryView, MemoryPanel } from '../components/memory/MemoryPanel.tsx';

const SAMPLE: MemoryEntryView[] = [
  {
    id: 'mem-1',
    layer: 'longterm',
    kind: 'preference',
    content: 'User prefers concise responses, max 3 paragraphs.',
    status: 'pinned',
    confidence: 0.92,
    hitCount: 14,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-10-10T11:00:00.000Z',
    source: 'user',
    tags: ['preference', 'response-style'],
  },
  {
    id: 'mem-2',
    layer: 'project',
    kind: 'convention',
    content: 'Project uses pnpm; avoid npm/yarn scripts.',
    status: 'active',
    confidence: 0.88,
    hitCount: 8,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-12T10:00:00.000Z',
    source: 'project://shanhai-coding',
    tags: ['convention', 'tooling'],
  },
];

export function MemoryPanelPreview(): ReactNode {
  return (
    <div style={{ maxWidth: 720 }}>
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
      />
    </div>
  );
}
