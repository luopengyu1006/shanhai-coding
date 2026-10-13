import type { ReactNode } from 'react';
import { Dashboard } from '../components/dashboard/Dashboard.tsx';

export function DashboardPreview(): ReactNode {
  return (
    <div style={{ width: 320 }}>
      <Dashboard
        contextUsageRatio={0.42}
        cachedRatio={0.56}
        promptCost={0.83}
        completionCost={0.66}
        cachedCost={0.0}
        totalCost={1.49}
      />
    </div>
  );
}
