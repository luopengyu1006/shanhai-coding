// J-1 / ADR-0033 · L1.1：project-knowledge-loader 的 unit tests
//   覆盖：缺失文件 / 单 AGENTS.md / 多 rules / 包截断 / 总预算 / 相对路径 / package.json 解析

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listProjectRuleFiles,
  loadProjectKnowledge,
  readProjectRuleFile,
} from './project-knowledge-loader.ts';

describe('loadProjectKnowledge', () => {
  let work: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'shp-kn-'));
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it('returns "未发现" block when nothing exists', () => {
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.filesLoaded).toBe(0);
    expect(r.truncated).toBe(false);
    expect(r.renderedBlock).toContain('# 项目知识（未发现）');
    expect(r.renderedBlock).toContain('AGENTS.md');
    expect(r.renderedBlock).toContain('.shanhai/rules/*.md');
    expect(r.renderedBlock).toContain('package.json');
  });

  it('loads AGENTS.md when present', () => {
    writeFileSync(join(work, 'AGENTS.md'), '# 项目规则\n\n不准写 console.log\n');
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.filesLoaded).toBe(1);
    expect(r.renderedBlock).toContain('## AGENTS.md');
    expect(r.renderedBlock).toContain('不准写 console.log');
  });

  it('loads multiple .shanhai/rules/*.md files sorted alphabetically', () => {
    mkdirSync(join(work, '.shanhai', 'rules'), { recursive: true });
    writeFileSync(join(work, '.shanhai', 'rules', 'z-last.md'), 'z 规则');
    writeFileSync(join(work, '.shanhai', 'rules', 'a-first.md'), 'a 规则');
    writeFileSync(join(work, '.shanhai', 'rules', 'b-second.md'), 'b 规则');
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.filesLoaded).toBe(3);
    const order = [
      '.shanhai/rules/a-first.md',
      '.shanhai/rules/b-second.md',
      '.shanhai/rules/z-last.md',
    ];
    for (let i = 0; i < order.length; i += 1) {
      const idx = r.renderedBlock.indexOf(`## ${order[i]}`);
      expect(idx).toBeGreaterThan(0);
      if (i > 0) {
        const prevIdx = r.renderedBlock.indexOf(`## ${order[i - 1]}`);
        expect(idx).toBeGreaterThan(prevIdx);
      }
    }
  });

  it('limits rule files to maxRuleFiles (10 default)', () => {
    mkdirSync(join(work, '.shanhai', 'rules'), { recursive: true });
    for (let i = 0; i < 15; i += 1) {
      writeFileSync(
        join(work, '.shanhai', 'rules', `rule-${String(i).padStart(2, '0')}.md`),
        `rule ${i}`,
      );
    }
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.filesLoaded).toBe(10);
  });

  it('truncates AGENTS.md exceeding maxAgentsChars', () => {
    const long = 'A'.repeat(20_000);
    writeFileSync(join(work, 'AGENTS.md'), long);
    const r = loadProjectKnowledge({
      workspaceRoot: work,
      maxAgentsChars: 100,
    });
    expect(r.filesLoaded).toBe(1);
    expect(r.renderedBlock).toContain('truncated');
  });

  it('truncates overall when total budget exceeded', () => {
    writeFileSync(join(work, 'AGENTS.md'), 'A'.repeat(5000));
    mkdirSync(join(work, '.shanhai', 'rules'), { recursive: true });
    writeFileSync(join(work, '.shanhai', 'rules', 'r1.md'), 'B'.repeat(5000));
    const r = loadProjectKnowledge({
      workspaceRoot: work,
      maxChars: 3000,
      maxAgentsChars: 5000,
      maxRuleChars: 5000,
    });
    expect(r.truncated).toBe(true);
    expect(r.renderedBlock.length).toBeLessThan(15_000);
  });

  it('extracts package.json top-level fields (name/version/description/type/private)', () => {
    writeFileSync(
      join(work, 'package.json'),
      JSON.stringify({
        name: 'shanhai-coding',
        version: '0.0.0',
        description: 'A coding agent system.',
        type: 'module',
        private: true,
        scripts: { test: 'pnpm test' },
        dependencies: { foo: '1.0.0' },
      }),
    );
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.filesLoaded).toBe(1);
    expect(r.renderedBlock).toContain('## package.json');
    expect(r.renderedBlock).toContain('name: shanhai-coding');
    expect(r.renderedBlock).toContain('version: 0.0.0');
    expect(r.renderedBlock).toContain('description: A coding agent system.');
    expect(r.renderedBlock).toContain('type: module');
    expect(r.renderedBlock).toContain('private: true');
    // scripts/dependencies 不暴露
    expect(r.renderedBlock).not.toContain('pnpm test');
    expect(r.renderedBlock).not.toContain('"foo"');
  });

  it('skips invalid package.json without throwing', () => {
    writeFileSync(join(work, 'package.json'), 'not valid json {{');
    writeFileSync(join(work, 'AGENTS.md'), 'agents md');
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.filesLoaded).toBe(1);
    expect(r.renderedBlock).toContain('agents md');
  });

  it('combines AGENTS.md + rules + package.json', () => {
    writeFileSync(join(work, 'AGENTS.md'), 'AGENTS 内容');
    mkdirSync(join(work, '.shanhai', 'rules'), { recursive: true });
    writeFileSync(join(work, '.shanhai', 'rules', 'coding-style.md'), 'coding rule');
    writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'app' }));
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.filesLoaded).toBe(3);
    expect(r.renderedBlock).toContain('AGENTS 内容');
    expect(r.renderedBlock).toContain('coding rule');
    expect(r.renderedBlock).toContain('name: app');
  });

  it('shows workspace path in header', () => {
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.renderedBlock).toContain(`workspace: \`${work}\``);
  });

  it('returns empty block when package.json has no recognizable fields', () => {
    writeFileSync(
      join(work, 'package.json'),
      JSON.stringify({ scripts: { test: 'foo' }, dependencies: {} }),
    );
    const r = loadProjectKnowledge({ workspaceRoot: work });
    expect(r.filesLoaded).toBe(0);
  });
});

