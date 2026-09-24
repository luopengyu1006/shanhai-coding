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

export function sharedTestConfig(): Pick<UserConfig, 'resolve'> {
  return {
    resolve: {
      alias: aliasEntries,
    },
  };
}
