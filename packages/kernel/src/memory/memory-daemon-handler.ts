// P5 — memoryd 业务方法映射（MemoryService → NDJSON method）
//
//   只暴露「跨进程读多写少」的能力；Pack 编译仍在主进程（避免双写 cache 前缀）。

import type {
  MemoryFeedbackSignal,
  MemoryFilter,
  MemoryId,
  MemoryQuery,
  MemoryScope,
} from '@shanhai/contracts';
import type { MemoryDaemonRequest } from './memory-daemon.ts';
import type { MemoryService } from './memory-service.ts';

export function createMemoryDaemonHandler(
  memoryService: MemoryService,
): (request: MemoryDaemonRequest) => Promise<unknown> {
  return async (request) => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    switch (request.method) {
      case 'health':
        return { ok: true, service: 'memoryd', version: 1 };
      case 'recall': {
        const q = params['query'] as MemoryQuery | undefined;
        if (!q) throw new Error('query required');
        return memoryService.recall(q, {
          ...(typeof params['topK'] === 'number' ? { topK: params['topK'] } : {}),
          skipEmbedding: params['skipEmbedding'] === true,
        });
      }
      case 'write': {
        const input = params['input'];
        if (!input) throw new Error('input required');
        const result = await memoryService.write(input as never);
        if (!result.ok) throw result.error;
        return result.value;
      }
      case 'list':
        return memoryService.list((params['filter'] ?? {}) as MemoryFilter);
      case 'get':
        return memoryService.getById(params['id'] as MemoryId);
      case 'feedback': {
        const result = await memoryService.feedback({
          id: params['id'] as MemoryId,
          signal: params['signal'] as MemoryFeedbackSignal,
          source: 'user',
        });
        if (!result.ok) throw result.error;
        return result.value;
      }
      case 'why':
        return memoryService.why(params['id'] as MemoryId);
      case 'consolidate':
        return memoryService.consolidate(
          String(params['scopeKey'] ?? ''),
          (params['scope'] ?? {}) as MemoryScope,
          { dryRun: params['dryRun'] === true },
        );
      case 'reviewQueue':
        return memoryService.listReviewQueue(String(params['scopeKey'] ?? ''));
      default:
        throw new Error(`unknown method: ${request.method}`);
    }
  };
}
