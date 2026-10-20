// create_skill：DSH SKILL.md 规范落盘 + 资源文件 + 重载
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext, ToolServices } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCreateSkillTool } from './create-skill-tool.ts';

function makeCtx(
  workspaceRoot: string,
  services: Partial<ToolServices> = {},
): ToolExecutionContext {
  const ac = new AbortController();
  return {
    sessionId: asSessionId('s1'),
    runId: asRunId('r1'),
    toolCallId: asToolCallId('tc1'),
    workspaceRoot,
    signal: ac.signal,
    services: services as ToolServices,
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: {} as never,
    budget: { remainingTokens: 100_000, remainingMs: 60_000 },
    startTime: Date.now(),
  };
}

describe('create_skill', () => {
  let dir: string;
  let home: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-create-skill-'));
    home = mkdtempSync(join(tmpdir(), 'shanhai-create-skill-home-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('按 DSH 规范写入 project 级 SKILL.md + frontmatter', async () => {
    const tool = createCreateSkillTool({ homeDir: home });
    const r = await runTool(
      tool,
      {
        name: 'commit-style',
        description: '按 Conventional Commits 生成提交信息',
        instructions: '# 提交规范\n1. 查看 git diff --cached\n2. 生成 type(scope): subject',
        whenToUse: '用户要求提交代码时',
        allowedTools: ['run_command', 'read_file'],
        triggers: ['commit', '提交'],
      },
      makeCtx(dir),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const path = join(dir, '.dsh', 'skills', 'commit-style', 'SKILL.md');
    expect(r.value.path).toBe(path);
    expect(existsSync(path)).toBe(true);

    const raw = readFileSync(path, 'utf-8');
    expect(raw).toContain('name: "commit-style"');
    expect(raw).toContain('description: "按 Conventional Commits 生成提交信息"');
    expect(raw).toContain('whenToUse: "用户要求提交代码时"');
    expect(raw).toContain('allowed-tools: ["run_command", "read_file"]');
    expect(raw).toContain('triggers: ["commit", "提交"]');
    expect(raw).toContain('# 提交规范');
    expect(r.value.files).toEqual(['SKILL.md']);
  });

  it('scope=user 写到注入的 homeDir/.dsh/skills', async () => {
    const tool = createCreateSkillTool({ homeDir: home });
    const r = await runTool(
      tool,
      {
        name: 'release-check',
        description: '发布前检查',
        instructions: 'run tests',
        scope: 'user',
      },
      makeCtx(dir),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.scope).toBe('user');
    expect(r.value.directory).toBe(join(home, '.dsh', 'skills', 'release-check'));
  });

  it('已存在且未 overwrite → conflict；overwrite=true 覆盖', async () => {
    const tool = createCreateSkillTool({ homeDir: home });
    const base = {
      name: 'my-skill',
      description: 'first',
      instructions: 'v1',
    };
    const first = await runTool(tool, base, makeCtx(dir));
    expect(first.ok).toBe(true);

    const second = await runTool(tool, { ...base, instructions: 'v2' }, makeCtx(dir));
    expect(second.ok).toBe(false);
    if (second.ok) return;
    const payload = (second.error as { details?: { toolError?: { toolErrorCode?: string } } })
      .details?.toolError;
    expect(payload?.toolErrorCode).toBe('conflict');

    const third = await runTool(
      tool,
      { ...base, description: 'second', instructions: 'v2', overwrite: true },
      makeCtx(dir),
    );
    expect(third.ok).toBe(true);
    const raw = readFileSync(join(dir, '.dsh', 'skills', 'my-skill', 'SKILL.md'), 'utf-8');
    expect(raw).toContain('description: "second"');
    expect(raw).toContain('v2');
  });

  it('resources 写入技能目录，且拒绝路径穿越', async () => {
    const tool = createCreateSkillTool({ homeDir: home });
    const r = await runTool(
      tool,
      {
        name: 'pdf',
        description: 'PDF 处理',
        instructions: '按 references/spec.md',
        resources: [{ path: 'references/spec.md', content: '# spec' }],
      },
      makeCtx(dir),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const spec = join(dir, '.dsh', 'skills', 'pdf', 'references', 'spec.md');
    expect(readFileSync(spec, 'utf-8')).toBe('# spec');
    expect(r.value.files).toContain('references/spec.md');

    const bad = await runTool(
      tool,
      {
        name: 'bad',
        description: 'bad',
        instructions: 'bad',
        resources: [{ path: '../escape.md', content: 'x' }],
      },
      makeCtx(dir),
    );
    expect(bad.ok).toBe(false);
  });

  it('写盘后调用 skills.reload；未注入服务时 reloaded=false', async () => {
    const reload = vi.fn(async () => []);
    const tool = createCreateSkillTool({ homeDir: home });
    const r = await runTool(
      tool,
      { name: 'with-reload', description: 'x', instructions: 'y' },
      makeCtx(dir, { skills: { list: () => [], load: () => null, reload } }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(reload).toHaveBeenCalledTimes(1);
    expect(r.value.reloaded).toBe(true);

    const noSvc = await runTool(
      tool,
      { name: 'no-reload', description: 'x', instructions: 'y' },
      makeCtx(dir),
    );
    expect(noSvc.ok).toBe(true);
    if (!noSvc.ok) return;
    expect(noSvc.value.reloaded).toBe(false);
  });

  it('project 落盘优先用 skills.projectSkillsDir（loader 扫描根）', async () => {
    const loaderRoot = join(dir, 'loader-workspace', '.dsh', 'skills');
    const tool = createCreateSkillTool({ homeDir: home });
    const r = await runTool(
      tool,
      { name: 'loader-root', description: 'x', instructions: 'y' },
      makeCtx(dir, {
        skills: {
          list: () => [],
          load: () => null,
          projectSkillsDir: () => loaderRoot,
        },
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.directory).toBe(join(loaderRoot, 'loader-root'));
    expect(existsSync(join(loaderRoot, 'loader-root', 'SKILL.md'))).toBe(true);
  });

  it('validate 拒绝非法 name / 空 description / 非 kebab-case', () => {
    const tool = createCreateSkillTool({ homeDir: home });
    expect(tool.validate({ name: 'Bad Name', description: 'x', instructions: 'y' }).ok).toBe(false);
    expect(tool.validate({ name: 'ok-name', description: '', instructions: 'y' }).ok).toBe(false);
    expect(tool.validate({ name: 'ok-name', description: 'x', instructions: '  ' }).ok).toBe(false);
    expect(tool.validate(null).ok).toBe(false);
    const valid = tool.validate({ name: 'ok-name', description: 'x', instructions: 'y' });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.scope).toBe('project');
    }
  });
});
