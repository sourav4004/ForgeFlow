import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    swc.vite({
      module: { type: 'es6' },
      jsc: {
        target: 'es2022',
        parser: {
          syntax: 'typescript',
          decorators: true,
        },
        transform: {
          legacyDecorator: true,
          decoratorMetadata: true,
        },
      },
    }),
  ],
  test: {
    environment: 'node',
    globals: false,
    watch: false,
    include: ['test/integration/**/*.spec.ts'],
    exclude: ['node_modules', 'dist'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
