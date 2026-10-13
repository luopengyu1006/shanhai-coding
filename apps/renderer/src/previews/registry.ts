/**
 * preview registry — 阶段 A.10
 *
 * 集中登记所有可被 `?preview=<Name>` URL 参数触发的组件 demo。
 * 入口在 src/previews/PreviewHost.tsx，dev 模式生效（import.meta.env.DEV）。
 *
 * 添加新 demo：
 *   1. 新建 src/previews/<name>.tsx，默认导出 React 组件
 *   2. 在 PREVIEWS 中登记 { name, Component }
 *   3. 访问 /?preview=<name> 即可
 */
import type { ComponentType } from 'react';
import { ChatMessagePreview } from './chat-message.tsx';
import { CheckpointDiffPreviewPreview } from './checkpoint-diff-preview.tsx';
import { CheckpointTimelinePreview } from './checkpoint-timeline.tsx';
import { DashboardPreview } from './dashboard.tsx';
import { DiffViewerPreview } from './diff-viewer.tsx';
import { FileTreePreview } from './file-tree.tsx';
import { InjectionPreviewPreview } from './injection-preview.tsx';
import { InputBoxPreview } from './input-box.tsx';
import { MemoryPanelPreview } from './memory-panel.tsx';
import { PermissionDialogPreview } from './permission-dialog.tsx';
import { SessionListPreview } from './session-list.tsx';
import { TerminalPanelPreview } from './terminal-panel.tsx';
import { ToolCardPreview } from './tool-card.tsx';
import { UncommittedSnapshotBannerPreview } from './uncommitted-snapshot-banner.tsx';
import { YoloPanelPreview } from './yolo-panel.tsx';

export interface PreviewEntry {
  name: string;
  label: string;
  Component: ComponentType;
}

export const PREVIEWS: ReadonlyArray<PreviewEntry> = [
  { name: 'chat-message', label: 'ChatMessage', Component: ChatMessagePreview },
  { name: 'tool-card', label: 'ToolCard', Component: ToolCardPreview },
  { name: 'input-box', label: 'InputBox', Component: InputBoxPreview },
  { name: 'session-list', label: 'SessionList', Component: SessionListPreview },
  { name: 'permission-dialog', label: 'PermissionDialog', Component: PermissionDialogPreview },
  { name: 'yolo-panel', label: 'YoloPanel', Component: YoloPanelPreview },
  { name: 'diff-viewer', label: 'DiffViewer', Component: DiffViewerPreview },
  {
    name: 'checkpoint-timeline',
    label: 'CheckpointTimeline',
    Component: CheckpointTimelinePreview,
  },
  {
    name: 'checkpoint-diff-preview',
    label: 'CheckpointDiffPreview',
    Component: CheckpointDiffPreviewPreview,
  },
  {
    name: 'uncommitted-snapshot-banner',
    label: 'UncommittedSnapshotBanner',
    Component: UncommittedSnapshotBannerPreview,
  },
  { name: 'dashboard', label: 'Dashboard', Component: DashboardPreview },
  { name: 'memory-panel', label: 'MemoryPanel', Component: MemoryPanelPreview },
  { name: 'injection-preview', label: 'InjectionPreview', Component: InjectionPreviewPreview },
  { name: 'file-tree', label: 'FileTree', Component: FileTreePreview },
  { name: 'terminal-panel', label: 'TerminalPanel', Component: TerminalPanelPreview },
];

/** 工具：根据 name 查 preview 入口 */
export function findPreview(name: string | null | undefined): PreviewEntry | null {
  if (!name) return null;
  return PREVIEWS.find((p) => p.name === name) ?? null;
}
