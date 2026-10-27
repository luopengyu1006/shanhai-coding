// Mission（规格驱动开发）desktop 执行器
//
//   CLI 的 mission 默认 runner 读 ~/.shanhai/config.json + env；
//   desktop 用户通常在「设置 → 模型」里配置 models.json —— 这里按 desktop 的
//   provider 解析顺序（catalog.activeModelId → config/env）构造 AgentRunner，
//   注入 runMissionTask，避免 GUI 里跑任务时提示“未配置 apiKey”。

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import type { AgentRunRequest, AgentRunResult } from '@shanhai/cli';
import { asSessionId, type Budget, type LlmRequest, type LlmStreamChunk } from '@shanhai/contracts';
import { assertWorkspaceFree, bootstrapRuntime, deriveProjectKeyId } from '@shanhai/kernel';
import { selectDesktopProvider } from './llm-bridge.ts';

export interface DesktopMissionRunnerOptions {
  /** mission 专用 runtime 数据目录（通常 <workspace>/.shanhai） */
  dataDir: string;
  /** desktop 全局数据目录（models.json 所在，通常 app.getPath('userData')） */
  catalogDataDir?: string;
  timeoutSec: number;
}

export function createDesktopMissionRunner(
  opts: DesktopMissionRunnerOptions,
): (req: AgentRunRequest) => Promise<AgentRunResult> {
  return async (req: AgentRunRequest): Promise<AgentRunResult> => {
    // P2.5：AgentHub 托管任务占用该工作区时拒绝启动，避免同目录并发写
    assertWorkspaceFree(req.workspace);
    const { provider, source } = selectDesktopProvider({
      ...(opts.catalogDataDir !== undefined ? { dataDir: opts.catalogDataDir } : {}),
    });
    if (source.startsWith('desktop-echo')) {
      throw new Error(
        '任务书需要真实模型：请在「设置 → 模型」中配置 apiKey（或在 ~/.shanhai/config.json / OPENAI_API_KEY 中配置）',
      );
    }

    const chat = async function* (request: LlmRequest): AsyncIterable<LlmStreamChunk> {
      yield* provider.chatStream(request);
    };

    await mkdir(opts.dataDir, { recursive: true });
    const rt = await bootstrapRuntime({
      dataDir: opts.dataDir,
      workspaceRoot: req.workspace,
      providers: { chat },
    });
    try {
      const sessionId = asSessionId(`mission-${randomUUID()}`);
      const budget: Budget = {
        maxTokensPerRun: null,
        maxCostUsdPerRun: null,
        maxTokensPerSession: null,
        maxCostUsdPerSession: null,
        maxToolCallsPerRun: null,
        maxWallClockMsPerRun: opts.timeoutSec * 1000,
        onExceed: 'abort',
      };
      rt.sessionRepo.create({
        id: sessionId,
        workspaceRoot: req.workspace,
        projectKey: deriveProjectKeyId(req.workspace),
        profileId: 'mission',
        budget,
        title: `mission ${req.task.id}`,
      });
      const handle = await rt.orchestrator.start({
        sessionId,
        trigger: 'user',
        workspaceRoot: req.workspace,
        history: [{ role: 'user', content: req.prompt }],
        purpose: 'execute',
        reflectProjectKey: deriveProjectKeyId(req.workspace),
      });
      const timer = setTimeout(() => {
        void handle.abort();
      }, opts.timeoutSec * 1000);
      const onAbort = (): void => {
        void handle.abort();
      };
      if (req.signal?.aborted === true) {
        void handle.abort();
      } else {
        req.signal?.addEventListener('abort', onAbort, { once: true });
      }
      let outcome: Awaited<typeof handle.done>;
      try {
        outcome = await handle.done;
      } finally {
        req.signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
      }
      const usage = readUsage(rt, sessionId);
      const status =
        outcome.status === 'completed'
          ? 'completed'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'failed';
      return {
        status,
        detail: `run ${handle.runId} status=${String(outcome.status)}`,
        ...(usage !== null ? { usage } : {}),
      };
    } finally {
      await rt.shutdown();
    }
  };
}

function readUsage(
  rt: {
    usageRepo: {
      sessionAggregate(sessionId: string): {
        promptTokens: number;
        completionTokens: number;
        totalCostUsd: number;
      };
    };
  },
  sessionId: string,
): { tokens: number; costUsd: number } | null {
  try {
    const agg = rt.usageRepo.sessionAggregate(sessionId);
    return {
      tokens: agg.promptTokens + agg.completionTokens,
      costUsd: agg.totalCostUsd,
    };
  } catch {
    return null;
  }
}
