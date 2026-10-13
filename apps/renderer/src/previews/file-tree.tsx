import type { ReactNode } from 'react';
import {
  type ContextMenuAction,
  type FileNode,
  FileTree,
} from '../components/file-tree/FileTree.tsx';

const TREE: FileNode = {
  id: 'root',
  name: 'shanhai-coding',
  path: '.',
  type: 'dir',
  ignored: false,
  expanded: true,
  loaded: true,
  changeType: 'unmodified',
  children: [
    {
      id: 'packages',
      name: 'packages',
      path: 'packages',
      type: 'dir',
      ignored: false,
      expanded: true,
      loaded: true,
      children: [
        {
          id: 'cli',
          name: 'cli',
          path: 'packages/cli',
          type: 'dir',
          ignored: false,
          expanded: false,
          loaded: true,
          children: [],
          changeType: 'modified',
        },
        {
          id: 'desktop',
          name: 'desktop',
          path: 'packages/desktop',
          type: 'dir',
          ignored: false,
          expanded: false,
          loaded: true,
          children: [],
          changeType: 'unmodified',
        },
      ],
      changeType: 'modified',
    },
    {
      id: 'apps',
      name: 'apps',
      path: 'apps',
      type: 'dir',
      ignored: false,
      expanded: true,
      loaded: true,
      changeType: 'modified',
      children: [
        {
          id: 'renderer',
          name: 'renderer',
          path: 'apps/renderer',
          type: 'dir',
          ignored: false,
          expanded: false,
          loaded: true,
          children: [],
          changeType: 'modified',
        },
      ],
    },
    {
      id: 'pnpm-lock',
      name: 'pnpm-lock.yaml',
      path: 'pnpm-lock.yaml',
      type: 'file',
      ignored: false,
      expanded: false,
      loaded: true,
      children: [],
      changeType: 'modified',
    },
    {
      id: 'node_modules',
      name: 'node_modules',
      path: 'node_modules',
      type: 'dir',
      ignored: true,
      expanded: false,
      loaded: true,
      children: [],
      changeType: 'unmodified',
    },
  ],
};

const MENU: ContextMenuAction[] = [
  { id: 'open', label: '打开' },
  { id: 'rename', label: '重命名' },
  { id: 'delete', label: '删除', destructive: true },
];

export function FileTreePreview(): ReactNode {
  return (
    <div style={{ width: 320 }}>
      <FileTree
        root={TREE}
        selectedId="renderer"
        onSelect={() => undefined}
        onToggle={() => undefined}
        onContextMenu={() => undefined}
        contextMenuFor={() => MENU}
      />
    </div>
  );
}
