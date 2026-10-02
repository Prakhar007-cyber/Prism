// Vitest config: integration tests share one Postgres/Redis, so files run one at a time
// (fileParallelism: false) to keep database state predictable.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      DATABASE_URL: 'postgres://prism:prism@127.0.0.1:5433/prism_test',
      REDIS_URL: 'redis://127.0.0.1:6380/1',
      PRISM_LOG: 'silent',
    },
  },
});
