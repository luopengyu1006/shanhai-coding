// SPEC §7.5 / §19 M3-19 — agents-generator 单测
//   覆盖：
//     1. 根 AGENTS.md 模板含强制约定 / 架构 / 命令 / 禁区 / 术语
//     2. rules/*.md 含 front-matter + items
//     3. knowledge/*.md 多段正文
//     4. 完整骨架生成（含默认 monorepo）
//     5. front-matter 可关
//     6. 默认 monorepo 骨架完整

import { describe, expect, it } from 'vitest';
import {
  createAgentMdGenerator,
  defaultMonorepoSkeleton,
  generateFullSkeleton,
  generateKnowledge,
  generateRootAgentsMd,
  generateRule,
} from './agents-generator.ts';

describe('generateRootAgentsMd', () => {
  it('contains all required sections', () => {
    const md = generateRootAgentsMd({
      facts: {
        projectName: 'Test',
        conventions: ['use pnpm'],
        architecture: 'monorepo with packages',
        forbiddenZones: ['do not edit contracts'],
        terminology: [{ term: 'x', meaning: 'y' }],
        commands: [{ purpose: 'build', command: 'pnpm build' }],
      },
    });
    expect(md).toContain('# Test');
    expect(md).toContain('## 强制约定');
    expect(md).toContain('use pnpm');
    expect(md).toContain('## 架构概览');
    expect(md).toContain('## 常用命令');
    expect(md).toContain('pnpm build');
    expect(md).toContain('## 禁区');
    expect(md).toContain('do not edit contracts');
    expect(md).toContain('## 领域术语');
    expect(md).toContain('**x**：y');
  });

  it('default packageManager = pnpm', () => {
    const md = generateRootAgentsMd({ facts: { projectName: 'X' } });
    expect(md).toContain('pnpm i');
    expect(md).toContain('pnpm verify');
  });

  it('custom packageManager / verify', () => {
    const md = generateRootAgentsMd({
      facts: { projectName: 'X', packageManager: 'bun', verify: 'bun run check' },
    });
    expect(md).toContain('bun i');
    expect(md).toContain('bun run check');
  });

  it('omits sections when facts missing', () => {
    const md = generateRootAgentsMd({ facts: { projectName: 'X' } });
    expect(md).not.toContain('## 强制约定');
    expect(md).not.toContain('## 禁区');
  });

  it('withoutFrontmatter disables front-matter', () => {
    const md = generateRootAgentsMd({ facts: { projectName: 'X' }, withFrontmatter: false });
    expect(md.startsWith('# X')).toBe(true);
    expect(md).not.toContain('---');
  });
});

describe('generateRule', () => {
  it('contains title + items + tags', () => {
    const md = generateRule({
      filename: '000-critical',
      title: '关键规则',
      items: ['no secrets', 'no comments'],
      tags: ['critical'],
    });
    expect(md).toContain('title: 关键规则');
    expect(md).toContain('tags: [critical]');
    expect(md).toContain('# 关键规则');
    expect(md).toContain('- no secrets');
    expect(md).toContain('- no comments');
  });

  it('handles missing tags', () => {
    const md = generateRule({ filename: 'x', title: 'X', items: ['a'] });
    expect(md).not.toContain('tags:');
  });
});

describe('generateKnowledge', () => {
  it('contains all sections + tags', () => {
    const md = generateKnowledge({
      filename: 'arch',
      title: '架构',
      sections: [
        { heading: '分层', body: 'Host → Runtime' },
        { heading: '事件溯源', body: 'EventStore fold' },
      ],
      tags: ['architecture'],
    });
    expect(md).toContain('title: 架构');
    expect(md).toContain('tags: [architecture]');
    expect(md).toContain('## 分层');
    expect(md).toContain('Host → Runtime');
    expect(md).toContain('## 事件溯源');
  });
});

describe('generateFullSkeleton', () => {
  it('produces root AGENTS.md + rules + knowledge', () => {
    const out = generateFullSkeleton({
      facts: { projectName: 'Skel' },
      rules: [{ filename: '000-x', title: 'X', items: ['a'] }],
      knowledge: [{ filename: 'k', title: 'K', sections: [{ heading: 'h', body: 'b' }] }],
    });
    expect(out.files['AGENTS.md']).toContain('# Skel');
    expect(out.files['.shanhai/rules/000-x.md']).toContain('- a');
    expect(out.files['.shanhai/knowledge/k.md']).toContain('## h');
  });

  it('custom shanhaiDir', () => {
    const out = generateFullSkeleton({
      facts: { projectName: 'X' },
      rules: [{ filename: '000-x', title: 'X', items: ['a'] }],
      shanhaiDir: '.config/shanhai',
    });
    expect(out.files['.config/shanhai/rules/000-x.md']).toBeDefined();
  });
});

describe('defaultMonorepoSkeleton', () => {
  it('produces complete monorepo skeleton', () => {
    const input = defaultMonorepoSkeleton('shanhai-coding');
    const out = generateFullSkeleton(input);
    expect(out.files['AGENTS.md']).toContain('# shanhai-coding');
    expect(out.files['AGENTS.md']).toContain('packages/contracts');
    expect(out.files['.shanhai/rules/000-critical.md']).toContain('关键规则');
    expect(out.files['.shanhai/rules/010-style.md']).toContain('代码风格');
    expect(out.files['.shanhai/knowledge/architecture.md']).toContain('架构概览');
    expect(out.files['.shanhai/knowledge/memory-system.md']).toContain('记忆系统');
  });
});

describe('createAgentMdGenerator', () => {
  it('returns a callable function', () => {
    const fn = createAgentMdGenerator({ facts: { projectName: 'X' } });
    const out = fn();
    expect(out.files['AGENTS.md']).toContain('# X');
  });
});
