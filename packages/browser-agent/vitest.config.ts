import { defineConfig, mergeConfig } from 'vitest/config';
import { sharedTestConfig } from '../../scripts/vitest-shared.ts';

export default mergeConfig(
  sharedTestConfig(),
  defineConfig({
    test: {
      include: ['src/**/*.test.ts'],
      environment: 'node',
      // 真实 Chrome 集成测试串行执行，避免多个实例争抢 profile 目录。
      fileParallelism: false,
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  }),
);
