import type { ReactNode } from 'react';
import { Dashboard } from '../components/dashboard/Dashboard.tsx';

export function DashboardPreview(): ReactNode {
  return (
    <div style={{ width: 320 }}>
      <Dashboard
        sessionDashboard={{
          contextUsedTokens: 8_234,
          contextWindowTokens: 120_000,
          promptTokens: 12_300,
          completionTokens: 7_800,
          cachedTokens: 4_500,
          cacheHitRatio: 0.366,
          status: 'ready',
          lastUpdatedAt: null,
        }}
      />
    </div>
  );
}
