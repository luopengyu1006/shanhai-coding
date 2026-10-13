import type { ReactNode } from 'react';
import { ToolCard } from '../components/chat/ToolCard.tsx';

export function ToolCardPreview(): ReactNode {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 720 }}>
      <ToolCard
        name="read_file"
        argsSummary='{ path: "package.json" }'
        status="succeeded"
        durationMs={32}
        isError={false}
      />
      <ToolCard
        name="shell"
        argsSummary='{ command: "pnpm verify" }'
        status="succeeded"
        durationMs={41207}
        isError={false}
      />
      <ToolCard
        name="write_file"
        argsSummary='{ path: "src/main.ts" }'
        status="running"
        isError={false}
      />
      <ToolCard
        name="network"
        argsSummary='{ url: "https://api.example.com" }'
        status="awaiting_permission"
        isError={false}
      />
      <ToolCard
        name="rm"
        argsSummary='{ path: "/tmp/x" }'
        status="failed"
        durationMs={120}
        isError
      />
    </div>
  );
}
