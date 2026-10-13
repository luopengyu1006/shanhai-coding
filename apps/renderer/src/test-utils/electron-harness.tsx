/**
 * test-utils/electron-harness — Electron 端 e2e fixture（renderer 端视角）
 *
 *  目标：
 *    1. 替代 e2e/pipeline.test.ts 里手写的 makeFakeWebContents / wireBridgeToStores /
 *       dispatchRendererEvent / makeBaseProps 4 个 fixture
 *    2. 给 6 个 panel hook 单测复用同一套"虚拟 webContents + 8 个 store + bridge 自动桥接"
 *    3. 提供 renderWithProviders(props)：把 6 个 store Provider 套到 React 树外层，
 *       避免 panel 单测每个 it() 都手写 6 层 Provider
 *
 *  设计原则：
 *    - 不依赖 Electron / Xvfb / display server（与 pipeline.test 同前提，jsdom + node）
 *    - 8 个 store 用 createXxxStore() 构造（与 entry.tsx 装配同型）
 *    - bridge 走 createStubBridge()（已实现），wireStoresToBridge() 桥接到所有 8 store
 *    - 虚拟 webContents 仅记录 sent 队列 + isDestroyed 标志
 *    - 暴露 stores / bridge / webContents / dispatch / teardown
 *    - 默认 sessionId 用 'sess-e2e'（与 pipeline.test 一致）
 *
 *  使用模式：
 *    const h = createHarness();
 *    h.bridge.emitEvent(h.sessionId, { kind: 'task.list', ... });
 *    expect(h.stores.taskStore.getState().tasks.length).toBe(1);
 *    h.teardown();
 *
 *  §C+ / ADR-0080：8 域 store + bridge 自动桥接的"标准 e2e fixture"；
 *  §P1-C：抽到 test-utils/，供 panel hook 单测复用
 */
import type {
  IpcEventEnvelope,
  PermissionRule,
  RendererEvent,
  SessionId,
} from '@shanhai/contracts';
import type { ReactNode } from 'react';
import { AppProvider } from '../hooks/context.tsx';
import { createStubBridge, type ShanhaiApi } from '../ipc/bridge.ts';
import type { AppProps } from '../main.tsx';
import { createDashboardV2Store } from '../store/dashboard-v2-store.ts';
import { createHistoryStore } from '../store/history-store.ts';
import { createMcpStore } from '../store/mcp-store.ts';
import { createPermissionStore } from '../store/permission-store.ts';
import { createSessionStore } from '../store/session-store.ts';
import { createSkillsStore } from '../store/skills-store.ts';
import { createTaskStore } from '../store/task-store.ts';
import { createTraceStore } from '../store/trace-store.ts';
import { HistoryStoreProvider } from '../store/use-history-store.tsx';
import { McpStoreProvider } from '../store/use-mcp-store.tsx';
import { PermissionStoreProvider } from '../store/use-permission-store.tsx';
import { SkillsStoreProvider } from '../store/use-skills-store.tsx';
import { TaskStoreProvider } from '../store/use-task-store.tsx';
import { TraceStoreProvider } from '../store/use-trace-store.tsx';

/** 虚拟 webContents：记录所有 send 调用 */
export interface VirtualWebContents {
  isDestroyed(): boolean;
  send(channel: string, payload: IpcEventEnvelope): void;
  /** 测试断言：所有通过 webContents.send 出去的 envelope */
  sent: IpcEventEnvelope[];
}

export function makeVirtualWebContents(): VirtualWebContents {
  const sent: IpcEventEnvelope[] = [];
  return {
    isDestroyed: () => false,
    send: (_channel, payload) => {
      sent.push(payload);
    },
    sent,
  };
}

/**
 * 8 个 store 集合（与 ADR-0080 / e2e/pipeline.test 同型）
 */
export interface HarnessStores {
  sessionStore: ReturnType<typeof createSessionStore>;
  taskStore: ReturnType<typeof createTaskStore>;
  mcpStore: ReturnType<typeof createMcpStore>;
  permissionStore: ReturnType<typeof createPermissionStore>;
  historyStore: ReturnType<typeof createHistoryStore>;
  skillsStore: ReturnType<typeof createSkillsStore>;
  dashboardV2Store: ReturnType<typeof createDashboardV2Store>;
  traceStore: ReturnType<typeof createTraceStore>;
}

