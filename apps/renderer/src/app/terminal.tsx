// SPEC §14.2.1 内嵌终端 UI（xterm.js，多标签，Agent 会话可观察）
// 纯 React 视图组件 + 状态机抽象；xterm.js 渲染由调用方挂载（DOM ref 入口）
// M2 阶段先做面板外壳 + 标签管理 + 输入/输出区展示 + 错误兜底，xterm.js 真实接入放 M5 runtime

import { createContext, type FormEvent, type ReactNode, useContext } from 'react';

export interface TerminalTab {
  id: string;
  title: string;
  terminalId: string;
  alive: boolean;
  output: string[];
  inputDraft: string;
}

export interface TerminalPanelState {
  tabs: TerminalTab[];
  activeTabId: string | null;
}

export type TerminalAction =
  | { type: 'openTab'; tab: TerminalTab }
  | { type: 'closeTab'; tabId: string }
  | { type: 'focusTab'; tabId: string }
  | { type: 'appendOutput'; tabId: string; chunk: string }
  | { type: 'setInputDraft'; tabId: string; draft: string }
  | { type: 'setAlive'; tabId: string; alive: boolean };

export function reduceTerminal(
  state: TerminalPanelState,
  action: TerminalAction,
): TerminalPanelState {
  switch (action.type) {
    case 'openTab': {
      if (state.tabs.some((t) => t.id === action.tab.id)) return state;
      return { tabs: [...state.tabs, action.tab], activeTabId: action.tab.id };
    }
    case 'closeTab': {
      const tabs = state.tabs.filter((t) => t.id !== action.tabId);
      const active = state.activeTabId === action.tabId ? (tabs[0]?.id ?? null) : state.activeTabId;
      return { tabs, activeTabId: active };
    }
    case 'focusTab':
      return { ...state, activeTabId: action.tabId };
    case 'appendOutput': {
      const tabs = state.tabs.map((t) =>
        t.id === action.tabId ? { ...t, output: [...t.output, action.chunk] } : t,
      );
      return { ...state, tabs };
    }
    case 'setInputDraft': {
      const tabs = state.tabs.map((t) =>
        t.id === action.tabId ? { ...t, inputDraft: action.draft } : t,
      );
      return { ...state, tabs };
    }
    case 'setAlive': {
      const tabs = state.tabs.map((t) =>
        t.id === action.tabId ? { ...t, alive: action.alive } : t,
      );
      return { ...state, tabs };
    }
  }
}

export const TerminalContext = createContext<{
  state: TerminalPanelState;
  dispatch: (a: TerminalAction) => void;
  sendInput: (tabId: string, data: string) => void;
  kill: (tabId: string) => void;
} | null>(null);

export function useTerminal() {
  const ctx = useContext(TerminalContext);
  if (!ctx) throw new Error('TerminalProvider missing');
  return ctx;
}

export function TerminalPanel({ children }: { children?: ReactNode }): ReactNode {
  return (
    <div className="terminal-panel" data-component="terminal-panel">
      {children}
    </div>
  );
}

export function TerminalTabs(props: {
  tabs: TerminalTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}): ReactNode {
  return (
    <div className="terminal-tabs" role="tablist">
      {props.tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={props.activeId === t.id}
          data-alive={t.alive}
          className={`terminal-tab ${props.activeId === t.id ? 'active' : ''}`}
          onClick={() => props.onSelect(t.id)}
        >
          {t.title}
          <button
            type="button"
            className="close"
            aria-label="关闭标签"
            onClick={(e) => {
              e.stopPropagation();
              props.onClose(t.id);
            }}
          >
            ×
          </button>
        </button>
      ))}
    </div>
  );
}

export function TerminalView({ tab }: { tab: TerminalTab }): ReactNode {
  return (
    <section className="terminal-view" data-tab-id={tab.id} data-alive={tab.alive}>
      <header className="terminal-view-header">
        <span className="status">{tab.alive ? '● alive' : '○ exited'}</span>
        <span className="terminal-id">{tab.terminalId}</span>
      </header>
      <pre className="terminal-output" role="log">
        {tab.output.join('')}
      </pre>
    </section>
  );
}

export function TerminalInput(props: {
  tabId: string;
  draft: string;
  onChange: (draft: string) => void;
  onSubmit: () => void;
  disabled: boolean;
}): ReactNode {
  function handle(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    props.onSubmit();
    e.currentTarget.value = '';
  }
  return (
    <form onSubmit={handle} className="terminal-input">
      <textarea
        value={props.draft}
        rows={2}
        placeholder="command input"
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.currentTarget.value)}
      />
      <button type="submit" disabled={props.disabled}>
        Send
      </button>
    </form>
  );
}
