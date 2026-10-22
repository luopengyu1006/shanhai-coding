// P4 评测基准 —— 召回 precision@5（§13.1）
//
//   构造 5 组、每组 5 条带唯一关键词的记忆；对每个关键词查询只应召回本组。
//   precision@5 = 命中标注集的条数 / min(5, 返回条数)，目标 ≥ 0.7。
//   使用真实 SQLite + FTS（不依赖 embedding），验证中文 bigram 检索质量。

import type { MemoryScope, MemorySource } from '@shanhai/contracts';
import {
  closeDb,
  MemoryRepository,
  MemorySearchRepository,
  openDb,
  runMigrations,
  WorkingMemoryRepository,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { DefaultMarkdownWriter, InMemoryFileSystem } from './markdown-serializer.ts';
import { MemoryService } from './memory-service.ts';
import { MemoryStore } from './memory-store.ts';
import { WorkingMemoryService } from './working-memory.ts';

const scope: MemoryScope = { projectKey: 'eval-p1', userId: 'eval-u1' };

const GROUPS: Record<string, string[]> = {
  pnpm: [
    '用 pnpm 安装依赖',
    'pnpm 的 lockfile 必须提交',
    '项目统一使用 pnpm workspace',
    '不要用 npm，改用 pnpm',
    'pnpm 脚本在根目录执行',
  ],
  vitest: [
    '用 vitest 跑单元测试',
    'vitest 配置在根目录',
    '测试文件命名用 vitest 约定',
    'vitest 不并行跑集成测试',
    'vitest 覆盖率阈值 80',
  ],
  docker: [
    '部署使用 docker compose',
    'docker 镜像基于 node 22',
    'docker 构建需要多阶段',
    'docker 端口只映射 3000',
    'docker 日志走 stdout',
  ],
  logger: [
    '日志统一走 logger',
    'logger 不允许直接 console',
    'logger 输出 JSON 格式',
    'logger 级别默认 info',
    'logger 需要脱敏 token',
  ],
  any: [
    '禁止使用 any 类型',
    'any 类型必须显式注释原因',
    '公共 API 不允许 any',
    '把 any 改成 unknown',
    'lint 会拦截 any',
  ],
};

function source(): MemorySource {
  return { type: 'user_explicit', messageId: 'msg_eval' as never };
}

describe('P4 · 召回评测 precision@5', () => {
  it('每个关键词查询的前 5 条都来自标注组', async () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    try {
      runMigrations(db);
      const repo = new MemoryRepository(db);
      const search = new MemorySearchRepository(db);
      const store = new MemoryStore(repo, new DefaultMarkdownWriter(new InMemoryFileSystem()), {
        root: '/eval',
        fts: search,
      });
      const working = new WorkingMemoryService(new WorkingMemoryRepository(db));
      const svc = new MemoryService({ store, repo, working, search });

      const relevant = new Map<string, Set<string>>();
      for (const [group, contents] of Object.entries(GROUPS)) {
        const ids = new Set<string>();
        for (const content of contents) {
          const r = await svc.write({
            layer: 'longterm',
            kind: 'project_convention',
            content,
            scope,
            source: source(),
            confidence: 0.8,
          });
          if (r.ok) ids.add(String(r.value.entry.id));
        }
        relevant.set(group, ids);
      }

      let sum = 0;
      let queries = 0;
      for (const [group, ids] of relevant) {
        const result = await svc.recall(
          {
            text: `${group} 用法`,
            scope,
            limit: 20,
            minConfidence: 0,
            strategy: 'hybrid',
          },
          { topK: 5 },
        );
        const top = result.entries.slice(0, 5);
        const hit = top.filter((e) => ids.has(String(e.id))).length;
        const precision = hit / Math.max(1, Math.min(5, top.length));
        sum += precision;
        queries += 1;
        expect(precision, `query=${group} precision=${precision}`).toBeGreaterThanOrEqual(0.7);
      }

      const avg = sum / Math.max(1, queries);
      expect(avg).toBeGreaterThanOrEqual(0.7);
    } finally {
      closeDb(db);
    }
  });
});