/** harness 总览 */
export interface Harness {
  /** 默认 sessionId（所有 dispatch 走这个 session） */
  sessionId: SessionId;
  /** 8 个 store（与 ADR-0080 / entry.tsx 同型） */
  stores: HarnessStores;
  /** stub bridge（与 createStubBridge 形态一致 + emitEvent 简写） */
  bridge: ReturnType<typeof createStubBridge>;
  /** 虚拟 webContents（手动 send 路径用；e2e/pipeline.test 主路径用 mainSink.send → bridge.emitEvent） */
  webContents: VirtualWebContents;
  /** 直接派发一条 RendererEvent 到 bridge（自动走 wireStoresToBridge） */
  dispatch: (event: RendererEvent) => void;
  /** 包装 React 节点为"6 store Provider + AppProvider + children" */
  renderWithProviders: (props: AppProps, children: ReactNode) => ReactNode;
  /** 解绑所有 bridge 监听器 */
  teardown: () => void;
}

/**
 * 桥接：bridge.emitEvent 收到的 RendererEvent 派发到 8 个 store。
 *
 *  从 e2e/pipeline.test.ts 抽出，与原 dispatchRendererEvent 等价；
 *  放这里供所有 e2e 风格测试复用。
 */
function wireStoresToBridge(bridge: ShanhaiApi, stores: HarnessStores): () => void {
  return bridge.onEvent((env) => {
    const ev = env.event;
    switch (ev.kind) {
      case 'text.delta':
      case 'tool.call.completed':
      case 'budget.update':
      case 'message.completed':
        // session 域（AgentEvent 子集）
        stores.sessionStore.dispatch({
          type: 'event',
          sessionId: env.sessionId,
          event: ev,
        });
        return;
      case 'task.list':
        stores.taskStore.dispatch({ type: 'list/set', tasks: ev.tasks });
        return;
      case 'mcp.server.list':
        stores.mcpStore.dispatch({ type: 'list/set', servers: ev.servers });
        return;
      case 'permission.rules.list':
        stores.permissionStore.dispatch({
          type: 'list/set',
          rules: ev.rules.map((r) => permissionRuleToView(r)),
        });
        stores.permissionStore.dispatch({ type: 'setScope', scope: ev.scope });
        return;
      case 'history.list':
        stores.historyStore.dispatch({ type: 'list/set', sessions: ev.sessions });
        return;
      case 'skills.catalog':
        stores.skillsStore.dispatch({ type: 'catalog/set', skills: ev.catalog });
        return;
      case 'trace.query':
        stores.traceStore.dispatch({ type: 'spans/set', spans: ev.spans });
        stores.traceStore.dispatch({ type: 'setRunId', runId: ev.runId ?? '' });
        return;
      default:
        // 未识别 kind：no-op（§0.4 显式失败不抛，store reducer 自行处理未知 kind）
        return;
    }
  });
}

/** PermissionRule → PermissionRuleView 最小 transform（从 e2e/pipeline.test 抽出） */
function permissionRuleToView(r: PermissionRule) {
  return {
    id: r.id,
    scope: r.scope,
    effect: r.effect,
    toolName: r.match.toolName,
    ...(r.match.pathGlobs ? { pathGlobs: r.match.pathGlobs } : {}),
    ...(r.match.argPatterns ? { commandPrefixes: Object.keys(r.match.argPatterns) } : {}),
    hitCount: r.hitCount,
    createdAt: r.createdAt,
  };
}

/**
 * 构造 harness：8 store + bridge + 虚拟 webContents + 自动桥接 + render helper
 */
export function createHarness(sessionId: SessionId = 'sess-e2e' as SessionId): Harness {
  const stores: HarnessStores = {
    sessionStore: createSessionStore(),
    taskStore: createTaskStore(),
    mcpStore: createMcpStore(),
    permissionStore: createPermissionStore(),
    historyStore: createHistoryStore(),
    skillsStore: createSkillsStore(),
    dashboardV2Store: createDashboardV2Store(),
    traceStore: createTraceStore(),
  };
  const bridge = createStubBridge();
  const unsub = wireStoresToBridge(bridge, stores);
  const webContents = makeVirtualWebContents();

  return {
    sessionId,
    stores,
    bridge,
    webContents,
    dispatch: (event) => {
      bridge.emitEvent(sessionId, event);
    },
    renderWithProviders: (props, children) => (
      <AppProvider seed={props}>
        <TaskStoreProvider>
          <PermissionStoreProvider>
            <HistoryStoreProvider>
              <SkillsStoreProvider>
                <McpStoreProvider>
                  <TraceStoreProvider>{children}</TraceStoreProvider>
                </McpStoreProvider>
              </SkillsStoreProvider>
            </HistoryStoreProvider>
          </PermissionStoreProvider>
        </TaskStoreProvider>
      </AppProvider>
    ),
    teardown: () => {
      unsub();
    },
  };
}
