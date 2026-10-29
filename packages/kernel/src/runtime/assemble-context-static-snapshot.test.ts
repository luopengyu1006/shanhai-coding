// §Cache Prefix：项目知识 / skill 目录的「run 内冻结」契约。
//   两者都在 cache prefix（稳定 system 段）里，但来源是磁盘，工具执行随时可能改写。
//   若每轮重读 → 前缀在同一个 run 中途变化 → 整段 prefix cache（含其后全部 history）作废。
//   本测试锁住三条语义：
//     1) 同 runId 内只读一次（中途改写文件不影响本轮前缀）
//     2) 跨 run（新 runId）重新读取
//     3) 无 runId（单测 / 未接线路径）保持原「每轮现取」行为

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SkillCatalogEntry } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAssembleContext } from './bootstrap-runtime.ts';

const INPUT = {
  sessionId: 'session-static-snapshot',
  history: [{ role: 'user', content: 'hi' }],
} as never;

function makeAssemble(opts: {
  workspaceRoot: string;
  skillCatalog?: () => readonly SkillCatalogEntry[];
}) {
  const session = { id: 'session-static-snapshot', workspaceRoot: opts.workspaceRoot };
  return buildAssembleContext({
    sessionRepo: { getById: () => session } as never,
    toolRegistry: {
      all: () => [],
      select: () => ({ tools: [], schemas: [], dropped: [], tokens: 0 }),
    } as never,
    memoryService: {
      recall: async () => ({ entries: [], renderedBlock: '' }),
      snapshotWorkingMemory: () => ({
        todos: [],
        fileTouches: [],
        scratchpad: [],
        openQuestions: [],
      }),
    } as never,
    memoryPackService: { ensurePack: () => null } as never,
    workspaceRoot: opts.workspaceRoot,
    stageDetector: { getCurrentStage: () => 'explore' } as never,
    loopGuard: { getRecentNudgeMessages: () => [] } as never,
    getMemoryInjectionEnabled: () => false,
    ...(opts.skillCatalog ? { skillCatalog: opts.skillCatalog } : {}),
  });
}

function skill(name: string): SkillCatalogEntry {
  return { name, displayName: name, description: `${name} desc` };
}

describe('assembleContext 稳定前缀快照（run 内冻结）', () => {
  let dir: string;
  let agentsFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-static-snapshot-'));
    agentsFile = join(dir, 'AGENTS.md');
    writeFileSync(agentsFile, '# rules v1\n', 'utf-8');
  });

  afterEach(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore EBUSY on Windows
    }
  });

  it('同一 runId 内工具改写 AGENTS.md → 前缀不变；新 runId 才重新读取', async () => {
    const assemble = makeAssemble({ workspaceRoot: dir });

    const first = await assemble(INPUT, {} as never, { runId: 'run-1' as never });
    expect(first.projectKnowledge.renderedBlock).toContain('rules v1');

    // 模拟 run 中途的 write_file / edit_file
    writeFileSync(agentsFile, '# rules v2\n', 'utf-8');

    const second = await assemble(INPUT, {} as never, { runId: 'run-1' as never });
    expect(second.projectKnowledge.renderedBlock).toContain('rules v1');
    expect(second.projectKnowledge.renderedBlock).not.toContain('rules v2');

    const nextRun = await assemble(INPUT, {} as never, { runId: 'run-2' as never });
    expect(nextRun.projectKnowledge.renderedBlock).toContain('rules v2');
  });

  it('skill 目录 provider 在 run 内只调用一次', async () => {
    let calls = 0;
    const assemble = makeAssemble({
      workspaceRoot: dir,
      skillCatalog: () => {
        calls += 1;
        return [skill('alpha')];
      },
    });

    const first = await assemble(INPUT, {} as never, { runId: 'run-1' as never });
    expect(first.skillCatalog?.map((s) => s.name)).toEqual(['alpha']);
    await assemble(INPUT, {} as never, { runId: 'run-1' as never });
    expect(calls).toBe(1);

    await assemble(INPUT, {} as never, { runId: 'run-2' as never });
    expect(calls).toBe(2);
  });

  it('无 runId → 不冻结（保持每轮现取）', async () => {
    let calls = 0;
    const assemble = makeAssemble({
      workspaceRoot: dir,
      skillCatalog: () => {
        calls += 1;
        return [];
      },
    });

    await assemble(INPUT, {} as never);
    writeFileSync(agentsFile, '# rules v2\n', 'utf-8');
    const second = await assemble(INPUT, {} as never);
    expect(calls).toBe(2);
    expect(second.projectKnowledge.renderedBlock).toContain('rules v2');
  });
});
