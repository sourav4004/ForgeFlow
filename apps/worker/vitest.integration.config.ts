import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/integration/**/*.spec.ts'],
    exclude: ['node_modules', 'dist'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
