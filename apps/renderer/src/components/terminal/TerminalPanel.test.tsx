import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TerminalPanelState, TerminalTab } from './TerminalPanel.tsx';
import { reduceTerminal, TerminalInput, TerminalTabs, TerminalView } from './TerminalPanel.tsx';

function mkTab(id: string, title: string): TerminalTab {
  return { id, title, terminalId: id, alive: true, output: [], inputDraft: '' };
}

describe('Terminal panel (M2-15)', () => {
  it('reducer opens a tab and focuses it', () => {
    const s0: TerminalPanelState = { tabs: [], activeTabId: null };
    const s1 = reduceTerminal(s0, { type: 'openTab', tab: mkTab('t1', 'shell') });
    expect(s1.activeTabId).toBe('t1');
    expect(s1.tabs.length).toBe(1);
  });

  it('reducer ignores duplicate open', () => {
    const s1 = reduceTerminal(
      { tabs: [], activeTabId: null },
      { type: 'openTab', tab: mkTab('t1', 'shell') },
    );
    const s2 = reduceTerminal(s1, { type: 'openTab', tab: mkTab('t1', 'shell') });
    expect(s2.tabs.length).toBe(1);
  });

  it('reducer focuses another tab', () => {
    const s1 = reduceTerminal(
      { tabs: [], activeTabId: null },
      { type: 'openTab', tab: mkTab('t1', 'a') },
    );
    const s2 = reduceTerminal(s1, { type: 'openTab', tab: mkTab('t2', 'b') });
    const s3 = reduceTerminal(s2, { type: 'focusTab', tabId: 't1' });
    expect(s3.activeTabId).toBe('t1');
  });

  it('reducer closes tab and resets active', () => {
    let s: TerminalPanelState = { tabs: [], activeTabId: null };
    s = reduceTerminal(s, { type: 'openTab', tab: mkTab('t1', 'a') });
    s = reduceTerminal(s, { type: 'openTab', tab: mkTab('t2', 'b') });
    s = reduceTerminal(s, { type: 'closeTab', tabId: 't2' });
    expect(s.tabs.length).toBe(1);
    expect(s.activeTabId).toBe('t1');
  });

  it('appendOutput only updates the matched tab', () => {
    let s: TerminalPanelState = { tabs: [], activeTabId: null };
    s = reduceTerminal(s, { type: 'openTab', tab: mkTab('t1', 'a') });
    s = reduceTerminal(s, { type: 'openTab', tab: mkTab('t2', 'b') });
    s = reduceTerminal(s, { type: 'appendOutput', tabId: 't1', chunk: 'hi' });
    expect(s.tabs[0]?.output).toEqual(['hi']);
    expect(s.tabs[1]?.output).toEqual([]);
  });

  it('TerminalTabs renders active state and close button', () => {
    const html = renderToStaticMarkup(
      <TerminalTabs
        tabs={[mkTab('t1', 'shell-1'), mkTab('t2', 'shell-2')]}
        activeId="t1"
        onSelect={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('shell-1');
    expect(html).toContain('shell-2');
    expect(html).toContain('aria-selected="true"');
  });

  it('TerminalView shows alive badge and id', () => {
    const html = renderToStaticMarkup(
      <TerminalView tab={{ ...mkTab('abc', 'srv'), alive: true, output: ['L1'] }} />,
    );
    expect(html).toContain('alive');
    expect(html).toContain('abc');
    expect(html).toContain('L1');
  });

  it('TerminalInput disabled when tab not alive', () => {
    const html = renderToStaticMarkup(
      <TerminalInput
        tabId="t1"
        draft=""
        onChange={() => undefined}
        onSubmit={() => undefined}
        disabled
      />,
    );
    expect(html).toContain('disabled=""');
  });

  it('reducer setInputDraft updates only matched tab', () => {
    let s: TerminalPanelState = { tabs: [], activeTabId: null };
    s = reduceTerminal(s, { type: 'openTab', tab: mkTab('t1', 'a') });
    s = reduceTerminal(s, { type: 'openTab', tab: mkTab('t2', 'b') });
    s = reduceTerminal(s, { type: 'setInputDraft', tabId: 't1', draft: 'ls' });
    expect(s.tabs[0]?.inputDraft).toBe('ls');
    expect(s.tabs[1]?.inputDraft).toBe('');
  });

  it('reducer setAlive updates tab aliveness', () => {
    let s: TerminalPanelState = { tabs: [], activeTabId: null };
    s = reduceTerminal(s, { type: 'openTab', tab: mkTab('t1', 'a') });
    s = reduceTerminal(s, { type: 'setAlive', tabId: 't1', alive: false });
    expect(s.tabs[0]?.alive).toBe(false);
  });
});
