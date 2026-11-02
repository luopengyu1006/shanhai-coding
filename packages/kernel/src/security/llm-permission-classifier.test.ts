import type { LlmRequest, LlmStreamChunk } from '@shanhai/contracts';
import type { PermissionClassificationInput } from '@shanhai/guard';
import { describe, expect, it, vi } from 'vitest';
import { createLlmPermissionClassifier } from './llm-permission-classifier.ts';

function input(): PermissionClassificationInput {
  return {
    mode: 'balanced',
    detail: { toolName: 'http_request', tier: 'network' },
    plan: {
      toolName: 'http_request',
      tier: 'network',
      effectiveTier: 'network',
      commands: [],
      paths: [],
      unknownSemantics: false,
      summary: '网络请求',
    },
    findings: [],
    reversible: false,
    workspaceRoot: '/ws',
  };
}

async function* stream(text: string): AsyncIterable<LlmStreamChunk> {
  yield { type: 'text_delta', text };
}

describe('LLM 权限分类器', () => {
  it('解析严格 JSON 并返回结构化裁决', async () => {
    const c = createLlmPermissionClassifier({
      chat: () => stream('{"risk":"low","reversible":true,"reasonCode":"read_only"}'),
    });
    await expect(c.classify(input())).resolves.toEqual({
      risk: 'low',
      reversible: true,
      reasonCode: 'read_only',
    });
  });

  it('可以吞掉 markdown 包裹，只取第一个 JSON 对象', async () => {
    const c = createLlmPermissionClassifier({
      chat: () => stream('```json\n{"risk":"high","reversible":false,"reasonCode":"x"}\n```'),
    });
    await expect(c.classify(input())).resolves.toEqual({
      risk: 'high',
      reversible: false,
      reasonCode: 'x',
    });
  });

  it('非法 JSON / 非法枚举 → null（fail-closed）', async () => {
    const broken = createLlmPermissionClassifier({ chat: () => stream('not json') });
    await expect(broken.classify(input())).resolves.toBeNull();
    const badEnum = createLlmPermissionClassifier({
      chat: () => stream('{"risk":"extreme","reversible":true}'),
    });
    await expect(badEnum.classify(input())).resolves.toBeNull();
  });

  it('provider 抛错 → null', async () => {
    const c = createLlmPermissionClassifier({
      chat: () => {
        throw new Error('provider down');
      },
    });
    await expect(c.classify(input())).resolves.toBeNull();
  });

  it('超时 → null', async () => {
    const c = createLlmPermissionClassifier({
      timeoutMs: 10,
      chat: async function* () {
        await new Promise((r) => setTimeout(r, 50));
        yield { type: 'text_delta', text: '{"risk":"low","reversible":true}' };
      },
    });
    await expect(c.classify(input())).resolves.toBeNull();
  });

  it('不把文件内容等非结构化字段发给模型', async () => {
    const chat = vi.fn((_req: LlmRequest) =>
      stream('{"risk":"low","reversible":true,"reasonCode":"r"}'),
    );
    const c = createLlmPermissionClassifier({ chat });
    await c.classify(input());
    const req = chat.mock.calls[0]?.[0];
    const userText = req?.messages[1]?.content ?? '';
    expect(userText).not.toContain('content');
    expect(userText).toContain('http_request');
  });
});
