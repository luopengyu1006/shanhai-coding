import { type ReactNode, useEffect, useState } from 'react';
import {
  ChatMessage,
  Dashboard,
  InputBox,
  PermissionDialog,
  SessionList,
  ToolCard,
  UncommittedSnapshotBanner,
  YoloPanel,
} from './app/layout.tsx';

export interface YoloRiskItem {
  key: string;
  label: string;
  detail?: string;
  checked: boolean;
}

export interface AppProps {
  sessions: Array<{ id: string; title: string; updatedAt: string }>;
  activeSessionId: string | null;
  busy: boolean;
  // §11.2 / §19 M5-15 — YOLO 状态
  //   visible=true 时 YoloPanel 自动渲染；TTL 由 YoloPanelContainer 每 1s 刷新
  yolo: {
    visible: boolean;
    workspaceRoot: string | null;
    // ISO 字符串；null = 永不过期
    expiresAt: string | null;
    // 用户已勾选的风险清单
    understoodRisks: readonly YoloRiskItem[];
  };
  // §10.4 规则 3 / §47：probeUncommittedSnapshot() 结果
  //   非空 + hasUncommitted=true 时 banner 自动显示
  uncommittedSnapshot?: {
    hasUncommitted: boolean;
    checkpointId?: string;
    reason?: string;
  } | null;
  dashboard: {
    contextUsageRatio: number;
    cachedRatio: number;
    promptCost: number;
    completionCost: number;
    cachedCost: number;
    totalCost: number;
  };
  messages: Array<{
    id: string;
    role: 'system' | 'user' | 'assistant' | 'tool';
    text: string;
    timestamp: string;
    streaming?: boolean;
  }>;
  tools: Array<{
    name: string;
    argsSummary: string;
    status:
      | 'pending'
      | 'awaiting_permission'
      | 'running'
      | 'succeeded'
      | 'failed'
      | 'denied'
      | 'aborted'
      | 'externalized';
    durationMs?: number;
    resultPreview?: string;
    isError: boolean;
  }>;
  pendingPermission?: {
    tool: string;
    tier: 'read' | 'write' | 'execute' | 'network' | 'destructive';
    argsSummary: string;
    diffPreview?: string;
    command?: string;
  } | null;
  onSend(text: string): void;
  onInterrupt(): void;
  onDecidePermission(
    decision: 'allow' | 'deny' | 'allow_session' | 'allow_project' | 'allow_global',
  ): void;
  onSelectSession(id: string): void;
  onCreateSession(): void;
  // §10.4 规则 3 / §47：用户对未提交 snapshot 的决策
  //   - onKeepUncommitted：保留当前 worktree（信任半成品）→ 调 runtime.clearUncommittedSnapshot()
  //   - onRollbackUncommitted：回滚到 checkpoint（撤销半成品）→ 调 checkpoint_restore(checkpointId) + clearUncommittedSnapshot()
  onKeepUncommitted?(): void;
  onRollbackUncommitted?(): void;
  // §19 M5-15 — YOLO 面板的用户操作
  //   - onDisableYolo：用户点「关闭 YOLO」→ 父组件调 Guard.setYolo(false)
  //   - onConfirmYolo：用户点「确认开启 / 续期」→ 父组件校验勾选 + 路径匹配后调 Guard.setYolo(true, ...)
  //   - onToggleYoloRisk(key, next)：切换某项勾选状态
  onDisableYolo?(): void;
  onConfirmYolo?(): void;
  onToggleYoloRisk?(key: string, next: boolean): void;
}

/**
 * §19 M5-15 — YOLO 面板容器（stateful，setInterval 1s 刷新 TTL）
 *   抽离 hooks 到独立组件，让外层 App 保持纯函数式（§0.1 硬规则 9）。
 *   `Date.now()` 由 react-dom/server 渲染时调用；测试可用 `vi.useFakeTimers()` + `vi.setSystemTime`
 *   控制时基；Node 环境无 jsdom → 不验证「setInterval 实际触发次数」，仅验证初始 + 跨时刻渲染输出。
 */
