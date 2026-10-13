import type { ReactNode } from 'react';
import {
  CheckpointTimeline,
  type CheckpointTimelineItem,
} from '../components/trace/CheckpointTimeline.tsx';

const ITEMS: readonly CheckpointTimelineItem[] = [
  {
    id: 'cp-3',
    reason: 'periodic',
    fileCount: 8,
    sizeBytes: 4096,
    createdAt: '2026-10-13T10:00:00.000Z',
    message: 'refactor main',
  },
  {
    id: 'cp-2',
    reason: 'before_write_batch',
    fileCount: 3,
    sizeBytes: 1024,
    createdAt: '2026-10-12T18:00:00.000Z',
    message: 'add IPC',
  },
  {
    id: 'cp-1',
    reason: 'run_start',
    fileCount: 1,
    sizeBytes: 256,
    createdAt: '2026-10-12T10:00:00.000Z',
    message: 'init',
  },
];

export function CheckpointTimelinePreview(): ReactNode {
  return (
    <div style={{ maxWidth: 480 }}>
      <CheckpointTimeline
        checkpoints={ITEMS}
        activeCheckpointId="cp-3"
        backend="shadow_git"
        onSelect={() => undefined}
        onRestoreDryRun={() => undefined}
        onRestoreConfirm={() => undefined}
      />
    </div>
  );
}