describe('listProjectRuleFiles', () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'shp-kn-list-'));
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it('returns empty list when .shanhai/rules does not exist', () => {
    expect(listProjectRuleFiles(work)).toEqual([]);
  });

  it('returns sorted md file paths relative to workspaceRoot', () => {
    mkdirSync(join(work, '.shanhai', 'rules'), { recursive: true });
    writeFileSync(join(work, '.shanhai', 'rules', 'z.md'), '');
    writeFileSync(join(work, '.shanhai', 'rules', 'a.md'), '');
    expect(listProjectRuleFiles(work)).toEqual(['.shanhai/rules/a.md', '.shanhai/rules/z.md']);
  });

  it('ignores non-md files', () => {
    mkdirSync(join(work, '.shanhai', 'rules'), { recursive: true });
    writeFileSync(join(work, '.shanhai', 'rules', 'a.md'), '');
    writeFileSync(join(work, '.shanhai', 'rules', 'b.txt'), '');
    expect(listProjectRuleFiles(work)).toEqual(['.shanhai/rules/a.md']);
  });
});

describe('readProjectRuleFile', () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'shp-kn-read-'));
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it('returns content when file exists', () => {
    mkdirSync(join(work, '.shanhai', 'rules'), { recursive: true });
    writeFileSync(join(work, '.shanhai', 'rules', 'rule.md'), 'rule content');
    expect(readProjectRuleFile(work, 'rule.md')).toBe('rule content');
  });

  it('rejects path traversal attempts', () => {
    expect(readProjectRuleFile(work, '../package.json')).toBeNull();
    expect(readProjectRuleFile(work, '/etc/passwd')).toBeNull();
  });

  it('returns null when file does not exist', () => {
    expect(readProjectRuleFile(work, 'missing.md')).toBeNull();
  });
});