function YoloPanelContainer(props: {
  visible: boolean;
  workspaceRoot: string;
  expiresAt: string | null;
  understoodRisks: readonly YoloRiskItem[];
  onToggleRisk?(key: string, next: boolean): void;
  onDisable?(): void;
  onConfirm?(): void;
}): ReactNode {
  // 初始时间由 Date.now() 取；useState 的 initializer 形式避免每次 render 都重新计算
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    // §11.2 规则 5：永不过期 → 不需要刷新
    if (!props.visible || props.expiresAt === null) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [props.visible, props.expiresAt]);
  if (!props.visible || props.workspaceRoot === null) return null;
  return (
    <YoloPanel
      visible
      workspaceRoot={props.workspaceRoot}
      expiresAt={props.expiresAt}
      currentTimeMs={nowMs}
      understoodRisks={props.understoodRisks}
      {...(props.onToggleRisk ? { onToggleRisk: props.onToggleRisk } : {})}
      {...(props.onDisable ? { onDisable: props.onDisable } : {})}
      {...(props.onConfirm ? { onConfirm: props.onConfirm } : {})}
    />
  );
}

export function App(props: AppProps): ReactNode {
  return (
    <div className="shanhai-app" data-theme="system">
      {/* §19 M5-15 — YOLO 完整面板（TTL 实时刷新）；不可见时不渲染 */}
      <YoloPanelContainer
        visible={props.yolo.visible}
        workspaceRoot={props.yolo.workspaceRoot ?? ''}
        expiresAt={props.yolo.expiresAt}
        understoodRisks={props.yolo.understoodRisks}
        {...(props.onToggleYoloRisk ? { onToggleRisk: props.onToggleYoloRisk } : {})}
        {...(props.onDisableYolo ? { onDisable: props.onDisableYolo } : {})}
        {...(props.onConfirmYolo ? { onConfirm: props.onConfirmYolo } : {})}
      />
      {/* §10.4 规则 3 / §47：未提交 snapshot 检测横幅（SIGKILL 残留恢复提示） */}
      <UncommittedSnapshotBanner
        probe={props.uncommittedSnapshot ?? null}
        {...(props.onKeepUncommitted ? { onKeep: props.onKeepUncommitted } : {})}
        {...(props.onRollbackUncommitted ? { onRollback: props.onRollbackUncommitted } : {})}
        busy={props.busy}
      />
      <div className="layout">
        <SessionList
          sessions={props.sessions}
          activeSessionId={props.activeSessionId}
          onSelect={props.onSelectSession}
          onCreate={props.onCreateSession}
        />
        <main>
          <div className="messages">
            {props.messages.map((m) => (
              <ChatMessage
                key={m.id}
                id={m.id}
                role={m.role}
                text={m.text}
                timestamp={m.timestamp}
                {...(m.streaming ? { streaming: true } : {})}
              />
            ))}
          </div>
          <div className="tools">
            {props.tools.map((t, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: ToolCard 无唯一 id，name+index 组合保证唯一
              <ToolCard key={`${t.name}-${i}`} {...t} />
            ))}
          </div>
          <InputBox
            placeholder="输入你的请求…"
            onSend={props.onSend}
            onInterrupt={props.onInterrupt}
            busy={props.busy}
            multiLine
          />
        </main>
        <Dashboard {...props.dashboard} />
      </div>
      <PermissionDialog
        visible={!!props.pendingPermission}
        tool={props.pendingPermission?.tool ?? ''}
        tier={props.pendingPermission?.tier ?? 'read'}
        argsSummary={props.pendingPermission?.argsSummary ?? ''}
        {...(props.pendingPermission?.diffPreview
          ? { diffPreview: props.pendingPermission.diffPreview }
          : {})}
        {...(props.pendingPermission?.command ? { command: props.pendingPermission.command } : {})}
        onDecide={props.onDecidePermission}
      />
    </div>
  );
}
