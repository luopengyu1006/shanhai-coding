// ============================================================================
// src/app/layout.tsx — Barrel re-export（阶段 A.4）
// 组件本体已抽取到 src/components/* 子目录；本文件保留 re-export 入口，
// 便于旧 import（main.tsx / layout.test.tsx）继续工作。
// 新代码请直接 import 自 src/components/{chat,session,...}。
// ============================================================================

export type { UncommittedSnapshotBannerProps } from '../components/banners/UncommittedSnapshotBanner.tsx';
export { UncommittedSnapshotBanner } from '../components/banners/UncommittedSnapshotBanner.tsx';
// §human-input：ask_user 工具挂起时由 orchestrator 推 `question.asked` 事件，
//   renderer 弹此卡片让用户答 / 取消。
export type { AskUserDialogProps } from '../components/chat/AskUserDialog.tsx';
export { AskUserDialog } from '../components/chat/AskUserDialog.tsx';
// v1.83 §B：ChatMessage 拆为 UserMessageBubble + RunBubble；旧 ChatMessage 类型/组件已删除。
//   旧 import（layout.test.tsx 等）下面 re-export 加回兼容别名 → 让 useXxx hook 的 selectXxx
//   仍能命中至少一个组件；测试也同步改用 UserMessageBubble / RunBubble。
export {
  RunBubble,
  type RunToolCallLite,
  UserChoiceBubble,
  type UserChoiceBubbleProps,
  UserMessageBubble,
} from '../components/chat/ChatMessage.tsx';
export type { InputBoxProps } from '../components/chat/InputBox.tsx';
export { InputBox } from '../components/chat/InputBox.tsx';
// P2-9：todo 清单条（chat 输入框上方）
export type { TodoStripProps } from '../components/chat/TodoStrip.tsx';
export { TodoStrip } from '../components/chat/TodoStrip.tsx';
export type { ToolCardProps } from '../components/chat/ToolCard.tsx';
export { ToolCard } from '../components/chat/ToolCard.tsx';
export type { DashboardProps } from '../components/dashboard/Dashboard.tsx';
export { Dashboard, PerTurnCacheHits } from '../components/dashboard/Dashboard.tsx';
export type { PermissionDialogProps } from '../components/permission/PermissionDialog.tsx';
export { PermissionDialog } from '../components/permission/PermissionDialog.tsx';
export type { SessionListProps } from '../components/session/SessionList.tsx';
export { SessionList } from '../components/session/SessionList.tsx';
export type {
  CheckpointDiffPreviewFile,
  CheckpointDiffPreviewProps,
} from '../components/trace/CheckpointDiffPreview.tsx';
export { CheckpointDiffPreview } from '../components/trace/CheckpointDiffPreview.tsx';
export type {
  CheckpointTimelineItem,
  CheckpointTimelineProps,
} from '../components/trace/CheckpointTimeline.tsx';
export { CheckpointTimeline } from '../components/trace/CheckpointTimeline.tsx';
export type { DiffHunk, DiffViewerProps } from '../components/trace/DiffViewer.tsx';
export { computeHunks, DiffViewer } from '../components/trace/DiffViewer.tsx';
export type { YoloBannerProps } from '../components/yolo/YoloBanner.tsx';
export { YoloBanner } from '../components/yolo/YoloBanner.tsx';
export type { YoloPanelProps, YoloRiskItem } from '../components/yolo/YoloPanel.tsx';
export { NON_WAIVABLE_PRESETS, YoloPanel } from '../components/yolo/YoloPanel.tsx';
