import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseAgentMd, projectVerifyTool } from './project-verify.ts';

describe('project_verify (M2-17)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-pv-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('parses markdown tables into purpose/command pairs', () => {
    const md = `# Test

## 常用命令
| 目的 | 命令 |
| --- | --- |
| lint | \`pnpm lint\` |
| typecheck | \`pnpm typecheck\` |
| test | \`pnpm test\` |
`;
    const steps = parseAgentMd(md);
    expect(steps.length).toBe(3);
    expect(steps[0]).toEqual({ purpose: 'lint', command: 'pnpm lint' });
    expect(steps[1]?.command).toBe('pnpm typecheck');
  });

  it('ignores non-table lines', () => {
    const md = `random paragraph\n\n| 目的 | 命令 |\n|---|---|\n| x | \`a\` |\n\nother text`;
    expect(parseAgentMd(md).length).toBe(1);
  });

  it('runs each step and reports passed/failed', async () => {
    writeFileSync(
      join(dir, 'AGENTS.md'),
      `# Project\n\n## 常用命令\n| 目的 | 命令 |\n| --- | --- |\n| ok | \`node -e "console.log('hi')"\` |\n| fail | \`node -e "process.exit(2)"\` |\n| ok2 | \`node -e "console.log('x')"\` |\n`,
    );
    const r = await runTool(
      projectVerifyTool,
      { workspaceRoot: dir, timeoutMs: 5_000 },
      {} as never,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.total).toBe(3);
      expect(r.value.passed).toBe(2);
      expect(r.value.failed).toBe(1);
      expect(r.value.steps[1]?.passed).toBe(false);
      expect(r.value.steps[1]?.exitCode).toBe(2);
    }
  });

  it('stops on first failure when stopOnFirstFailure=true', async () => {
    writeFileSync(
      join(dir, 'AGENTS.md'),
      `| a | \`node -e "process.exit(1)"\` |\n| b | \`node -e "console.log(1)"\` |\n| c | \`node -e "console.log(2)"\` |`,
    );
    const r = await runTool(
      projectVerifyTool,
      { workspaceRoot: dir, stopOnFirstFailure: true },
      {} as never,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.total).toBe(1);
      expect(r.value.failed).toBe(1);
    }
  });

  it('skips destructive commands', async () => {
    writeFileSync(join(dir, 'AGENTS.md'), `| bad | \`rm -rf /\` |\n| ok | \`node -e "1"\` |`);
    const r = await runTool(projectVerifyTool, { workspaceRoot: dir }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.skipped).toBe(1);
      expect(r.value.passed).toBe(1);
      expect(r.value.steps[0]?.skipped).toBe(true);
    }
  });

  it('errors when AGENTS.md missing', async () => {
    const r = await runTool(projectVerifyTool, { workspaceRoot: dir }, {} as never);
    expect(r.ok).toBe(false);
  });

  it('accepts custom path', async () => {
    writeFileSync(join(dir, 'CUSTOM.md'), `| a | \`node -e "console.log(1)"\` |`);
    const r = await runTool(
      projectVerifyTool,
      { workspaceRoot: dir, path: 'CUSTOM.md' },
      {} as never,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.agentMdPath).toContain('CUSTOM.md');
    }
  });

  it('tool rejects missing workspaceRoot', async () => {
    const r = await runTool(projectVerifyTool, {} as never, {} as never);
    expect(r.ok).toBe(false);
  });

  it('reports duration for each step', async () => {
    writeFileSync(join(dir, 'AGENTS.md'), `| a | \`node -e "console.log(1)"\` |`);
    const r = await runTool(projectVerifyTool, { workspaceRoot: dir }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.steps[0]?.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('captures stdout/stderr from failed step', async () => {
    writeFileSync(
      join(dir, 'AGENTS.md'),
      `| a | \`node -e "console.error('boom'); process.exit(3)"\` |`,
    );
    const r = await runTool(projectVerifyTool, { workspaceRoot: dir }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.steps[0]?.stderr).toContain('boom');
      expect(r.value.steps[0]?.exitCode).toBe(3);
    }
  });
});
