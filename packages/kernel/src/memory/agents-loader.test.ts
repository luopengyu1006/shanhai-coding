// SPEC §7.5 / §19 M3-07 — agents-loader 单测
//   覆盖：
//     1. 加载根 AGENTS.md
//     2. 加载 .shanhai/rules/*.md（按字典序）
//     3. 加载 .shanhai/local.md
//     4. 列 .shanhai/knowledge/*.md（不注入）
//     5. 目录级就近懒加载
//     6. 预算裁剪优先级 critical > high > normal > low
//     7. .shanhai/ignore + .gitignore 合并
//     8. front-matter 解析（title + tags）

import { describe, expect, it } from 'vitest';
import {
  type AgentsDoc,
  createAgentsLoader,
  listKnowledge,
  loadAll,
  loadDirectoryAgents,
  loadIgnorePatterns,
  loadLocalAgents,
  loadRootAgents,
  loadRules,
  pruneAgentsByBudget,
  ROOT_AGENTS_MD,
  renderAgentsBlock,
  SHANHAI_KNOWLEDGE_DIR,
  SHANHAI_LOCAL_MD,
  SHANHAI_RULES_DIR,
} from './agents-loader.ts';
import { InMemoryFileSystem } from './markdown-serializer.ts';

const WORKSPACE = '/workspace';

function mkFs(structure: Record<string, string>): InMemoryFileSystem {
  const fs = new InMemoryFileSystem();
  for (const [path, content] of Object.entries(structure)) {
    void fs.writeFile(path, content);
  }
  return fs;
}

const ROOT_AGENTS = `# Project Foo

## 强制约定
- 使用 pnpm 管理依赖
- 提交遵循 Conventional Commits

## 架构概览
- packages/contracts
- packages/kernel

## 禁区
- 不要改 contracts 包除非同步更新所有引用
`;

const STYLE_RULES = `---
title: 代码风格
tags: [style, ts]
---
使用 tabs 缩进，禁用 any`;

const CRITICAL_RULES = `---
title: 关键规则
tags: [critical]
---
禁止在源码中添加解释性注释`;

const LOCAL_MD = `---
title: 本机配置
tags: [local]
---
本地路径：~/work/foo`;

const KNOWLEDGE_ARCH = `# 架构

## 模块边界
- contracts 是底层
- kernel 依赖 providers`;

describe('loadRootAgents', () => {
  it('returns null when missing', async () => {
    const fs = new InMemoryFileSystem();
    const r = await loadRootAgents({ workspaceRoot: WORKSPACE, fs });
    expect(r).toBeNull();
  });

  it('loads root AGENTS.md with kind=root, priority=high', async () => {
    const fs = mkFs({ [`${WORKSPACE}/${ROOT_AGENTS_MD}`]: ROOT_AGENTS });
    const r = await loadRootAgents({ workspaceRoot: WORKSPACE, fs });
    expect(r).not.toBeNull();
    expect(r?.kind).toBe('root');
    expect(r?.priority).toBe('high');
    expect(r?.content).toContain('强制约定');
  });

  it('extracts title from first # heading', async () => {
    const fs = mkFs({ [`${WORKSPACE}/${ROOT_AGENTS_MD}`]: ROOT_AGENTS });
    const r = await loadRootAgents({ workspaceRoot: WORKSPACE, fs });
    expect(r?.title).toBe('Project Foo');
  });
});

