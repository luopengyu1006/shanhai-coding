// SPEC §14.2.3 文件树 UI（懒加载 + ignore 灰显 + Git 色标 + 右键菜单）
// 纯 React 视图组件；目录数据由调用方提供（虚拟列表状态机）
// 大目录（10 万文件）不卡：调用方应实现虚拟滚动（外部用 react-window）

import type { ReactNode } from 'react';

export type FileChangeType = 'added' | 'modified' | 'deleted' | 'untracked' | 'unmodified';

export interface FileNode {
  id: string;
  name: string;
  path: string;
  type: 'file' | 'dir';
  ignored: boolean;
  expanded: boolean;
  loaded: boolean;
  children: FileNode[];
  changeType?: FileChangeType;
  size?: number;
}

export interface ContextMenuAction {
  id: string;
  label: string;
  destructive?: boolean;
}

export interface FileTreeProps {
  root: FileNode;
  selectedId: string | null;
  onSelect(id: string): void;
  onToggle(id: string): void;
  onContextMenu(id: string, action: string): void;
  contextMenuFor(id: string): ContextMenuAction[];
}

export function FileTree(props: FileTreeProps): ReactNode {
  return (
    <div className="file-tree" role="tree">
      <FileTreeNode node={props.root} depth={0} {...props} />
    </div>
  );
}

function FileTreeNode(props: { node: FileNode; depth: number } & FileTreeProps): ReactNode {
  const { node, depth } = props;
  const indent = depth * 12;
  const hasMenu = props.contextMenuFor(node.id).length > 0;

  function handleContext(e: { preventDefault(): void }) {
    e.preventDefault();
    if (hasMenu) props.onContextMenu(node.id, props.contextMenuFor(node.id)[0]?.id ?? '');
  }
  function handleClick() {
    props.onSelect(node.id);
    if (node.type === 'dir') props.onToggle(node.id);
  }
  function handleKey(e: { key: string; preventDefault(): void }) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleClick();
    }
  }

  return (
    <div
      className={`file-tree-node ${node.type}`}
      data-change={node.changeType ?? 'unmodified'}
      data-ignored={node.ignored ? 'true' : 'false'}
    >
      <div
        className="row"
        style={{ paddingLeft: indent }}
        role="treeitem"
        tabIndex={0}
        aria-selected={props.selectedId === node.id}
        onClick={handleClick}
        onKeyDown={handleKey}
        onContextMenu={handleContext}
      >
        {node.type === 'dir' ? (
          <span className="caret">{node.expanded ? '▾' : '▸'}</span>
        ) : (
          <span className="dot">·</span>
        )}
        <span className="name">{node.name}</span>
        {node.ignored ? <span className="badge">ignored</span> : null}
        {node.changeType && node.changeType !== 'unmodified' ? (
          <span className={`change ${node.changeType}`}>{node.changeType}</span>
        ) : null}
      </div>
      {node.type === 'dir' && node.expanded && node.loaded ? (
        <div className="children">
          {node.children.map((child) => (
            <FileTreeNode key={child.id} {...props} node={child} depth={depth + 1} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function defaultContextMenuActions(): ContextMenuAction[] {
  return [
    { id: 'open', label: 'Open' },
    { id: 'reveal-in-finder', label: 'Reveal in Finder / Explorer' },
    { id: 'copy-path', label: 'Copy Path' },
    { id: 'rename', label: 'Rename' },
    { id: 'delete', label: 'Delete', destructive: true },
  ];
}

export function buildSampleTree(): FileNode {
  return {
    id: 'root',
    name: 'workspace',
    path: '/',
    type: 'dir',
    ignored: false,
    expanded: true,
    loaded: true,
    children: [
      {
        id: 'src',
        name: 'src',
        path: '/src',
        type: 'dir',
        ignored: false,
        expanded: true,
        loaded: true,
        children: [
          {
            id: 'src/a.ts',
            name: 'a.ts',
            path: '/src/a.ts',
            type: 'file',
            ignored: false,
            expanded: false,
            loaded: true,
            children: [],
            changeType: 'modified',
            size: 1024,
          },
          {
            id: 'src/b.ts',
            name: 'b.ts',
            path: '/src/b.ts',
            type: 'file',
            ignored: false,
            expanded: false,
            loaded: true,
            children: [],
          },
        ],
      },
      {
        id: 'node_modules',
        name: 'node_modules',
        path: '/node_modules',
        type: 'dir',
        ignored: true,
        expanded: false,
        loaded: true,
        children: [],
      },
    ],
  };
}
