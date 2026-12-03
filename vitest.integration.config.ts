import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.integration.test.ts'],
    // Real sandboxes take minutes to create; never run these in parallel.
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    sequence: { concurrent: false },
    reporters: ['verbose'],
    testTimeout: 10 * 60_000,
    hookTimeout: 10 * 60_000,
    // Controllers and sandboxes must not leak into the next file/run.
    teardownTimeout: 3 * 60_000,
  },
});
