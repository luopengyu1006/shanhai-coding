import type { ReactNode } from 'react';
import { PermissionDialog } from '../components/permission/PermissionDialog.tsx';

export function PermissionDialogPreview(): ReactNode {
  return (
    <div
      style={{
        position: 'relative',
        height: 320,
        background: 'var(--zh-bg)',
        borderRadius: 8,
        overflow: 'hidden',
      }}
    >
      <PermissionDialog
        visible
        tool="write_file"
        tier="write"
        argsSummary='{ path: "src/main.ts", content: "..." }'
        onDecide={() => undefined}
      />
    </div>
  );
}
