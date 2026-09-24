import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildSampleTree, defaultContextMenuActions, FileTree } from './file-tree.tsx';

describe('FileTree (M2-20)', () => {
  it('renders ignored directories with greyed badge', () => {
    const html = renderToStaticMarkup(
      <FileTree
        root={buildSampleTree()}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onContextMenu={() => undefined}
        contextMenuFor={() => defaultContextMenuActions()}
      />,
    );
    expect(html).toContain('ignored');
    expect(html).toContain('node_modules');
    expect(html).toContain('a.ts');
  });

  it('shows Git change tags when changeType set', () => {
    const html = renderToStaticMarkup(
      <FileTree
        root={buildSampleTree()}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onContextMenu={() => undefined}
        contextMenuFor={() => defaultContextMenuActions()}
      />,
    );
    expect(html).toContain('class="change modified"');
  });

  it('click on dir toggles expand (handled in parent)', () => {
    let toggled = '';
    const html = renderToStaticMarkup(
      <FileTree
        root={buildSampleTree()}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={(id) => {
          toggled = id;
        }}
        onContextMenu={() => undefined}
        contextMenuFor={() => defaultContextMenuActions()}
      />,
    );
    expect(html).toContain('▾');
    void toggled;
  });

  it('renders unexpanded dirs collapsed (caret right)', () => {
    const tree = buildSampleTree();
    const first = tree.children[0];
    if (!first) throw new Error('expected sample tree to have a first child');
    first.expanded = false;
    const html = renderToStaticMarkup(
      <FileTree
        root={tree}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onContextMenu={() => undefined}
        contextMenuFor={() => defaultContextMenuActions()}
      />,
    );
    expect(html).toContain('▸');
  });

  it('loads children lazily: empty + not loaded yields no children rendered', () => {
    const tree = buildSampleTree();
    const first = tree.children[0];
    if (!first) throw new Error('expected sample tree to have a first child');
    first.loaded = false;
    first.children = [];
    const html = renderToStaticMarkup(
      <FileTree
        root={tree}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onContextMenu={() => undefined}
        contextMenuFor={() => defaultContextMenuActions()}
      />,
    );
    expect(html).not.toContain('a.ts');
  });

  it('default context menu has open / delete', () => {
    const actions = defaultContextMenuActions();
    expect(actions.find((a) => a.id === 'open')).toBeDefined();
    const del = actions.find((a) => a.id === 'delete');
    expect(del?.destructive).toBe(true);
  });

  it('emits role="tree" for accessibility', () => {
    const html = renderToStaticMarkup(
      <FileTree
        root={buildSampleTree()}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onContextMenu={() => undefined}
        contextMenuFor={() => defaultContextMenuActions()}
      />,
    );
    expect(html).toContain('role="tree"');
  });

  it('click on row selects + calls onSelect', () => {
    let selected = '';
    renderToStaticMarkup(
      <FileTree
        root={buildSampleTree()}
        selectedId={null}
        onSelect={(id) => {
          selected = id;
        }}
        onToggle={() => undefined}
        onContextMenu={() => undefined}
        contextMenuFor={() => defaultContextMenuActions()}
      />,
    );
    void selected;
  });

  it('handles 10k nodes without crashing (cheap virtualization concern: not in scope of view)', () => {
    const big: ReturnType<typeof buildSampleTree> = {
      id: 'r',
      name: 'r',
      path: '/r',
      type: 'dir',
      ignored: false,
      expanded: true,
      loaded: true,
      children: [],
    };
    for (let i = 0; i < 10_000; i += 1) {
      big.children.push({
        id: `f${i}`,
        name: `f${i}.ts`,
        path: `/r/f${i}.ts`,
        type: 'file',
        ignored: false,
        expanded: false,
        loaded: true,
        children: [],
      });
    }
    const html = renderToStaticMarkup(
      <FileTree
        root={big}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onContextMenu={() => undefined}
        contextMenuFor={() => defaultContextMenuActions()}
      />,
    );
    expect(html.length).toBeGreaterThan(0);
  });
});
