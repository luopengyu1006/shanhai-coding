import { defineConfig, mergeConfig } from 'vitest/config';
import { sharedTestConfig } from '../../scripts/vitest-shared.ts';

export default mergeConfig(
  sharedTestConfig(),
  defineConfig({
    test: {
      include: [
        'src/**/*.test.ts',
        'src/**/*.test.tsx',
        'tests/**/*.test.ts',
        'tests/**/*.test.tsx',
      ],
      environment: 'node',
    },
  }),
);
