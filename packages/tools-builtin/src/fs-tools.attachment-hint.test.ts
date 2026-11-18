// 2026-11-18（附件实测回归）：read_file / edit_file 的 not-found 反查附件表。
//   背景：粘贴附件只存于 artifact 存储（path=原始文件名）。真实会话里模型把文件名
//   当磁盘路径 read_file → 失败 → glob/全盘搜索 20 分钟 → 误报「读不到附件」。
//   这里验证 not-found 命中附件时给出的引导（artifact_read 调用形态 + 不去找文件）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { editFileTool, readFileTool } from './fs-tools.ts';

interface FakeArtifactMeta {
  artifactId: string;
  alias?: string;
  kind: string;
  path: string;
  toolName: string;
  source: string;
  scope: string;
  tokens: number;
  lines: number;
  bytes: number;
  sha8: string;
  mtimeMs: number;
  state: string;
  sections: [];
}

const ATTACHMENT: FakeArtifactMeta = {
  artifactId: '01a1ed74-e0c7-7998-8b48-8c55ab5fea74',
  alias: 'a1',
  kind: 'markdown',
  path: '粘贴文本.txt',
  toolName: 'attachment',
  source: 'attachment',
  scope: '粘贴文本.txt',
  tokens: 53342,
  lines: 4592,
  bytes: 195953,
  sha8: 'b60a656c',
  mtimeMs: Date.now(),
  state: 'ok',
  sections: [],
};

function ctxWithArtifacts(workspaceRoot: string, metas: FakeArtifactMeta[]): ToolExecutionContext {
  const ac = new AbortController();
  return {
    sessionId: asSessionId('s'),
    runId: asRunId('r'),
    toolCallId: asToolCallId('tc'),
    workspaceRoot,
    signal: ac.signal,
    services: {
      artifacts: {
        // 2026-11-18 别名场景：read_file("a1") —— stat 精确命中
        stat: (id: string) => {
          if (id === 'a1' || id === ATTACHMENT.artifactId) return metas[0];
          const e = new Error(`artifact not found: ${id}`);
          e.name = 'ArtifactNotFoundError';
          throw e;
        },
        find: (query: Record<string, unknown>) => {
          const text = typeof query['text'] === 'string' ? query['text'].toLowerCase() : '';
          return metas.filter(
            (m) =>
              m.path.toLowerCase().includes(text) || m.scope.toLowerCase().includes(text),
          );
        },
      },
    } as never,
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 1000, remainingMs: 1000 },
    startTime: Date.now(),
  };
}

let tmpDir = '';
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-attach-hint-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/** runTool 的错误是 withToolError 包过的 ShanhaiError：payload 挂在 details.toolError。 */
function toolErrorPayload(err: unknown): {
  nextAction?: string;
  suggestedTool?: string;
  details?: Record<string, unknown>;
} {
  const details = (err as { details?: Record<string, unknown> }).details;
  return (details?.['toolError'] ?? {}) as {
    nextAction?: string;
    suggestedTool?: string;
    details?: Record<string, unknown>;
  };
}

describe('read_file / edit_file not-found 反查附件（2026-11-18）', () => {
  it('文件名命中附件 → 引导 artifact_read，并明说不在文件系统', async () => {
    const ctx = ctxWithArtifacts(tmpDir, [ATTACHMENT]);
    const r = await runTool(readFileTool, { path: '粘贴文本.txt' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const tool = toolErrorPayload(r.error);
      expect(tool.suggestedTool).toBe('artifact_read');
      expect(tool.nextAction).toContain('用户附件');
      expect(tool.nextAction).toContain('artifact_read');
      expect(tool.nextAction).toContain('不要在文件系统里找它');
      expect(tool.details?.['attachmentArtifactId']).toBe(ATTACHMENT.artifactId);
    }
  });

  it('2026-11-18 别名当路径（read_file("a1")）→ stat 反查命中，引导 artifact_read 带分页示例', async () => {
    const ctx = ctxWithArtifacts(tmpDir, [ATTACHMENT]);
    const r = await runTool(readFileTool, { path: 'a1' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const tool = toolErrorPayload(r.error);
      expect(tool.suggestedTool).toBe('artifact_read');
      expect(tool.nextAction).toContain('read_file 不能读用户附件');
      expect(tool.nextAction).toContain(`"artifactId":"${ATTACHMENT.artifactId}"`);
      expect(tool.nextAction).toContain('offset');
      expect(tool.nextAction).toContain('limit');
      expect(tool.details?.['attachmentArtifactId']).toBe(ATTACHMENT.artifactId);
    }
  });

  it('完整 artifactId（uuid）当路径同样被 stat 命中', async () => {
    const ctx = ctxWithArtifacts(tmpDir, [ATTACHMENT]);
    const r = await runTool(
      readFileTool,
      { path: '01a1ed74-e0c7-7998-8b48-8c55ab5fea74' },
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(toolErrorPayload(r.error).suggestedTool).toBe('artifact_read');
    }
  });

  it('带目录前缀的路径也按 basename 命中（模型常拼绝对路径）', async () => {
    const ctx = ctxWithArtifacts(tmpDir, [ATTACHMENT]);
    const r = await runTool(readFileTool, { path: 'C:/Users/x/Downloads/粘贴文本.txt' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const tool = toolErrorPayload(r.error);
      expect(tool.suggestedTool).toBe('artifact_read');
    }
  });

  it('非附件来源的同名 artifact / 完全不命中 → 保持原 list_dir 提示', async () => {
    const grepArtifact: FakeArtifactMeta = { ...ATTACHMENT, source: 'grep', path: '粘贴文本.txt' };
    const r1 = await runTool(
      readFileTool,
      { path: '粘贴文本.txt' },
      ctxWithArtifacts(tmpDir, [grepArtifact]),
    );
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(toolErrorPayload(r1.error).suggestedTool).toBe('list_dir');
    }

    const r2 = await runTool(
      readFileTool,
      { path: '别的文件.txt' },
      ctxWithArtifacts(tmpDir, [ATTACHMENT]),
    );
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(toolErrorPayload(r2.error).suggestedTool).toBe('list_dir');
    }
  });

  it('services 无 artifacts → 不抛错，保持原提示', async () => {
    const ac = new AbortController();
    const ctx = {
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      toolCallId: asToolCallId('tc'),
      workspaceRoot: tmpDir,
      signal: ac.signal,
      services: {},
      emit() {},
      async requestPermission() {
        return { effect: 'allow', scope: 'once', remembered: false };
      },
      budget: { remainingTokens: 1000, remainingMs: 1000 },
      startTime: Date.now(),
    } as never as ToolExecutionContext;
    const r = await runTool(readFileTool, { path: '粘贴文本.txt' }, ctx);
    expect(r.ok).toBe(false);
  });

  it('edit_file 命中附件 → 引导 artifact_read（附件正文不可编辑）', async () => {
    const ctx = ctxWithArtifacts(tmpDir, [ATTACHMENT]);
    const r = await runTool(
      editFileTool,
      { path: '粘贴文本.txt', edits: [{ oldString: 'a', newString: 'b' }] },
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const tool = toolErrorPayload(r.error);
      expect(tool.suggestedTool).toBe('artifact_read');
      expect(tool.nextAction).toContain('不可直接编辑');
    }
  });
});
