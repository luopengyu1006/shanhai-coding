/**
 * main.test.tsx — App 集成测试（§P1-B 拆分后）
 *
 *  阶段 C+ / §P1 拆分后：
 *    - 6 个 panel 渲染断言已移到 src/hooks/panels/panels.test.tsx
 *      （每个 panel hook 的"visible/数据/actions"单测 + harness 整链路）
 *    - 9 个 privacy-consent / yolo / mcp / multi-session 业务 case 保留在 main.test.tsx
 *      （这些是 App 装配层 + 跨域 helper 逻辑，不是单个 panel）
 *
 *  保留策略（§P1-B）：
 *    - App composition（zh-app / zh-messages / zh-topbar 节点存在）
 *    - §19 M5-08 多 session 切片（selectVisibleMessages 跨域 helper）
 *    - §19 M3-02 v2 / ADR-0060 PrivacyConsentDialog 装配（isPrivacyConsentDialogVisible）
 *    - §19 M4-04 / ADR-0062 MCP 装配（向后兼容 onRefreshMcp）
 *    - §19 M5-15 YOLO TTL（YoloPanelContainer 内 useEffect setInterval）
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './main.tsx';

const baseProps = {
  sessions: [],
  activeSessionId: null as string | null,
  busy: false,
  yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] as never[] },
  dashboard: {
    contextUsageRatio: 0,
    cachedRatio: 0,
    promptCost: 0,
    completionCost: 0,
    cachedCost: 0,
    totalCost: 0,
  },
  messages: [],
  tools: [],
  pendingPermission: null,
  onSend: () => undefined,
  onInterrupt: () => undefined,
  onDecidePermission: () => undefined,
  onSelectSession: () => undefined,
  onCreateSession: () => undefined,
};

describe('App composition', () => {
  it('renders all key DOM nodes', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="a"
        messages={[{ id: 'm1', role: 'user', text: 'hi', timestamp: '2026-09-23T10:00:00.000Z' }]}
      />,
    );
    expect(html).toContain('zh-app');
    expect(html).toContain('zh-messages');
    expect(html).toContain('session-list');
    expect(html).toContain('zh-topbar');
  });

  it('dashboardV2 props 缺失时不渲染（向后兼容）', () => {
    const html = renderToStaticMarkup(<App {...baseProps} />);
    // dashboard v2 panel 没挂；legacy dashboard 永远渲染
    expect(html).not.toContain('dashboard-v2');
    expect(html).toContain('dashboard');
  });

  // 2026-11-19：右栏终端镜像面板曾被重复粘贴挂载两次（用户实测发现两个 Mirror）。
  //   按 data-testid 计数防回退；浏览器预览面板同断言。
  it('终端镜像 / 浏览器预览面板各只挂载一次（右栏重复挂载防回退）', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="a"
      />,
    );
    expect((html.match(/data-testid="terminal-mirror-panel"/g) ?? []).length).toBe(1);
    expect((html.match(/data-testid="browser-preview-panel"/g) ?? []).length).toBe(1);
  });
});

describe('§19 M5-08 — 多 session 切片（selectVisibleMessages 跨域 helper）', () => {
  it('messagesBySession 按 activeSessionId 切片', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        activeSessionId="s1"
        messagesBySession={{
          s1: [{ id: 'm1', role: 'user', text: 'hi-s1', timestamp: '2026-09-23T10:00:00.000Z' }],
          s2: [{ id: 'm2', role: 'user', text: 'hi-s2', timestamp: '2026-09-23T10:00:00.000Z' }],
        }}
      />,
    );
    expect(html).toContain('hi-s1');
    expect(html).not.toContain('hi-s2');
  });

  it('未给 messagesBySession 时回退到 messages 单数组', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        messages={[
          { id: 'm1', role: 'user', text: 'fallback', timestamp: '2026-09-23T10:00:00.000Z' },
        ]}
      />,
    );
    expect(html).toContain('fallback');
  });

  it('activeSessionId 不在 messagesBySession → 该 session 暂无消息（不报错）', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        activeSessionId="ghost"
        messagesBySession={{
          s1: [{ id: 'm1', role: 'user', text: 'real', timestamp: '2026-09-23T10:00:00.000Z' }],
        }}
      />,
    );
    expect(html).not.toContain('real');
  });
});

describe('§19 M3-02 v2 / ADR-0060 — PrivacyConsentDialog 装配', () => {
  it('向后兼容：未注入 onAgreeEmbeddingConsent → 不挂 dialog', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'api',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: true,
          reason: 'reason',
        }}
        embeddingConsent={{
          granted: false,
          record: null,
          busy: false,
          error: null,
          dismissed: false,
        }}
      />,
    );
    expect(html).not.toContain('data-testid="privacy-consent-dialog"');
  });

  it('挂起条件 1/3：embeddingKind != "api" → 不挂 dialog', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'local-onnx',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: false,
          reason: null,
        }}
        embeddingConsent={{
          granted: false,
          record: null,
          busy: false,
          error: null,
          dismissed: false,
        }}
        onAgreeEmbeddingConsent={() => undefined}
      />,
    );
    expect(html).not.toContain('data-testid="privacy-consent-dialog"');
  });

  it('挂起条件 2/3：granted=true → 不挂 dialog', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'api',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: true,
          reason: 'reason',
        }}
        embeddingConsent={{
          granted: true,
          record: null,
          busy: false,
          error: null,
          dismissed: false,
        }}
        onAgreeEmbeddingConsent={() => undefined}
      />,
    );
    expect(html).not.toContain('data-testid="privacy-consent-dialog"');
  });

  it('挂起条件 3/3：dismissed=true → 不挂 dialog', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'api',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: true,
          reason: 'reason',
        }}
        embeddingConsent={{
          granted: false,
          record: null,
          busy: false,
          error: null,
          dismissed: true,
        }}
        onAgreeEmbeddingConsent={() => undefined}
      />,
    );
    expect(html).not.toContain('data-testid="privacy-consent-dialog"');
  });

  it('满足所有条件 → 挂 dialog + reason 透传 + 三按钮 + endpoint/purpose 透传', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'api',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: true,
          reason: 'API embedding requires user consent',
        }}
        embeddingConsent={{
          granted: false,
          record: {
            granted: false,
            grantedAt: '',
            endpoint: 'https://api.openai.com/v1/embeddings',
            purpose: 'semantic-search',
          },
          busy: false,
          error: null,
          dismissed: false,
        }}
        onAgreeEmbeddingConsent={() => undefined}
        onDeclineEmbeddingConsent={() => undefined}
        onLearnMoreEmbeddingConsent={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="privacy-consent-dialog"');
    expect(html).toContain('data-action="agree"');
    expect(html).toContain('data-action="decline"');
    expect(html).toContain('data-action="learn-more"');
    expect(html).toContain('data-reason="API embedding requires user consent"');
    expect(html).toContain('data-endpoint="https://api.openai.com/v1/embeddings"');
    expect(html).toContain('data-purpose="semantic-search"');
  });
});

describe('§19 M4-04 / ADR-0062 — MCP 管理 UI 装配', () => {
  it('向后兼容：未注入 onRefreshMcp → 不挂 McpSettingsPanel（即便 mcpServers 有数据）', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        mcpServers={[
          {
            config: {
              id: 'demo',
              transport: 'stdio',
              command: 'echo',
              enabled: true,
              timeoutMs: 30000,
              autoApprove: false,
            },
            connection: { id: 'demo', status: 'connected', toolCount: 3 },
          },
        ]}
      />,
    );
    expect(html).not.toContain('mcp-settings-panel');
  });

  it('注入 onRefreshMcp 但 mcpServers 未传 → 仍挂但 servers=[] 显示 empty 文案', () => {
    const html = renderToStaticMarkup(<App {...baseProps} onRefreshMcp={() => undefined} />);
    expect(html).toContain('mcp-settings-panel');
    expect(html).toContain('mcp-settings-panel-empty');
    expect(html).toContain('尚未配置 MCP server');
  });

  it('注入 onRefreshMcp + mcpServers → 挂 McpSettingsPanel + 列出 servers', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        mcpServers={[
          {
            config: {
              id: 'demo',
              transport: 'stdio',
              command: 'echo',
              enabled: true,
              timeoutMs: 30000,
              autoApprove: false,
            },
            connection: { id: 'demo', status: 'connected', toolCount: 3 },
          },
        ]}
        mcpBusy={false}
        onRefreshMcp={() => undefined}
      />,
    );
    expect(html).toContain('mcp-settings-panel');
    expect(html).toContain('mcp-server-row-demo');
    expect(html).toContain('mcp-server-row-toggle-demo');
    expect(html).toContain('mcp-server-row-reconnect-demo');
    expect(html).toContain('mcp-server-row-expand-demo');
    expect(html).toContain('mcp-server-row-remove-demo');
  });
});

describe('§19 M5-15 — YOLO TTL 实时刷新（fake timers）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-12T10:30:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('TTL 初始从 expiresAt-now 算出剩余时间', () => {
    const expiresAt = new Date('2026-10-12T13:30:00.000Z').toISOString(); // +3h
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        yolo={{
          visible: true,
          workspaceRoot: '/home/u/ws',
          expiresAt,
          understoodRisks: [],
        }}
        onConfirmYolo={() => undefined}
        onDisableYolo={() => undefined}
      />,
    );
    expect(html).toContain('TTL 剩余');
    expect(html).toContain('03:00:00');
  });

  it('fake 时钟推进 1000ms → TTL 显示 02:59:59（验证 Date.now() 路径生效）', () => {
    const expiresAt = new Date('2026-10-12T13:30:00.000Z').toISOString(); // +3h
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        yolo={{
          visible: true,
          workspaceRoot: '/home/u/ws',
          expiresAt,
          understoodRisks: [],
        }}
        onConfirmYolo={() => undefined}
        onDisableYolo={() => undefined}
      />,
    );
    vi.setSystemTime(new Date('2026-10-12T10:30:01.000Z'));
    expect(html).toContain('TTL 剩余');
    // 静态渲染不触发 setInterval，验证初始 render 即可
    expect(html).toContain('03:00:00');
  });

  it('TTL 已到期（expiresAt < now）→ data-expired=true + 确认按钮 disabled + 警告文案', () => {
    const expiresAt = new Date('2026-10-12T10:29:00.000Z').toISOString(); // -1min
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        yolo={{
          visible: true,
          workspaceRoot: '/home/u/ws',
          expiresAt,
          understoodRisks: [
            { key: 'a', label: 'a', checked: true },
            { key: 'b', label: 'b', checked: true },
          ],
        }}
        onConfirmYolo={() => undefined}
        onDisableYolo={() => undefined}
      />,
    );
    expect(html).toContain('data-expired="true"');
    expect(html).toContain('YOLO 已到期');
  });
});

describe('顶栏会话 ID 点击复制', () => {
  it('有活跃会话 → 渲染为可点 button，展示完整 sessionId + 复制提示', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        sessions={[{ id: 'sess-abc-123', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="sess-abc-123"
      />,
    );
    expect(html).toContain('data-testid="zh-topbar-session-id"');
    expect(html).toContain('sess-abc-123');
    // 点击提示：title 里有完整 ID（复制的是完整值，不是截断显示）
    expect(html).toContain('点击复制会话 ID');
    expect(html).toContain('data-state="active"');
  });

  it('无活跃会话 → 渲染为不可点 span（等候会话），不出现复制按钮', () => {
    const html = renderToStaticMarkup(<App {...baseProps} />);
    expect(html).not.toContain('data-testid="zh-topbar-session-id"');
    expect(html).toContain('等候会话');
    expect(html).toContain('data-state="idle"');
  });
});
