import type { ReactNode } from 'react';
import {
  CheckpointDiffPreview,
  type CheckpointDiffPreviewFile,
} from '../components/trace/CheckpointDiffPreview.tsx';

const FILES: readonly CheckpointDiffPreviewFile[] = [
  { path: 'src/main.ts', changeType: 'modified', additions: 12, deletions: 4 },
  { path: 'src/lib/foo.ts', changeType: 'added', additions: 38, deletions: 0 },
  { path: 'src/lib/bar.ts', changeType: 'deleted', additions: 0, deletions: 22 },
];

export function CheckpointDiffPreviewPreview(): ReactNode {
  return (
    <div style={{ maxWidth: 720 }}>
      <CheckpointDiffPreview
        fromCheckpointId="cp-2"
        toCheckpointId="cp-3"
        files={FILES}
        totalAdditions={50}
        totalDeletions={26}
      />
    </div>
  );
}