describe('loadRules', () => {
  it('loads all .md files sorted by basename', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/${SHANHAI_RULES_DIR}/010-style.md`]: STYLE_RULES,
      [`${WORKSPACE}/${SHANHAI_RULES_DIR}/000-critical.md`]: CRITICAL_RULES,
    });
    const r = await loadRules({ workspaceRoot: WORKSPACE, fs });
    expect(r).toHaveLength(2);
    expect(r[0]?.path).toContain('000-critical.md');
    expect(r[1]?.path).toContain('010-style.md');
  });

  it('marks 000-/010- as critical priority', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/${SHANHAI_RULES_DIR}/000-critical.md`]: CRITICAL_RULES,
      [`${WORKSPACE}/${SHANHAI_RULES_DIR}/010-style.md`]: STYLE_RULES,
    });
    const r = await loadRules({ workspaceRoot: WORKSPACE, fs });
    expect(r[0]?.priority).toBe('critical');
    expect(r[1]?.priority).toBe('critical');
  });

  it('returns [] when rules dir missing', async () => {
    const fs = new InMemoryFileSystem();
    const r = await loadRules({ workspaceRoot: WORKSPACE, fs });
    expect(r).toEqual([]);
  });

  it('parses frontmatter tags', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/${SHANHAI_RULES_DIR}/000-critical.md`]: STYLE_RULES,
    });
    const r = await loadRules({ workspaceRoot: WORKSPACE, fs });
    expect(r[0]?.tags).toContain('style');
    expect(r[0]?.tags).toContain('ts');
  });
});

describe('loadLocalAgents', () => {
  it('loads .shanhai/local.md', async () => {
    const fs = mkFs({ [`${WORKSPACE}/${SHANHAI_LOCAL_MD}`]: LOCAL_MD });
    const r = await loadLocalAgents({ workspaceRoot: WORKSPACE, fs });
    expect(r).not.toBeNull();
    expect(r?.kind).toBe('local');
    expect(r?.priority).toBe('normal');
  });
});

describe('listKnowledge', () => {
  it('lists .shanhai/knowledge/*.md without auto-injecting', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/${SHANHAI_KNOWLEDGE_DIR}/architecture.md`]: KNOWLEDGE_ARCH,
    });
    const r = await listKnowledge({ workspaceRoot: WORKSPACE, fs });
    expect(r).toHaveLength(1);
    expect(r[0]?.kind).toBe('knowledge');
    expect(r[0]?.priority).toBe('low');
  });

  it('returns [] when knowledge dir missing', async () => {
    const fs = new InMemoryFileSystem();
    expect(await listKnowledge({ workspaceRoot: WORKSPACE, fs })).toEqual([]);
  });
});

describe('loadDirectoryAgents', () => {
  it('walks up from filePath to workspace root', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/packages/foo/AGENTS.md`]: '# foo module\n',
      [`${WORKSPACE}/packages/AGENTS.md`]: '# packages\n',
    });
    const r = await loadDirectoryAgents({
      filePath: `${WORKSPACE}/packages/foo/bar.ts`,
      workspaceRoot: WORKSPACE,
      fs,
    });
    expect(r.map((d) => d.path)).toEqual([
      `${WORKSPACE}/packages/AGENTS.md`,
      `${WORKSPACE}/packages/foo/AGENTS.md`,
    ]);
  });

  it('alreadyInjected prevents duplicates', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/packages/foo/AGENTS.md`]: '# foo\n',
    });
    const injected = new Set<string>([`${WORKSPACE}/packages/foo/AGENTS.md`]);
    const r = await loadDirectoryAgents({
      filePath: `${WORKSPACE}/packages/foo/bar.ts`,
      workspaceRoot: WORKSPACE,
      fs,
      alreadyInjected: injected,
    });
    expect(r).toEqual([]);
  });

  it('skips missing intermediate dirs', async () => {
    const fs = new InMemoryFileSystem();
    const r = await loadDirectoryAgents({
      filePath: `${WORKSPACE}/packages/foo/bar.ts`,
      workspaceRoot: WORKSPACE,
      fs,
    });
    expect(r).toEqual([]);
  });
});

describe('loadAll + loadIgnorePatterns', () => {
  it('loadAll returns everything', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/${ROOT_AGENTS_MD}`]: ROOT_AGENTS,
      [`${WORKSPACE}/${SHANHAI_RULES_DIR}/010-style.md`]: STYLE_RULES,
      [`${WORKSPACE}/${SHANHAI_LOCAL_MD}`]: LOCAL_MD,
      [`${WORKSPACE}/${SHANHAI_KNOWLEDGE_DIR}/architecture.md`]: KNOWLEDGE_ARCH,
    });
    const r = await loadAll({ workspaceRoot: WORKSPACE, fs });
    expect(r.root).not.toBeNull();
    expect(r.rules).toHaveLength(1);
    expect(r.local).not.toBeNull();
    expect(r.knowledge).toHaveLength(1);
  });

  it('loadIgnorePatterns merges .shanhai/ignore + .gitignore', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/.shanhai/ignore`]: 'node_modules\ndist',
      [`${WORKSPACE}/.gitignore`]: '.DS_Store',
    });
    const r = await loadIgnorePatterns(fs, WORKSPACE);
    expect(r).toContain('node_modules');
    expect(r).toContain('dist');
    expect(r).toContain('.DS_Store');
  });

  it('loadIgnorePatterns skips comments and blank lines', async () => {
    const fs = mkFs({
      [`${WORKSPACE}/.gitignore`]: '# comment\n\nnode_modules\n',
    });
    const r = await loadIgnorePatterns(fs, WORKSPACE);
    expect(r).toEqual(['node_modules']);
  });
});

