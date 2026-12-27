import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const contractsEntry = fileURLToPath(
  new URL('../../packages/contracts/src/index.ts', import.meta.url),
);
const workflowCoreEntry = fileURLToPath(
  new URL('../../packages/workflow-core/src/index.ts', import.meta.url),
);

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@flowforge/contracts': contractsEntry,
      '@flowforge/workflow-core': workflowCoreEntry,
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    watch: false,
    // Bound concurrent jsdom workers: 7 simultaneous jsdom boots saturated CPU and caused
    // 42–47% environment startup overhead and false 5000ms timeouts in Phase 3C userEvent tests.
    maxWorkers: 2,
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.spec.{ts,tsx}'],
    exclude: ['node_modules', '.next', '.turbo'],
  },
});
