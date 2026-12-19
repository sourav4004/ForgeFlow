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
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.spec.{ts,tsx}'],
    exclude: ['node_modules', '.next', '.turbo'],
  },
});
