// ============================================================================
// src/app/layout.tsx — Barrel re-export（阶段 A.4）
// 组件本体已抽取到 src/components/* 子目录；本文件保留 re-export 入口，
// 便于旧 import（main.tsx / layout.test.tsx）继续工作。
// 新代码请直接 import 自 src/components/{chat,session,...}。
// ============================================================================

export type { UncommittedSnapshotBannerProps } from '../components/banners/UncommittedSnapshotBanner.tsx';
export { UncommittedSnapshotBanner } from '../components/banners/UncommittedSnapshotBanner.tsx';
export type { ChatMessageProps } from '../components/chat/ChatMessage.tsx';
export { ChatMessage } from '../components/chat/ChatMessage.tsx';
export type { InputBoxProps } from '../components/chat/InputBox.tsx';
export { InputBox } from '../components/chat/InputBox.tsx';
export type { ToolCardProps } from '../components/chat/ToolCard.tsx';
export { ToolCard } from '../components/chat/ToolCard.tsx';
export type { DashboardProps } from '../components/dashboard/Dashboard.tsx';
export { Dashboard } from '../components/dashboard/Dashboard.tsx';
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
