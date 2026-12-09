import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: './.vite',
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
  },
});
