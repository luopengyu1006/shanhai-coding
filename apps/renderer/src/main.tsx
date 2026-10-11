import type { ReactNode } from 'react';
import {
  ChatMessage,
  Dashboard,
  InputBox,
  PermissionDialog,
  SessionList,
  ToolCard,
  UncommittedSnapshotBanner,
  YoloBanner,
} from './app/layout.tsx';

export interface AppProps {
  sessions: Array<{ id: string; title: string; updatedAt: string }>;
  activeSessionId: string | null;
  busy: boolean;
  yolo: { visible: boolean; workspace: string | null; remainingMs: number | null };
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
}

export function App(props: AppProps): ReactNode {
  return (
    <div className="shanhai-app" data-theme="system">
      <YoloBanner
        visible={props.yolo.visible}
        workspace={props.yolo.workspace}
        remainingMs={props.yolo.remainingMs}
      />
      {/* §10.4 规则 3 / §47：未提交 snapshot 检测横幅（SIGKILL 残留恢复提示） */}
      <UncommittedSnapshotBanner
        probe={props.uncommittedSnapshot ?? null}
        {...(props.onKeepUncommitted ? { onKeep: props.onKeepUncommitted } : {})}
        {...(props.onRollbackUncommitted
          ? { onRollback: props.onRollbackUncommitted }
          : {})}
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
