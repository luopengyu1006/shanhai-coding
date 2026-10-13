import type { ReactNode } from 'react';
import { UncommittedSnapshotBanner } from '../components/banners/UncommittedSnapshotBanner.tsx';

export function UncommittedSnapshotBannerPreview(): ReactNode {
  return (
    <UncommittedSnapshotBanner
      probe={{
        hasUncommitted: true,
        checkpointId: 'cp-2026-10-13T10-00-00-000Z-abc',
        reason: 'pending write to src/main.ts',
      }}
      onKeep={() => undefined}
      onRollback={() => undefined}
      busy={false}
    />
  );
}
