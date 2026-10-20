import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserConfig } from 'vitest/config';

const repoRoot = `${dirname(fileURLToPath(import.meta.url))}/..`;

// §Subpath-alias：vitest 默认用 package.json exports 解析 subpath，但 alias 模式下
//   根包被替换到 src/index.ts 后 subpath 自动失效（找不到 utils/sha256 等）。
//   用正则匹配每个包的全路径（包括 subpath），让 vite resolve 到 src/ 下的真实文件，
//   绕过 dist 构建产物依赖。子包 alias 顺序无所谓（正则独立匹配）。
type AliasEntry = { find: string | RegExp; replacement: string };
const aliasEntries: AliasEntry[] = [
  // §Subpath-first：subpath 必须比根路径先注册（vite 按顺序解析）
  //   长路径（utils/sha256）排前面，避免被根路径 @shanhai/contracts 先匹配掉。
  {
    find: /^@shanhai\/contracts\/utils\/(.+)$/,
    replacement: resolve(repoRoot, 'packages/contracts/src/utils/$1'),
  },
  {
    find: /^@shanhai\/contracts\/errors\/(.+)$/,
    replacement: resolve(repoRoot, 'packages/contracts/src/errors/$1'),
  },
  {
    find: /^@shanhai\/contracts\/schemas\/(.+)$/,
    replacement: resolve(repoRoot, 'packages/contracts/src/schemas/$1'),
  },
  {
    find: /^@shanhai\/contracts\/types\/(.+)$/,
    replacement: resolve(repoRoot, 'packages/contracts/src/types/$1'),
  },
  // 根路径 alias（subpath 走完后再回退到 index.ts）
  {
    find: /^@shanhai\/contracts$/,
    replacement: resolve(repoRoot, 'packages/contracts/src/index.ts'),
  },
  // 其他包（暂未发现 subpath 用法；保持字符串 alias 简化）
  { find: '@shanhai/storage', replacement: resolve(repoRoot, 'packages/storage/src/index.ts') },
  { find: '@shanhai/providers', replacement: resolve(repoRoot, 'packages/providers/src/index.ts') },
  { find: '@shanhai/retrieval', replacement: resolve(repoRoot, 'packages/retrieval/src/index.ts') },
  { find: '@shanhai/kernel', replacement: resolve(repoRoot, 'packages/kernel/src/index.ts') },
  { find: '@shanhai/guard', replacement: resolve(repoRoot, 'packages/guard/src/index.ts') },
  {
    find: '@shanhai/tools-builtin',
    replacement: resolve(repoRoot, 'packages/tools-builtin/src/index.ts'),
  },
  { find: '@shanhai/config', replacement: resolve(repoRoot, 'packages/config/src/index.ts') },
  { find: '@shanhai/plugins', replacement: resolve(repoRoot, 'packages/plugins/src/index.ts') },
  { find: '@shanhai/telemetry', replacement: resolve(repoRoot, 'packages/telemetry/src/index.ts') },
  { find: '@shanhai/desktop', replacement: resolve(repoRoot, 'packages/desktop/src/index.ts') },
  { find: '@shanhai/cli', replacement: resolve(repoRoot, 'packages/cli/src/index.ts') },
];

export function sharedTestConfig(): Pick<UserConfig, 'resolve' | 'cacheDir' | 'test'> {
  return {
    resolve: {
      alias: aliasEntries,
    },
    // Windows 上 git-heavy 用例（checkpoint 三方案回退）单测耗时 4~5s，默认 5s 会随机超时
    test: { testTimeout: 15_000 },
    // §P1-E：vitest fsModuleCache — 把 node_modules transform 结果缓存到 .vitest-cache
    //   （renderer + tools-builtin + kernel 单测 transform 时间从 ~12s 降到 ~6s）
    //   CI 上建议在 worktree 内放（任务完成后清掉）；
    //   本地开发友好：gitignored（§0.4 + ADR-0008 line-endings 同款 .gitignore 规则）。
    cacheDir: `${repoRoot}/node_modules/.vite-cache`,
  };
}
