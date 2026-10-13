import type { ReactNode } from 'react';
import {
  type InjectedMemoryView,
  InjectionPreview,
} from '../components/injection/InjectionPreview.tsx';

const ENTRIES: InjectedMemoryView[] = [
  {
    id: 'mem-1',
    layer: 'longterm',
    kind: 'preference',
    content: 'User prefers concise responses',
    injectedText: 'User prefers concise responses, max 3 paragraphs.',
    tokens: 12,
    truncated: false,
    rank: 0,
  },
  {
    id: 'mem-2',
    layer: 'project',
    kind: 'convention',
    content: 'Project uses pnpm',
    injectedText: 'Project uses pnpm; avoid npm/yarn scripts.',
    tokens: 10,
    truncated: false,
    rank: 1,
  },
  {
    id: 'mem-3',
    layer: 'working',
    kind: 'task-context',
    content: 'Last user request was about…',
    injectedText: 'Last user request was about implement',
    tokens: 8,
    truncated: true,
    rank: 2,
  },
];

export function InjectionPreviewPreview(): ReactNode {
  return (
    <div style={{ maxWidth: 720 }}>
      <InjectionPreview
        visible
        entries={ENTRIES}
        omitted={[{ id: 'mem-4', reason: 'budget' }, { reason: 'dedup' }]}
        totalTokens={30}
        budgetTokens={64}
        onClose={() => undefined}
      />
    </div>
  );
}
