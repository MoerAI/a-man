import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Root-level boundary tests mutate the filesystem (writing a transient
    // violation fixture) while another suite runs a whole-repo dependency scan.
    // Running test files sequentially prevents that shared-resource race.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'dist/',
        '.turbo/',
        '**/*.test.ts',
        '**/*.spec.ts',
      ],
    },
    setupFiles: [],
  },
});
