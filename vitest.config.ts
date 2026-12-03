import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // .sbx holds branch checkouts (full copies of this repo) that must not be tested as part of it.
    // tests/ is the Docker proof suite; run it with pnpm test:integration.
    exclude: [...configDefaults.exclude, '.sbx/**', 'tests/**'],
  },
});