describe('pruneAgentsByBudget', () => {
  function mkDoc(priority: AgentsDoc['priority'], content: string): AgentsDoc {
    return {
      path: '/x.md',
      kind: 'directory',
      priority,
      content,
      tags: [],
      loadedAt: '2026-09-23T00:00:00Z',
    };
  }

  it('keeps critical first', () => {
    const docs = [
      mkDoc('low', 'x'.repeat(1000)),
      mkDoc('critical', 'y'.repeat(100)),
      mkDoc('high', 'z'.repeat(100)),
    ];
    const r = pruneAgentsByBudget(docs, { capTokens: 100 });
    expect(r.kept.map((d) => d.priority)).toEqual(['critical']);
  });

  it('omits tail when over cap', () => {
    const docs = [
      mkDoc('critical', 'x'.repeat(200)),
      mkDoc('high', 'y'.repeat(200)),
      mkDoc('normal', 'z'.repeat(200)),
    ];
    const r = pruneAgentsByBudget(docs, { capTokens: 200, charsPerToken: 1 });
    expect(r.kept.length).toBe(1);
    expect(r.omitted.length).toBe(2);
  });
});

describe('renderAgentsBlock', () => {
  it('empty docs → empty block', () => {
    const r = renderAgentsBlock([]);
    expect(r.block).toBe('');
    expect(r.tokens).toBe(0);
  });

  it('renders multiple docs joined with separators', () => {
    const docs: AgentsDoc[] = [
      {
        path: '/r.md',
        kind: 'root',
        priority: 'high',
        content: '# root\n',
        tags: [],
        loadedAt: '2026-09-23',
      },
      {
        path: '/l.md',
        kind: 'local',
        priority: 'normal',
        content: '# local\n',
        tags: [],
        loadedAt: '2026-09-23',
      },
    ];
    const r = renderAgentsBlock(docs);
    expect(r.block).toContain('[root] /r.md');
    expect(r.block).toContain('[local] /l.md');
  });

  it('preserves named sections', () => {
    const doc: AgentsDoc = {
      path: '/r.md',
      kind: 'root',
      priority: 'high',
      content: `# project

## 强制约定
- use pnpm
- no comments

## 无关内容
应该被裁剪

## 禁区
- 不要改 contracts
`,
      tags: [],
      loadedAt: '2026-09-23',
    };
    const r = renderAgentsBlock([doc], { preserveSections: ['强制约定', '禁区'] });
    expect(r.block).toContain('强制约定');
    expect(r.block).toContain('use pnpm');
    expect(r.block).toContain('禁区');
    expect(r.block).toContain('不要改 contracts');
    expect(r.block).not.toContain('无关内容');
  });
});

describe('createAgentsLoader', () => {
  it('returns loader object with all methods', async () => {
    const fs = mkFs({ [`${WORKSPACE}/${ROOT_AGENTS_MD}`]: ROOT_AGENTS });
    const loader = createAgentsLoader({ workspaceRoot: WORKSPACE, fs });
    expect(typeof loader.loadRoot).toBe('function');
    expect(typeof loader.loadRules).toBe('function');
    expect(typeof loader.loadLocal).toBe('function');
    expect(typeof loader.listKnowledge).toBe('function');
    expect(typeof loader.loadAll).toBe('function');
    expect(typeof loader.loadDirectory).toBe('function');
    expect(typeof loader.loadIgnorePatterns).toBe('function');

    const r = await loader.loadAll();
    expect(r.root).not.toBeNull();
  });
});
