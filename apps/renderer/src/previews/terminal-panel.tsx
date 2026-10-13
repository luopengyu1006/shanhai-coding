import type { ReactNode } from 'react';
import {
  TerminalInput,
  type TerminalTab,
  TerminalTabs,
  TerminalView,
} from '../components/terminal/TerminalPanel.tsx';

const TABS: TerminalTab[] = [
  {
    id: 't1',
    title: 'shell-1',
    terminalId: 'term-001',
    alive: true,
    output: ['$ pnpm verify\n', 'vitest 2111 ✓\n', '$ '],
    inputDraft: '',
  },
  {
    id: 't2',
    title: 'shell-2',
    terminalId: 'term-002',
    alive: false,
    output: ['exited\n'],
    inputDraft: '',
  },
];

export function TerminalPanelPreview(): ReactNode {
  return (
    <div style={{ maxWidth: 720 }}>
      <div className="terminal-panel">
        <TerminalTabs
          tabs={TABS}
          activeId="t1"
          onSelect={() => undefined}
          onClose={() => undefined}
        />
        <TerminalView tab={TABS[0] as TerminalTab} />
        <TerminalInput
          tabId="t1"
          draft=""
          onChange={() => undefined}
          onSubmit={() => undefined}
          disabled={false}
        />
      </div>
    </div>
  );
}
