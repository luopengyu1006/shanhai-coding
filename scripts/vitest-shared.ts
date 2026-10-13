import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserConfig } from 'vitest/config';

const repoRoot = `${dirname(fileURLToPath(import.meta.url))}/..`;

const aliasEntries: Array<{ find: string; replacement: string }> = [
  ['@shanhai/contracts', resolve(repoRoot, 'packages/contracts/src/index.ts')],
  ['@shanhai/storage', resolve(repoRoot, 'packages/storage/src/index.ts')],
  ['@shanhai/providers', resolve(repoRoot, 'packages/providers/src/index.ts')],
  ['@shanhai/retrieval', resolve(repoRoot, 'packages/retrieval/src/index.ts')],
  ['@shanhai/kernel', resolve(repoRoot, 'packages/kernel/src/index.ts')],
  ['@shanhai/guard', resolve(repoRoot, 'packages/guard/src/index.ts')],
  ['@shanhai/tools-builtin', resolve(repoRoot, 'packages/tools-builtin/src/index.ts')],
  ['@shanhai/config', resolve(repoRoot, 'packages/config/src/index.ts')],
  ['@shanhai/plugins', resolve(repoRoot, 'packages/plugins/src/index.ts')],
  ['@shanhai/telemetry', resolve(repoRoot, 'packages/telemetry/src/index.ts')],
  ['@shanhai/desktop', resolve(repoRoot, 'packages/desktop/src/index.ts')],
  ['@shanhai/cli', resolve(repoRoot, 'packages/cli/src/index.ts')],
].map(([find, replacement]) => ({ find, replacement }));

export function sharedTestConfig(): Pick<UserConfig, 'resolve' | 'cacheDir'> {
  return {
    resolve: {
      alias: aliasEntries,
    },
    // §P1-E：vitest fsModuleCache — 把 node_modules transform 结果缓存到 .vitest-cache
    //   （renderer + tools-builtin + kernel 单测 transform 时间从 ~12s 降到 ~6s）
    //   CI 上建议在 worktree 内放（任务完成后清掉）；
    //   本地开发友好：gitignored（§0.4 + ADR-0008 line-endings 同款 .gitignore 规则）。
    cacheDir: `${repoRoot}/node_modules/.vite-cache`,
  };
}
